/**
 * npm run screenshots
 *
 * Regenerates docs/images/*.svg from REAL command output: nothing in the
 * README's terminal images is typed by hand. Each command runs against the
 * built CLI and the demo servers in examples/.
 */
import { spawnSync } from "node:child_process";
import { McpClient } from "../src/mcp/client.js";
import { StdioUpstream } from "../src/mcp/upstream.js";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OUT = "docs/images";
const CLI = "dist/src/cli.js";
const SERVER = "dist/examples/payments-server.js";
mkdirSync(OUT, { recursive: true });

const C = { bg: "#14202E", bar: "#1B2A3B", text: "#ECE6DA", dim: "#93A1B3", red: "#FF8466", green: "#74D6A4", amber: "#F2B84B", blue: "#8FB8FF" };

function color(line: string): string {
  if (/^\$ /.test(line)) return C.blue;
  if (/AT RISK|WEAK|ERROR|charged 2 times|can take effect twice|OUTCOME_UNKNOWN|^naive|^args-hash/.test(line)) return C.red;
  if (/VERIFIED|GUARDED|protected|charged 1 time|^ekam \(verify\)|reconciled|Not repeated|confirms/.test(line)) return C.green;
  if (/^ekam \(block\)|unknown/.test(line)) return C.amber;
  if (/^\s*(read-only|#)|^Result|^-{3}|^\s*$/.test(line)) return C.dim;
  return C.text;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Wrap long lines at a column; continuation lines keep their line's color. */
function wrap(lines: string[], cols: number): { text: string; fill: string }[] {
  const out: { text: string; fill: string }[] = [];
  for (const l of lines) {
    const fill = color(l);
    if (l.length <= cols) { out.push({ text: l, fill }); continue; }
    let rest = l;
    const indent = " ".repeat(Math.min(12, l.match(/^\s*/)![0].length + 2));
    let first = true;
    while (rest.length > 0) {
      const room = first ? cols : cols - indent.length;
      let cut = rest.length <= room ? rest.length : rest.lastIndexOf(" ", room);
      if (cut <= 0) cut = room;
      out.push({ text: (first ? "" : indent) + rest.slice(0, cut).trimEnd(), fill });
      rest = rest.slice(cut).trimStart();
      first = false;
    }
  }
  return out;
}

function terminal(name: string, title: string, command: string, output: string, cols = 100) {
  const lines = wrap(["$ " + command, ...output.replace(/\s+$/, "").split("\n")], cols);
  const cw = 8.4, lh = 21, padX = 24, top = 52;
  const width = Math.ceil(Math.max(64, ...lines.map((l) => l.text.length)) * cw + padX * 2);
  const height = top + lines.length * lh + 26;
  const body = lines
    .map((l, i) => `<text x="${padX}" y="${top + 14 + i * lh}" fill="${l.fill}">${esc(l.text)}</text>`)
    .join("\n");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">
<rect width="${width}" height="${height}" rx="12" fill="${C.bg}"/>
<rect width="${width}" height="36" rx="12" fill="${C.bar}"/><rect y="24" width="${width}" height="12" fill="${C.bar}"/>
<circle cx="22" cy="18" r="6" fill="#FF6B5E"/><circle cx="42" cy="18" r="6" fill="#F2B84B"/><circle cx="62" cy="18" r="6" fill="#74D6A4"/>
<text x="${width / 2}" y="23" fill="${C.dim}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="13" text-anchor="middle">${esc(title)}</text>
<g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace" font-size="14" xml:space="preserve">
${body}
</g>
</svg>
`;
  writeFileSync(join(OUT, name + ".svg"), svg);
  process.stdout.write(`wrote ${OUT}/${name}.svg (${lines.length} lines)\n`);
}

const run = (args: string[], env: Record<string, string> = {}, input?: string) => {
  const r = spawnSync("node", args, { encoding: "utf8", env: { ...process.env, ...env }, input });
  return (r.stdout ?? "") + (r.stderr && !/ExperimentalWarning/.test(r.stderr) ? "" : "");
};

// 1. The before/after demo.
terminal("demo", "npm run demo", "npm run demo", run(["dist/examples/demo.js"]).replace(/^\n/, ""), 104);

// 2. The audit, before and after a policy.
terminal("audit", "ekam audit", "ekam audit -- node payments-server.js",
  run([CLI, "audit", "--", "node", SERVER]).replace(SERVER, "payments-server.js").replace(/^ekam audit: .*\n/, ""), 104);

const dir = mkdtempSync(join(tmpdir(), "ekam-shots-"));
const config = join(dir, "ekam.config.json");
writeFileSync(config, JSON.stringify({ policies: [{ match: "charge_card", key: ["order_id", "amount"], inject: { field: "idempotency_key" }, reconcile: { tool: "find_charge", args: { marker: "{{key}}" }, found: "^FOUND" } }] }, null, 2));
terminal("audit-verified", "ekam audit, after adding the policy", "ekam audit --config ekam.config.json -- node payments-server.js",
  run([CLI, "audit", "--config", config, "--", "node", SERVER]).replace(/^ekam audit: .*\n/, ""), 104);

// 3. The benchmark.
terminal("bench", "npm run bench", "npm run bench", run(["dist/bench/chaos.js"]).replace(/\nwritten to .*\n?/, "").replace(/^\n/, ""), 104);

// 4. A proxied session, then the ledger and stats.
const journal = join(dir, "ekam.db");
const proxy = new McpClient(new StdioUpstream("node", [CLI, "proxy", "--config", config, "--journal", journal, "--", "node", SERVER]));
await proxy.initialize();
for (const [i, o] of ["ord_91", "ord_92", "ord_93"].entries()) {
  const amount = 4000 + i * 500;
  await proxy.request("tools/call", { name: "charge_card", arguments: { order_id: o, amount } });
  await proxy.request("tools/call", { name: "charge_card", arguments: { order_id: o, amount: amount + ".00", note: "retry" } });
}
await proxy.request("tools/call", { name: "charge_card", arguments: { order_id: "ord_91", amount: 4000, note: "the model asks again" } });
await proxy.close();
terminal("ledger", "ekam ledger", "ekam ledger --journal .ekam/ekam.db", run([CLI, "ledger", "--journal", journal]), 104);
terminal("stats", "ekam stats", "ekam stats --journal .ekam/ekam.db", run([CLI, "stats", "--journal", journal]), 80);
