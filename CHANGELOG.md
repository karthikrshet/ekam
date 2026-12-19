# Changelog

## 0.1.0

- Exactly-once engine: intent identity from declared fields, write-ahead journal, single-flight, replay, `unknown` state, late commit, reconcile
- File journal with fsync, crash recovery of in-flight intents, torn-line tolerance and compaction
- Transparent MCP stdio proxy with `tools/list` annotation
- CLI: `proxy`, `ledger`, `resolve`
- Chaos benchmark and end-to-end demo
