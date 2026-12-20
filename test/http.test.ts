import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { startPaymentsHttp } from "../examples/payments-http-server.js";
import { McpClient } from "../src/mcp/client.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli.js");
const textOf = (r: any): string => (r?.content ?? []).map((c: any) => c.text).join(" ");

/** Drive `ekam proxy --url` over stdio, as an MCP client would. */
function proxyTo(url: string, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "ekam-http-"));
  const config = join(dir, "ekam.config.json");
  writeFileSync(config, JSON.stringify({ policies: [{ match: "charge_card", key: ["order_id", "amount"], inject: { field: "idempotency_key" }, reconcile: { tool: "find_charge", args: { marker: "{{key}}" }, found: "^FOUND" } }] }));
  const proc = spawn("node", [cli, "proxy", "--config", config, "--journal", join(dir, "j.jsonl"), "--url", url, ...extra], { stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map<number, (m: any) => void>();
  createInterface({ input: proc.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  let seq = 0;
  const request = (method: string, params: any = {}) => new Promise<any>((r) => { const id = ++seq; waiting.set(id, r); proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  const close = () => new Promise<void>((r) => { proc.on("exit", () => r()); proc.stdin.end(); });
  return { request, close };
}

for (const sse of [false, true]) {
  test(`remote server over Streamable HTTP (${sse ? "SSE" : "JSON"} responses): a 502 retry is reconciled`, async () => {
    const server = await startPaymentsHttp(0, { sse });
    const c = proxyTo(server.url);
    try {
      await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
      const list = await c.request("tools/list");
      assert.equal(list.result.tools.find((t: any) => t.name === "charge_card").annotations.idempotentHint, true);
      const first = await c.request("tools/call", { name: "charge_card", arguments: { order_id: "o1", amount: 10 } });
      assert.match(textOf(first.result), /OUTCOME_UNKNOWN/);
      const retry = await c.request("tools/call", { name: "charge_card", arguments: { order_id: "o1", amount: "10.00" } });
      assert.equal(retry.result._meta["ekam/status"], "reconciled");
      const count = await c.request("tools/call", { name: "count_charges", arguments: { order_id: "o1" } });
      assert.equal(textOf(count.result), "1");
    } finally {
      await c.close();
      server.close();
    }
  });
}

test("headers reach the remote server (bearer auth)", async () => {
  const server = await startPaymentsHttp(0, { token: "s3cret" });
  const denied = McpClient.http(server.url);
  await assert.rejects(denied.initialize(), /401/);
  await denied.close();
  const ok = McpClient.http(server.url, { Authorization: "Bearer s3cret" });
  await ok.initialize();
  assert.equal((await ok.listTools()).length, 3);
  await ok.close();
  server.close();
});

test("an unreachable remote server makes the call ambiguous, never a silent retry", async () => {
  const c = proxyTo("http://127.0.0.1:9/mcp");
  try {
    const init = await c.request("initialize", {});
    assert.match(init.error.message, /upstream unreachable/);
    const call = await c.request("tools/call", { name: "charge_card", arguments: { order_id: "o9", amount: 1 } });
    assert.match(textOf(call.result), /OUTCOME_UNKNOWN/);
  } finally {
    await c.close();
  }
});
