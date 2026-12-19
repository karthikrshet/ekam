import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { auditTools } from "../src/audit.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli.js");
const server = join(here, "..", "examples", "payments-server.js");

const TOOLS = [
  { name: "get_balance", annotations: { readOnlyHint: true }, inputSchema: { properties: { id: {} } } },
  { name: "send_email", inputSchema: { properties: { to: {}, subject: {}, body: {} }, required: ["to", "subject", "body"] } },
  { name: "create_refund", annotations: { idempotentHint: true }, inputSchema: { properties: { order_id: {}, idempotency_key: {} }, required: ["order_id"] } },
];

test("unprotected writes are at risk, with starter policies that drop free text", () => {
  const r = auditTools("x", TOOLS);
  assert.equal(r.writes, 2);
  assert.equal(r.atRisk, 2);
  const email = r.findings.find((f) => f.tool === "send_email")!;
  assert.equal(email.verdict, "at-risk");
  assert.deepEqual(email.suggestion?.key, ["to", "subject"]);
  const refund = r.findings.find((f) => f.tool === "create_refund")!;
  assert.deepEqual(refund.suggestion?.inject, { field: "idempotency_key" });
  assert.ok(refund.reasons.some((x) => /only a hint/.test(x)));
});

test("policies upgrade the verdicts", () => {
  const r = auditTools("x", TOOLS, [
    { match: "send_email", key: ["to", "subject"] },
    { match: "create_refund", key: ["order_id"], reconcile: { tool: "get_refund", args: {}, found: "." } },
  ]);
  assert.equal(r.atRisk, 0);
  assert.equal(r.findings.find((f) => f.tool === "send_email")!.verdict, "guarded");
  assert.equal(r.findings.find((f) => f.tool === "create_refund")!.verdict, "verified");
});

test("ekam audit against a live MCP server exits 2 when a write is at risk, 0 when covered", () => {
  const bad = spawnSync("node", [cli, "audit", "--", "node", server], { encoding: "utf8" });
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stdout, /AT RISK\s+charge_card/);
  assert.match(bad.stdout, /1 of 1 write tool can take effect twice/);

  const dir = mkdtempSync(join(tmpdir(), "ekam-audit-"));
  const config = join(dir, "ekam.config.json");
  writeFileSync(config, JSON.stringify({ policies: [{ match: "charge_card", key: ["order_id", "amount"], reconcile: { tool: "find_charge", args: { marker: "{{key}}" }, found: "^FOUND" } }] }));
  const good = spawnSync("node", [cli, "audit", "--config", config, "--json", "--", "node", server], { encoding: "utf8" });
  assert.equal(good.status, 0, good.stderr);
  const report = JSON.parse(good.stdout);
  assert.equal(report.atRisk, 0);
  assert.equal(report.findings.find((f: any) => f.tool === "charge_card").verdict, "verified");
});
