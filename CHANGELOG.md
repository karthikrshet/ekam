# Changelog

## 0.3.0

- Remote servers: `ekam proxy --url <endpoint>` speaks MCP Streamable HTTP (JSON and SSE responses, session ids, `--header` for auth). A request lost in transit counts as an unknown outcome, never as a definite failure
- `ekam init`: audits a server and writes `ekam.config.json` with starter policies
- `ekam audit --url` audits remote servers too
- Installs straight from GitHub: `npx -y github:karthikrshet/ekam`; on npm the package is `ekam-mcp` (`ekam` was taken), and the command stays `ekam`
- `McpProxy` takes an `Upstream` (`StdioUpstream`, `HttpUpstream`); the stdio constructor still works
- README rewritten with images generated from real command output (`npm run screenshots`), a banner and an architecture diagram
- New docs: configuration reference, library guide, Claude Desktop example; SECURITY.md, issue and PR templates
- 33 tests, including the proxy against a live HTTP server in JSON and SSE modes

## 0.2.0

- `ekam audit`: connects to any MCP server, rates each write tool AT RISK, WEAK, GUARDED or VERIFIED, prints starter policies that keep free text out of key fields, and exits 2 while anything is at risk
- `SqliteJournal`: a journal many workers can share, with atomic `IMMEDIATE` claims and leases that expire to `unknown`, never to free
- Cross-process single-flight in the engine: a worker that loses a claim waits for the winner's outcome
- `ekam stats`, `ekam ledger --json`, and `--log` / `EKAM_LOG` for a JSON-lines decision log
- Journal chosen by path: `.db`, `.sqlite` or `.sqlite3` means SQLite
- 29 tests, including 8 workers racing on 40 intents

## 0.1.0

- Exactly-once engine: intent identity from declared fields, write-ahead journal, single-flight, replay, `unknown` state, late commit, reconcile
- File journal with fsync, crash recovery of in-flight intents, torn-line tolerance and compaction
- Transparent MCP stdio proxy with `tools/list` annotation
- CLI: `proxy`, `ledger`, `resolve`
- Chaos benchmark and end-to-end demo
