import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { canonicalize, sha256 } from "./canonical.js";
import type { Journal } from "./journal.js";
import { MemoryJournal } from "./journal.js";
import {
  deriveIdentity,
  injectKey,
  isDefiniteError,
  PolicySet,
  type ResolvedPolicy,
  type ToolPolicy,
} from "./policy.js";
import {
  DefiniteFailureError,
  OutcomeUnknownError,
  TimeoutError,
  type IntentRecord,
  type Outcome,
  type ToolCall,
} from "./types.js";

export type Invoke = (args: Record<string, unknown>) => Promise<unknown>;
/** Answers "did intent <key> already take effect?" */
export type Reconcile = (key: string, args: Record<string, unknown>) => Promise<{ found: boolean; result?: unknown }>;

export interface EkamOptions {
  journal?: Journal;
  policies?: ToolPolicy[];
  /** Effect assumed for tools no policy matches. Default "write" (the safe choice). */
  defaultEffect?: "read" | "write";
  /** Observability hook: every decision the engine makes. */
  onEvent?: (event: EkamEvent) => void;
}

export type EkamEvent =
  | { type: "execute"; key: string; tool: string; attempt: number }
  | { type: "commit"; key: string; tool: string; resolvedBy: IntentRecord["resolvedBy"] }
  | { type: "replay"; key: string; tool: string; reason: "committed" | "in-flight" }
  | { type: "unknown"; key: string; tool: string; error: string }
  | { type: "reconcile"; key: string; tool: string; found: boolean }
  | { type: "block"; key: string; tool: string }
  | { type: "fail"; key: string; tool: string; error: string }
  | { type: "wait"; key: string; tool: string; holder: string };

export interface EkamStats {
  executed: number;
  replayed: number;
  reconciled: number;
  blocked: number;
  failed: number;
  lateCommits: number;
  /** Times this engine waited on another worker that held the same intent */
  waits: number;
}

/**
 * The exactly-once engine.
 *
 * True exactly-once delivery is impossible over an unreliable network. What
 * is achievable, and what Ekam provides, is exactly-once EFFECT per intent:
 *
 *   1. Identity   - every call maps to an intent key derived from meaning.
 *   2. Write-ahead- the intent is durably journaled before the effect is sent.
 *   3. Single-flight - concurrent duplicates wait for the first attempt.
 *   4. Replay     - a committed intent returns its stored result, never re-runs.
 *   5. Unknown    - an ambiguous outcome is a first-class state. It is resolved
 *                   by asking the world (reconcile), never by guessing (retry).
 */
export class Ekam {
  readonly journal: Journal;
  readonly policies: PolicySet;
  readonly stats: EkamStats = { executed: 0, replayed: 0, reconciled: 0, blocked: 0, failed: 0, lateCommits: 0, waits: 0 };
  private readonly inflight = new Map<string, Promise<Outcome>>();
  /** Attempts that missed their deadline but may still complete. */
  private readonly stragglers = new Map<string, Promise<void>>();
  /** Unique per engine, so two workers in one process are still two owners. */
  readonly owner = `${hostname()}:${process.pid}:${randomBytes(3).toString("hex")}`;
  private readonly onEvent: (e: EkamEvent) => void;

  constructor(opts: EkamOptions = {}) {
    this.journal = opts.journal ?? new MemoryJournal();
    this.policies = new PolicySet(opts.policies, opts.defaultEffect ?? "write");
    this.onEvent = opts.onEvent ?? (() => {});
  }

  policyFor(tool: string, hints?: { readOnlyHint?: boolean }): ResolvedPolicy {
    return this.policies.resolve(tool, hints);
  }

  async call(
    call: ToolCall,
    invoke: Invoke,
    opts: { reconcile?: Reconcile; hints?: { readOnlyHint?: boolean } } = {}
  ): Promise<Outcome> {
    const policy = this.policies.resolve(call.tool, opts.hints);
    if (policy.effect === "read") {
      return { status: "passthrough", result: await invoke(call.args), deduplicated: false };
    }

    const { key, identity } = deriveIdentity(call, policy);

    // Single-flight: a parallel duplicate (model fan-out, double-click, two
    // workers on one queue message) shares the first attempt's outcome.
    const running = this.inflight.get(key);
    if (running) {
      this.stats.replayed++;
      this.onEvent({ type: "replay", key, tool: call.tool, reason: "in-flight" });
      const shared = await running;
      return { ...shared, status: shared.status === "executed" ? "replayed" : shared.status, deduplicated: true };
    }

    const p = this.decide(call, policy, key, identity, invoke, opts.reconcile);
    this.inflight.set(key, p);
    try {
      return await p;
    } finally {
      this.inflight.delete(key);
    }
  }

  private async decide(
    call: ToolCall,
    policy: ResolvedPolicy,
    key: string,
    identity: Record<string, unknown>,
    invoke: Invoke,
    reconcile?: Reconcile,
    depth = 0
  ): Promise<Outcome> {
    const now = Date.now();
    const prior = this.journal.get(key);
    const expired = prior && now - prior.updatedAt > policy.ttlSeconds * 1000;

    // Another worker sharing this journal is executing the same intent right now.
    if (prior && !expired && prior.state === "pending" && prior.owner && prior.owner !== this.owner) {
      return this.waitForOther(call, policy, key, identity, invoke, reconcile, depth, prior);
    }

    if (prior && !expired) {
      if (prior.state === "committed") {
        this.stats.replayed++;
        this.onEvent({ type: "replay", key, tool: call.tool, reason: "committed" });
        return { status: "replayed", key, result: prior.result, deduplicated: true };
      }

      if (prior.state === "unknown" || prior.state === "pending") {
        // The original request may still be on the wire. Retrying or even
        // reconciling now races it, so give it a bounded grace period first.
        const straggler = this.stragglers.get(key);
        if (straggler) {
          await Promise.race([straggler, new Promise((r) => setTimeout(r, policy.graceMs))]);
          const now2 = this.journal.get(key);
          if (now2?.state === "committed") {
            this.stats.replayed++;
            this.onEvent({ type: "replay", key, tool: call.tool, reason: "committed" });
            return { status: "replayed", key, result: now2.result, deduplicated: true };
          }
          if (this.stragglers.has(key)) {
            return this.block(call, key, prior, "the original attempt is still in flight");
          }
        }
        const mode = policy.onUnknown ?? (reconcile ? "reconcile" : "block");
        if (mode === "reconcile" && reconcile) {
          let verdict: { found: boolean; result?: unknown };
          try {
            verdict = await reconcile(key, call.args);
          } catch (err) {
            return this.block(call, key, prior, `reconcile failed: ${errMsg(err)}`);
          }
          this.onEvent({ type: "reconcile", key, tool: call.tool, found: verdict.found });
          if (verdict.found) {
            this.commit(prior, verdict.result ?? prior.result, "reconciled");
            this.stats.reconciled++;
            return { status: "reconciled", key, result: verdict.result, deduplicated: true };
          }
          // Proven absent: safe to execute again.
        } else if (mode !== "retry") {
          return this.block(call, key, prior, prior.error ?? "previous attempt did not report back");
        }
      }
    }

    return this.execute(call, policy, key, identity, invoke, prior && !expired ? prior : undefined, reconcile, depth);
  }

  /**
   * Cross-process single-flight. Wait, bounded by the holder's lease, for the
   * other worker's outcome, then decide again from what it recorded.
   */
  private async waitForOther(
    call: ToolCall,
    policy: ResolvedPolicy,
    key: string,
    identity: Record<string, unknown>,
    invoke: Invoke,
    reconcile: Reconcile | undefined,
    depth: number,
    holder: IntentRecord
  ): Promise<Outcome> {
    this.stats.waits++;
    this.onEvent({ type: "wait", key, tool: call.tool, holder: holder.owner ?? "?" });
    const deadline = Math.max(Date.now() + 50, holder.leaseUntil ?? Date.now() + policy.timeoutMs + policy.graceMs) + 50;
    while (Date.now() < deadline) {
      const cur = this.journal.get(key);
      if (!cur || cur.state !== "pending") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    if (depth >= 3) return this.block(call, key, holder, "another worker still holds this intent");
    return this.decide(call, policy, key, identity, invoke, reconcile, depth + 1);
  }

  private async execute(
    call: ToolCall,
    policy: ResolvedPolicy,
    key: string,
    identity: Record<string, unknown>,
    invoke: Invoke,
    prior?: IntentRecord,
    reconcile?: Reconcile,
    depth = 0
  ): Promise<Outcome> {
    const now = Date.now();
    const record: IntentRecord = {
      key,
      tool: call.tool,
      argsDigest: prior?.argsDigest ?? sha256(canonicalize(call.args)),
      identity,
      state: "pending",
      attempts: (prior?.attempts ?? 0) + 1,
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
      owner: this.owner,
      leaseUntil: now + policy.timeoutMs + policy.graceMs,
    };
    // Write-ahead: durable BEFORE the side effect leaves the process.
    // A shared journal claims atomically, so only one worker can win the race.
    if (this.journal.claim) {
      const claimed = this.journal.claim(record);
      if (!claimed.ok) return this.waitForOther(call, policy, key, identity, invoke, reconcile, depth, claimed.holder);
    } else {
      this.journal.put(record);
    }
    this.stats.executed++;
    this.onEvent({ type: "execute", key, tool: call.tool, attempt: record.attempts });

    const sent = invoke(injectKey(call.args, key, policy));
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(policy.timeoutMs)), policy.timeoutMs);
    });

    try {
      const result = await Promise.race([sent, deadline]);
      this.commit(record, result, "executed");
      return { status: "executed", key, result, deduplicated: false };
    } catch (err) {
      const message = errMsg(err);
      const definite =
        err instanceof DefiniteFailureError || (!(err instanceof TimeoutError) && isDefiniteError(message, policy));
      if (definite) {
        this.journal.put({ ...record, state: "failed", error: message, updatedAt: Date.now() });
        this.stats.failed++;
        this.onEvent({ type: "fail", key, tool: call.tool, error: message });
        return { status: "failed", key, error: message, deduplicated: false };
      }

      // Ambiguous: the request may have landed. Record it and keep listening,
      // because the original call can still complete after our deadline.
      this.journal.put({ ...record, state: "unknown", error: message, updatedAt: Date.now() });
      this.onEvent({ type: "unknown", key, tool: call.tool, error: message });
      const straggler = sent
        .then(
          (late) => {
            const cur = this.journal.get(key);
            if (cur && cur.state === "unknown") {
              this.commit(cur, late, "late-commit");
              this.stats.lateCommits++;
            }
          },
          () => {}
        )
        .finally(() => this.stragglers.delete(key));
      this.stragglers.set(key, straggler);
      const blocked = new OutcomeUnknownError(key, call.tool, message);
      this.stats.blocked++;
      this.onEvent({ type: "block", key, tool: call.tool });
      return { status: "blocked", key, error: blocked.message, deduplicated: false };
    } finally {
      clearTimeout(timer);
    }
  }

  private commit(record: IntentRecord, result: unknown, resolvedBy: IntentRecord["resolvedBy"]) {
    this.journal.put({ ...record, state: "committed", result, error: undefined, resolvedBy, updatedAt: Date.now() });
    this.onEvent({ type: "commit", key: record.key, tool: record.tool, resolvedBy });
  }

  private block(call: ToolCall, key: string, _prior: IntentRecord, detail: string): Outcome {
    this.stats.blocked++;
    this.onEvent({ type: "block", key, tool: call.tool });
    return { status: "blocked", key, error: new OutcomeUnknownError(key, call.tool, detail).message, deduplicated: true };
  }

  /** Operator override, used by `ekam resolve`. */
  resolve(keyPrefix: string, as: "committed" | "failed"): IntentRecord {
    const matches = this.journal.all().filter((r) => r.key.startsWith(keyPrefix));
    if (matches.length !== 1) throw new Error(`expected one intent for prefix ${keyPrefix}, found ${matches.length}`);
    const rec = { ...matches[0], state: as, resolvedBy: "manual" as const, updatedAt: Date.now() };
    this.journal.put(rec);
    return rec;
  }
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
