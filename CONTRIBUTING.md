# Contributing

Thanks for helping make agents safer to run in production.

## Setup

```bash
npm install
npm test
```

## Ground rules

- Every change to the engine needs a test that fails without it. Failure-mode tests are the most valuable kind: name the failure in the test title.
- Defaults stay conservative. A change that makes Ekam more likely to execute twice needs a written argument in the PR.
- No runtime dependencies without discussion. Ekam sits in the money path.
- Run `npm run bench` before and after engine changes and paste both tables in the PR.
- If CLI output changes, run `npm run screenshots` so the README images stay true.

## Good first issues

- A reconciler preset for a public API (Stripe, Razorpay, GitHub, Slack)
- A Postgres `Journal` with `claim` using `INSERT ... ON CONFLICT` and a lease column (see `src/sqlite-journal.ts`)
- A reconciler preset for a popular MCP server, documented in docs/configuration.md
- Server-initiated messages over Streamable HTTP (the GET stream)
