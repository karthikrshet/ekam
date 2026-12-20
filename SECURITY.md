# Security

Ekam sits in the path of actions that move money and send messages, so correctness bugs are treated as security issues.

## Reporting

Please don't open a public issue for a vulnerability, or for a bug that can cause a side effect to run twice. Use GitHub's private vulnerability reporting instead (the Security tab, then "Report a vulnerability"). Include steps to reproduce, and the journal type and policy you used.

## Scope

- Any way to make a committed or unknown intent execute again within its TTL
- Journal corruption or loss on crash
- Injection through tool arguments, reconcile templates or config into commands or queries
- Leaks of journal contents: the journal stores tool arguments and results, so protect it like your logs

## Operating safely

- The journal holds tool arguments and results. Keep it out of shared or public folders, and give it the same retention rules as your logs.
- Pass secrets to remote servers with `--header` from environment variables, never in config files you commit.
- `ekam resolve` overrides the engine's decision. Treat it like a production database write.
