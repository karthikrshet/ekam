export { Ekam, type EkamOptions, type EkamEvent, type EkamStats, type Invoke, type Reconcile } from "./engine.js";
export { FileJournal, MemoryJournal, type Journal } from "./journal.js";
export { SqliteJournal } from "./sqlite-journal.js";
export { auditTools, formatReport, type AuditReport, type ToolFinding, type Verdict } from "./audit.js";
export { PolicySet, deriveIdentity, type ToolPolicy, type ReconcileSpec } from "./policy.js";
export { McpProxy, runProxy, runProxyTo, type ProxyOptions } from "./mcp/proxy.js";
export { HttpUpstream, StdioUpstream, type Upstream } from "./mcp/upstream.js";
export { McpClient } from "./mcp/client.js";
export {
  DefiniteFailureError,
  OutcomeUnknownError,
  TimeoutError,
  type IntentRecord,
  type IntentState,
  type Outcome,
  type ToolCall,
} from "./types.js";

import { Ekam, type Reconcile } from "./engine.js";
import type { ToolPolicy } from "./policy.js";

/**
 * Wrap any async side-effecting function so each intent runs at most once.
 *
 *   const charge = once(ekam, "charge_card", stripeCharge, { key: ["orderId"] });
 *   await charge({ orderId: "ord_91", amount: 4000 });   // charges
 *   await charge({ orderId: "ord_91", amount: 4000 });   // replays, no second charge
 */
export function once<A extends Record<string, unknown>, R>(
  ekam: Ekam,
  tool: string,
  fn: (args: A) => Promise<R>,
  opts: { scope?: string; reconcile?: Reconcile } = {}
): (args: A) => Promise<R> {
  return async (args: A) => {
    const outcome = await ekam.call({ tool, args, scope: opts.scope }, (a) => fn(a as A), { reconcile: opts.reconcile });
    if (outcome.status === "blocked" || outcome.status === "failed") throw new Error(outcome.error);
    return outcome.result as R;
  };
}

export type { ToolPolicy as Policy };
