import { PolicySet, type ToolPolicy } from "./policy.js";

/**
 * Retry-safety audit of an MCP server's tools.
 *
 * For every tool that can change the world, answer the question an agent
 * runtime never asks: if this call times out and the agent retries, can the
 * effect happen twice?
 */
export type Verdict = "read-only" | "verified" | "guarded" | "weak" | "at-risk";

export interface ToolFinding {
  tool: string;
  verdict: Verdict;
  reasons: string[];
  /** A starter policy for this tool, when it needs one */
  suggestion?: ToolPolicy;
}

export interface AuditReport {
  server: string;
  tools: number;
  writes: number;
  atRisk: number;
  findings: ToolFinding[];
}

const KEY_PARAM = /idempot|request_?id|client_?token|dedup|nonce|operation_?id/i;
/** Free text the model rewrites between attempts: never part of an intent's identity. */
const FREE_TEXT = /^(body|text|content|message|note|notes|description|comment|reason|summary|memo|details|markdown|html|prompt)$/i;

export function auditTools(server: string, tools: any[], policies: ToolPolicy[] = []): AuditReport {
  const set = new PolicySet(policies);
  const explicit = (name: string) => policies.find((p) => new RegExp("^" + p.match.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$").test(name));
  const findings: ToolFinding[] = tools.map((t) => {
    const ann = t.annotations ?? {};
    const policy = set.resolve(t.name, { readOnlyHint: ann.readOnlyHint });
    const props: Record<string, any> = t.inputSchema?.properties ?? {};
    const reasons: string[] = [];
    if (policy.effect === "read") {
      return { tool: t.name, verdict: "read-only" as Verdict, reasons: [ann.readOnlyHint ? "declares readOnlyHint" : "policy marks it read"] };
    }
    const hit = explicit(t.name);
    const keyParam = Object.keys(props).find((k) => KEY_PARAM.test(k));
    if (ann.idempotentHint) reasons.push("declares idempotentHint, which is only a hint and is not enforced");
    if (keyParam) reasons.push(`takes "${keyParam}": safe only if every retry reuses the same value`);
    if (ann.destructiveHint) reasons.push("declares destructiveHint");

    let verdict: Verdict;
    if (hit?.reconcile) {
      verdict = "verified";
      reasons.unshift(`Ekam checks "${hit.reconcile.tool}" before any retry of an unknown outcome`);
    } else if (hit?.key?.length) {
      verdict = "guarded";
      reasons.unshift(`Ekam keys intents on ${hit.key.join(", ")}; unknown outcomes are blocked, not retried`);
    } else if (hit) {
      verdict = "weak";
      reasons.unshift("Ekam keys on every argument, so a reworded retry counts as a new intent; set key fields");
    } else {
      verdict = "at-risk";
      reasons.unshift("no Ekam policy: a timed-out call that the agent retries can take effect twice");
    }

    let suggestion: ToolPolicy | undefined;
    if (verdict === "at-risk" || verdict === "weak") {
      const required: string[] = t.inputSchema?.required ?? Object.keys(props);
      const key = required.filter((k) => !FREE_TEXT.test(k) && !KEY_PARAM.test(k));
      suggestion = { match: t.name, ...(key.length ? { key } : {}), ...(keyParam ? { inject: { field: keyParam } } : {}) };
    }
    return { tool: t.name, verdict, reasons, suggestion };
  });
  const writes = findings.filter((f) => f.verdict !== "read-only").length;
  const atRisk = findings.filter((f) => f.verdict === "at-risk" || f.verdict === "weak").length;
  return { server, tools: tools.length, writes, atRisk, findings };
}

export function formatReport(r: AuditReport): string {
  const label: Record<Verdict, string> = {
    "read-only": "read-only",
    verified: "VERIFIED",
    guarded: "GUARDED",
    weak: "WEAK",
    "at-risk": "AT RISK",
  };
  const lines = [`ekam audit: ${r.server}`, ""];
  const w = Math.max(10, ...r.findings.map((f) => f.tool.length)) + 2;
  for (const f of r.findings) {
    lines.push(`  ${label[f.verdict].padEnd(11)}${f.tool.padEnd(w)}${f.reasons[0] ?? ""}`);
    for (const extra of f.reasons.slice(1)) lines.push(`  ${"".padEnd(11)}${"".padEnd(w)}${extra}`);
  }
  lines.push("");
  lines.push(
    r.atRisk === 0
      ? r.writes === 0
        ? "No write tools: nothing here can take effect twice."
        : `${r.writes === 1 ? "The 1 write tool is" : `All ${r.writes} write tools are`} protected against duplicate side effects.`
      : `${r.atRisk} of ${r.writes} write tool${r.writes === 1 ? "" : "s"} can take effect twice when an agent retries.`
  );
  const sugg = r.findings.filter((f) => f.suggestion).map((f) => f.suggestion);
  if (sugg.length) {
    lines.push("", "Starter policies (review the key fields, then add a reconcile lookup where the server has one):", "");
    lines.push(JSON.stringify({ policies: sugg }, null, 2));
  }
  return lines.join("\n") + "\n";
}
