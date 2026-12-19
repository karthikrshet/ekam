#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Ekam } from "./engine.js";
import { FileJournal } from "./journal.js";
import { runProxy } from "./mcp/proxy.js";
import type { ToolPolicy } from "./policy.js";

interface Config {
  journal?: string;
  defaultEffect?: "read" | "write";
  policies?: ToolPolicy[];
}

const HELP = `ekam - exactly-once side effects for AI agents

Usage
  ekam proxy [--config ekam.config.json] [--journal path] -- <mcp server command...>
  ekam ledger [--journal path] [--state pending|committed|failed|unknown]
  ekam resolve <intent-prefix> --committed|--failed [--journal path]

Examples
  ekam proxy -- npx -y @modelcontextprotocol/server-github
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

function journalPath(argv: string[], cfg: Config): string {
  return resolve(flag(argv, "--journal") ?? process.env.EKAM_JOURNAL ?? cfg.journal ?? ".ekam/journal.jsonl");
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
  const path = journalPath(own, cfg);

  if (cmd === "proxy") {
    if (sep < 0 || sep === argv.length - 1) throw new Error("proxy needs an upstream command after --");
    const journal = new FileJournal(path);
    for (const r of journal.recovered) {
      process.stderr.write(`[ekam] recovered in-flight intent ${r.key.slice(0, 12)} (${r.tool}) as unknown\n`);
    }
    const engine = new Ekam({ journal, policies: cfg.policies, defaultEffect: cfg.defaultEffect });
    const [command, ...rest] = argv.slice(sep + 1);
    const code = await runProxy(engine, command, rest);
    journal.close();
    process.exit(code);
  }

  if (cmd === "ledger") {
    const journal = new FileJournal(path, { recoverPending: false });
    const state = flag(own, "--state");
    const rows = journal.all().filter((r) => !state || r.state === state);
    if (rows.length === 0) {
      process.stdout.write("no intents\n");
      return;
    }
    const pad = (s: string, n: number) => s.padEnd(n).slice(0, n);
    process.stdout.write(`${pad("INTENT", 14)}${pad("TOOL", 22)}${pad("STATE", 11)}${pad("TRIES", 7)}${pad("RESOLVED", 13)}IDENTITY\n`);
    for (const r of rows.sort((a, b) => b.updatedAt - a.updatedAt)) {
      process.stdout.write(
        `${pad(r.key.slice(0, 12), 14)}${pad(r.tool, 22)}${pad(r.state, 11)}${pad(String(r.attempts), 7)}${pad(
          r.resolvedBy ?? "-",
          13
        )}${JSON.stringify(r.identity).slice(0, 60)}\n`
      );
    }
    journal.close();
    return;
  }

  if (cmd === "resolve") {
    const prefix = argv[1];
    const as = own.includes("--committed") ? "committed" : own.includes("--failed") || own.includes("--retry") ? "failed" : undefined;
    if (!prefix || !as) throw new Error("usage: ekam resolve <intent-prefix> --committed|--failed");
    const journal = new FileJournal(path, { recoverPending: false });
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
