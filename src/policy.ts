import { canonicalize, getPath, normalize, sha256 } from "./canonical.js";
import type { ToolCall } from "./types.js";

export interface ReconcileSpec {
  /** A read-only tool on the same server that can answer "did it happen?" */
  tool: string;
  /** Arguments for that tool. "{{key}}" and "{{args.path}}" are substituted. */
  args: Record<string, unknown>;
  /** Regex tested against the text of the result. Match means the effect exists. */
  found: string;
}

export interface ToolPolicy {
  /** Tool name or glob: "send_email", "stripe_*", "*" */
  match: string;
  /** read tools pass straight through. Default: write. */
  effect?: "read" | "write";
  /**
   * Argument paths that define the intent. The model may reword an email body
   * between retries; it is still the same email if "to" and "subject" match.
   * Default: every argument.
   */
  key?: string[];
  /** Ignore case, whitespace and "40" vs 40 differences in identity. Default true. */
  normalize?: boolean;
  /** "run": identity is per run/session. "global": across runs (e.g. never refund an order twice). */
  scope?: "run" | "global";
  /** How long a committed result is replayed instead of re-executed. Default 24h. */
  ttlSeconds?: number;
  /** Per-attempt deadline. Default 30s. */
  timeoutMs?: number;
  /**
   * After a timeout, how long a retry waits for the original attempt to land
   * before deciding. Default 3x timeoutMs.
   */
  graceMs?: number;
  /**
   * Error text patterns that prove the effect did NOT happen (validation
   * errors, 4xx). Anything else is treated as ambiguous. Default covers
   * common 4xx wording.
   */
  definiteErrors?: string[];
  /**
   * What to do when a previous attempt's outcome is unknown:
   *  reconcile - ask the reconcile tool, then commit or retry (default if reconcile is set)
   *  block     - refuse and tell the agent to escalate (default otherwise)
   *  retry     - re-send; only safe when the downstream API honours the injected key
   */
  onUnknown?: "reconcile" | "block" | "retry";
  /** Pass the intent key downstream so the API or a later lookup can see it. */
  inject?: { field: string; mode?: "set" | "append"; template?: string };
  reconcile?: ReconcileSpec;
}

export const DEFAULT_DEFINITE_ERRORS = [
  "\\b4(00|01|03|04|09|22)\\b",
  "invalid",
  "validation",
  "not found",
  "unauthori[sz]ed",
  "forbidden",
  "insufficient",
  "rejected",
];

export interface ResolvedPolicy extends Required<Omit<ToolPolicy, "inject" | "reconcile" | "key" | "onUnknown">> {
  key?: string[];
  inject?: ToolPolicy["inject"];
  reconcile?: ReconcileSpec;
  /** undefined means: reconcile when a reconciler is available, otherwise block */
  onUnknown?: "reconcile" | "block" | "retry";
}

function globToRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp("^" + escaped + "$");
}

export class PolicySet {
  private readonly compiled: { re: RegExp; policy: ToolPolicy }[];

  constructor(policies: ToolPolicy[] = [], private readonly defaultEffect: "read" | "write" = "write") {
    this.compiled = policies.map((p) => ({ re: globToRegex(p.match), policy: p }));
  }

  /** First matching policy wins. Hints come from MCP tool annotations when present. */
  resolve(tool: string, hints?: { readOnlyHint?: boolean }): ResolvedPolicy {
    const hit = this.compiled.find((c) => c.re.test(tool))?.policy;
    const effect = hit?.effect ?? (hints?.readOnlyHint ? "read" : this.defaultEffect);
    return {
      match: hit?.match ?? "*",
      effect,
      key: hit?.key,
      normalize: hit?.normalize ?? true,
      scope: hit?.scope ?? "run",
      ttlSeconds: hit?.ttlSeconds ?? 86_400,
      timeoutMs: hit?.timeoutMs ?? 30_000,
      graceMs: hit?.graceMs ?? (hit?.timeoutMs ?? 30_000) * 3,
      definiteErrors: hit?.definiteErrors ?? DEFAULT_DEFINITE_ERRORS,
      onUnknown: hit?.onUnknown,
      inject: hit?.inject,
      reconcile: hit?.reconcile,
    };
  }
}

/**
 * Identity of an intent. Built from the meaning of the call, not the exact
 * tokens the model produced, so a reworded retry maps to the same key.
 */
export function deriveIdentity(call: ToolCall, policy: ResolvedPolicy): { key: string; identity: Record<string, unknown> } {
  const identity: Record<string, unknown> = {};
  if (policy.key && policy.key.length > 0) {
    for (const path of policy.key) identity[path] = getPath(call.args, path);
  } else {
    Object.assign(identity, call.args);
  }
  const material = policy.normalize ? normalize(identity) : identity;
  const scope = policy.scope === "global" ? "global" : call.scope ?? "default";
  const key = sha256(canonicalize({ v: 1, tool: call.tool, scope, identity: material }));
  return { key, identity };
}

export function isDefiniteError(message: string, policy: ResolvedPolicy): boolean {
  return policy.definiteErrors.some((p) => new RegExp(p, "i").test(message));
}

/** Substitute {{key}} and {{args.path}} inside reconcile arguments. */
export function renderTemplate(value: unknown, key: string, args: Record<string, unknown>): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*(key|args\.[\w.]+)\s*\}\}/g, (_m, ref: string) => {
      if (ref === "key") return key.slice(0, 24);
      const v = getPath(args, ref.slice(5));
      return v === undefined ? "" : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => renderTemplate(v, key, args));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = renderTemplate(v, key, args);
    return out;
  }
  return value;
}

/** Put the intent key into the outgoing arguments. */
export function injectKey(args: Record<string, unknown>, key: string, policy: ResolvedPolicy): Record<string, unknown> {
  if (!policy.inject) return args;
  const { field, mode = "set", template = "{{key}}" } = policy.inject;
  const rendered = String(renderTemplate(template, key, args));
  const next = { ...args };
  if (mode === "append" && typeof next[field] === "string") {
    next[field] = `${next[field]}\n${rendered}`;
  } else {
    next[field] = rendered;
  }
  return next;
}
