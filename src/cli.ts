#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { auditTools, formatReport } from "./audit.js";
import { Ekam, type EkamEvent } from "./engine.js";
import { FileJournal, type Journal } from "./journal.js";
import { McpClient } from "./mcp/client.js";
import { runProxyTo } from "./mcp/proxy.js";
import { HttpUpstream, StdioUpstream, type Upstream } from "./mcp/upstream.js";
import type { ToolPolicy } from "./policy.js";
import { isSqlitePath, SqliteJournal } from "./sqlite-journal.js";
import type { IntentRecord } from "./types.js";

interface Config {
  journal?: string;
  defaultEffect?: "read" | "write";
  policies?: ToolPolicy[];
}

const HELP = `ekam - exactly-once side effects for AI agents

Usage
  ekam proxy  [--config file] [--journal path] [--log file] <server>
  ekam audit  [--config file] [--json] <server>
  ekam init   [--force] <server>
  ekam ledger [--journal path] [--state pending|committed|failed|unknown] [--json]
  ekam stats  [--journal path] [--json]
  ekam resolve <intent-prefix> --committed|--failed [--journal path]

Servers
  -- <command...>              a local MCP server over stdio
  --url <endpoint>             a remote MCP server over Streamable HTTP
  --header "Name: value"       an HTTP header for --url, repeatable (auth tokens)

Journals
  A path ending in .db, .sqlite or .sqlite3 is a SQLite journal that many
  workers can share (Node 22.5+). Any other path is a single-writer file log.

Examples
  ekam audit -- npx -y @modelcontextprotocol/server-github
  ekam init -- node ./payments-server.js
  ekam proxy --url https://mcp.example.com/mcp --header "Authorization: Bearer $TOKEN"
  ekam proxy --journal .ekam/ekam.db -- node ./payments-server.js
  ekam ledger --state unknown
  ekam resolve 3f9a1c0e2b7d --committed
`;

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function loadConfig(argv: string[]): Config {
  const path = flag(argv, "--config") ?? (existsSync("ekam.config.json") ? "ekam.config.json" : undefined);
  if (!path) return {};
  return JSON.parse(readFileSync(resolve(path), "utf8")) as Config;
}

function openJournal(argv: string[], cfg: Config, recoverPending = true): Journal {
  const path = resolve(flag(argv, "--journal") ?? process.env.EKAM_JOURNAL ?? cfg.journal ?? ".ekam/journal.jsonl");
  if (isSqlitePath(path)) {
    process.removeAllListeners("warning"); // node:sqlite prints an experimental notice on stderr
    return new SqliteJournal(path);
  }
  return new FileJournal(path, { recoverPending });
}

function eventLogger(argv: string[]): ((e: EkamEvent) => void) | undefined {
  const path = flag(argv, "--log") ?? process.env.EKAM_LOG;
  if (!path) return undefined;
  const file = resolve(path);
  return (e) => appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n");
}

function flags(argv: string[], name: string): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => a === name && argv[i + 1] !== undefined && out.push(argv[i + 1]));
  return out;
}

/** The server to talk to: --url for a remote one, else the command after --. */
function upstreamFrom(argv: string[], own: string[]): Upstream {
  const url = flag(own, "--url");
  if (url) {
    const headers: Record<string, string> = {};
    for (const h of flags(own, "--header")) {
      const i = h.indexOf(":");
      if (i <= 0) throw new Error(`bad --header "${h}", expected "Name: value"`);
      headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
    }
    return new HttpUpstream(url, headers);
  }
  const sep = argv.indexOf("--");
  if (sep < 0 || sep === argv.length - 1) throw new Error("needs a server: --url <endpoint>, or -- <command...>");
  const [command, ...rest] = argv.slice(sep + 1);
  return new StdioUpstream(command, rest);
}

function stats(rows: IntentRecord[]) {
  const by = (f: (r: IntentRecord) => string | undefined) =>
    rows.reduce<Record<string, number>>((m, r) => {
      const k = f(r) ?? "-";
      m[k] = (m[k] ?? 0) + 1;
      return m;
    }, {});
  return {
    intents: rows.length,
    byState: by((r) => r.state),
    byResolution: by((r) => r.resolvedBy),
    retried: rows.filter((r) => r.attempts > 1).length,
    byTool: by((r) => r.tool),
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === "--help" || cmd === "-h") {
    process.stdout.write(HELP);
    return;
  }

  const sep = argv.indexOf("--");
  const own = sep >= 0 ? argv.slice(0, sep) : argv;
  const cfg = loadConfig(own);

  if (cmd === "proxy") {
    const up = upstreamFrom(argv, own);
    const journal = openJournal(own, cfg);
    if (journal instanceof FileJournal) {
      for (const r of journal.recovered) {
        process.stderr.write(`[ekam] recovered in-flight intent ${r.key.slice(0, 12)} (${r.tool}) as unknown\n`);
      }
    }
    const engine = new Ekam({ journal, policies: cfg.policies, defaultEffect: cfg.defaultEffect, onEvent: eventLogger(own) });
    const code = await runProxyTo(engine, up);
    journal.close();
    process.exit(code);
  }

  if (cmd === "audit" || cmd === "init") {
    const client = new McpClient(upstreamFrom(argv, own));
    try {
      await client.initialize();
      const tools = await client.listTools();
      const report = auditTools(client.describe(), tools, cfg.policies ?? []);
      if (cmd === "audit") {
        process.stdout.write(own.includes("--json") ? JSON.stringify(report, null, 2) + "\n" : formatReport(report));
        process.exitCode = report.atRisk > 0 ? 2 : 0;
        return;
      }
      const target = resolve(flag(own, "--config") ?? "ekam.config.json");
      if (existsSync(target) && !own.includes("--force")) throw new Error(`${target} exists; pass --force to overwrite it`);
      const policies = [
        ...(cfg.policies ?? []),
        ...report.findings.filter((f) => f.suggestion).map((f) => f.suggestion!),
      ];
      const config: Config = { journal: cfg.journal ?? ".ekam/journal.jsonl", policies };
      writeFileSync(target, JSON.stringify(config, null, 2) + "\n");
      const n = report.findings.filter((f) => f.suggestion).length;
      process.stdout.write(
        `wrote ${target}: ${n} new polic${n === 1 ? "y" : "ies"} for ${report.writes} write tool${report.writes === 1 ? "" : "s"}.\n` +
          `Review each "key" (the fields that make two calls the same action), add a "reconcile" lookup where the server has one,\n` +
          `then run: ekam audit --config ${flag(own, "--config") ?? "ekam.config.json"} ${flag(own, "--url") ? "--url " + flag(own, "--url") : "-- " + argv.slice(argv.indexOf("--") + 1).join(" ")}\n`
      );
    } finally {
      await client.close();
    }
    return;
  }

  if (cmd === "ledger" || cmd === "stats") {
    const journal = openJournal(own, cfg, false);
    const state = flag(own, "--state");
    const rows = journal.all().filter((r) => !state || r.state === state).sort((a, b) => b.updatedAt - a.updatedAt);
    journal.close();
    if (cmd === "stats") {
      const s = stats(rows);
      if (own.includes("--json")) return void process.stdout.write(JSON.stringify(s, null, 2) + "\n");
      const kv = (m: Record<string, number>) => Object.entries(m).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
      process.stdout.write(
        `intents      ${s.intents}\nstates       ${kv(s.byState)}\nresolved by  ${kv(s.byResolution)}\nretried      ${s.retried}\ntools        ${kv(s.byTool)}\n`
      );
      return;
    }
    if (own.includes("--json")) return void process.stdout.write(rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
    if (rows.length === 0) return void process.stdout.write("no intents\n");
    const pad = (s: string, n: number) => s.padEnd(n).slice(0, n);
    process.stdout.write(`${pad("INTENT", 14)}${pad("TOOL", 22)}${pad("STATE", 11)}${pad("TRIES", 7)}${pad("RESOLVED", 13)}IDENTITY\n`);
    for (const r of rows) {
      process.stdout.write(
        `${pad(r.key.slice(0, 12), 14)}${pad(r.tool, 22)}${pad(r.state, 11)}${pad(String(r.attempts), 7)}${pad(
          r.resolvedBy ?? "-",
          13
        )}${JSON.stringify(r.identity).slice(0, 60)}\n`
      );
    }
    return;
  }

  if (cmd === "resolve") {
    const prefix = argv[1];
    const as = own.includes("--committed") ? "committed" : own.includes("--failed") || own.includes("--retry") ? "failed" : undefined;
    if (!prefix || !as) throw new Error("usage: ekam resolve <intent-prefix> --committed|--failed");
    const journal = openJournal(own, cfg, false);
    const engine = new Ekam({ journal });
    const rec = engine.resolve(prefix, as);
    process.stdout.write(`intent ${rec.key.slice(0, 12)} (${rec.tool}) marked ${rec.state}\n`);
    journal.close();
    return;
  }

  throw new Error(`unknown command: ${cmd}\n\n${HELP}`);
}

main().catch((err) => {
  process.stderr.write(`ekam: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
