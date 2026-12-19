import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioClient, textOf } from "../examples/client.js";

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, "..", "examples", "payments-server.js");
const cli = join(here, "..", "src", "cli.js");

function proxied(policies: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "ekam-proxy-"));
  const config = join(dir, "ekam.config.json");
  writeFileSync(config, JSON.stringify({ policies }));
  return new StdioClient("node", [cli, "proxy", "--config", config, "--journal", join(dir, "j.jsonl"), "--", "node", server]);
}

const RECONCILE = {
  match: "charge_card",
  key: ["order_id", "amount"],
  inject: { field: "idempotency_key" },
  reconcile: { tool: "find_charge", args: { marker: "{{key}}" }, found: "^FOUND" },
};

test("tools/list marks protected tools and leaves read tools alone", async () => {
  const c = proxied([RECONCILE]);
  await c.initialize();
  const list = await c.request("tools/list");
  const byName = Object.fromEntries(list.result.tools.map((t: any) => [t.name, t]));
  assert.equal(byName.charge_card.annotations.idempotentHint, true);
  assert.equal(byName.find_charge.annotations.idempotentHint, undefined);
  await c.close();
});

test("a 502-after-commit retry is reconciled, not repeated", async () => {
  const c = proxied([RECONCILE]);
  await c.initialize();
  await c.request("tools/list");
  const first = await c.callTool("charge_card", { order_id: "o1", amount: 10 });
  assert.equal(first.isError, true);
  assert.match(textOf(first), /OUTCOME_UNKNOWN/);
  const retry = await c.callTool("charge_card", { order_id: "o1", amount: "10.00", note: "retry" });
  assert.equal(retry.isError, undefined);
  assert.equal(retry._meta["ekam/status"], "reconciled");
  assert.equal(textOf(await c.callTool("count_charges", { order_id: "o1" })), "1");
  await c.close();
});

test("without a reconciler the retry is blocked and the agent is told why", async () => {
  const c = proxied([{ match: "charge_card", key: ["order_id"] }]);
  await c.initialize();
  await c.request("tools/list");
  await c.callTool("charge_card", { order_id: "o2", amount: 10 });
  const retry = await c.callTool("charge_card", { order_id: "o2", amount: 10 });
  assert.equal(retry.isError, true);
  assert.match(textOf(retry), /Do not call charge_card again/);
  assert.equal(textOf(await c.callTool("count_charges", { order_id: "o2" })), "1");
  await c.close();
});
