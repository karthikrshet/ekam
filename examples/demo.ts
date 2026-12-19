/**
 * npm run demo
 *
 * The same agent behaviour against the same flaky payments MCP server,
 * first directly, then through the Ekam proxy.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioClient, textOf } from "./client.js";

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, "payments-server.js");
const cli = join(here, "..", "src", "cli.js");

/** What an agent loop does: call, and if it errors, rephrase and try again. */
async function agentPays(client: StdioClient, log: (s: string) => void) {
  const attempts = [
    { order_id: "ord_91", amount: 4000, note: "Payment for order 91" },
    { order_id: "ord_91", amount: "4000.00", note: "Retrying charge for order #91" },
  ];
  for (const [i, args] of attempts.entries()) {
    const r = await client.callTool("charge_card", args);
    log(`  attempt ${i + 1}: ${r.isError ? "ERROR " : ""}${textOf(r)}`);
    if (!r.isError) return;
  }
}

async function scenario(title: string, client: StdioClient) {
  console.log(`\n${title}`);
  await client.initialize();
  await agentPays(client, console.log);
  const count = textOf(await client.callTool("count_charges", { order_id: "ord_91" }));
  console.log(`  customer was charged ${count} time${count === "1" ? "" : "s"}`);
  await client.close();
  return Number(count);
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "ekam-demo-"));
  const config = join(dir, "ekam.config.json");
  writeFileSync(
    config,
    JSON.stringify({
      policies: [
        {
          match: "charge_card",
          key: ["order_id", "amount"],
          inject: { field: "idempotency_key" },
          reconcile: { tool: "find_charge", args: { marker: "{{key}}" }, found: "^FOUND" },
        },
      ],
    })
  );

  const direct = await scenario("Without Ekam  (agent -> MCP server)", new StdioClient("node", [server]));
  const guarded = await scenario(
    "With Ekam     (agent -> ekam proxy -> MCP server)",
    new StdioClient("node", [cli, "proxy", "--config", config, "--journal", join(dir, "journal.jsonl"), "--", "node", server])
  );

  console.log(`\nResult: ${direct} charges without Ekam, ${guarded} with Ekam. Same agent, same server, zero code changes.\n`);
  process.exit(direct === 2 && guarded === 1 ? 0 : 1);
}

main();
