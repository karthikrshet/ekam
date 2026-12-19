# Changelog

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
