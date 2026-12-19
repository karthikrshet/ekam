/**
 * The lifecycle of one intended side effect.
 *
 *   pending   - intent journaled, effect sent (or about to be). Not yet known.
 *   committed - the effect happened. Its result is stored and replayed.
 *   failed    - the effect definitely did not happen. Safe to try again.
 *   unknown   - we cannot tell. The request may or may not have landed
 *               (timeout, lost ACK, crash mid-call, ambiguous 5xx).
 *
 * "unknown" is the state every other tool pretends does not exist.
 */
export type IntentState = "pending" | "committed" | "failed" | "unknown";

export interface IntentRecord {
  key: string;
  tool: string;
  /** sha256 of the canonical arguments of the first attempt */
  argsDigest: string;
  /** The fields that defined identity, kept for humans reading the ledger */
  identity: Record<string, unknown>;
  state: IntentState;
  attempts: number;
  result?: unknown;
  error?: string;
  /** How the final state was reached: executed, reconciled, late-commit, manual */
  resolvedBy?: "executed" | "reconciled" | "late-commit" | "manual";
  createdAt: number;
  updatedAt: number;
  /** Process that owns an in-flight attempt; used to detect crashed owners */
  owner?: string;
  /** Until when the owner's claim on an in-flight attempt holds (epoch ms) */
  leaseUntil?: number;
}

export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
  /** Run, session or workflow identifier. Scopes identity. */
  scope?: string;
}

export interface Outcome {
  /** What the caller should see */
  status: "executed" | "replayed" | "reconciled" | "blocked" | "passthrough" | "failed";
  key?: string;
  result?: unknown;
  error?: string;
  /** True when this call did not cause a new side effect */
  deduplicated: boolean;
}

export class OutcomeUnknownError extends Error {
  constructor(public readonly key: string, public readonly tool: string, detail: string) {
    super(
      `OUTCOME_UNKNOWN: ${tool} (intent ${key.slice(0, 12)}) did not report a clear result (${detail}). ` +
        `It may already have taken effect, so Ekam will not repeat it blindly. ` +
        `Do not call ${tool} again for this intent. Tell the user the action needs verification, ` +
        `or resolve it with: ekam resolve ${key.slice(0, 12)} --committed | --retry`
    );
    this.name = "OutcomeUnknownError";
  }
}

export class DefiniteFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DefiniteFailureError";
  }
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`timed out after ${ms} ms`);
    this.name = "TimeoutError";
  }
}
