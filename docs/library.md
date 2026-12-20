# Using Ekam as a library

Use the proxy for MCP servers. Use the library for anything else that has side effects: a LangChain or OpenAI tool, a queue consumer, a webhook handler, a cron job.

```bash
npm install github:karthikrshet/ekam   # on npm: ekam-mcp
```

## once()

`once()` wraps an async function, so each intent runs at most once. It throws if the outcome is blocked or failed.

```ts
import { Ekam, FileJournal, once } from "ekam-mcp";

const ekam = new Ekam({
  journal: new FileJournal(".ekam/journal.jsonl"),
  policies: [{ match: "send_invoice", key: ["customerId", "month"] }],
});

const sendInvoice = once(ekam, "send_invoice", async (a: { customerId: string; month: string; note?: string }) => {
  return mailer.send(a.customerId, a.month);
});
```

## ekam.call()

`ekam.call()` gives you the whole outcome, so you decide what each case means:

```ts
const out = await ekam.call(
  { tool: "charge", args: { order_id: "ord_91", amount: 4000 }, scope: runId },
  (args) => stripe.charges.create(args),                       // the side effect
  { reconcile: async (key) => ({ found: await stripe.hasChargeWithKey(key) }) }
);

switch (out.status) {
  case "executed":   // it ran now
  case "replayed":   // it ran before; out.result is the original result
  case "reconciled": // an earlier attempt took effect; confirmed by the lookup
    break;
  case "blocked":    // the outcome is unknown and could not be checked: escalate
  case "failed":     // a definite failure; safe to try again
    console.error(out.error);
}
```

To tell Ekam that an error proves nothing happened, throw `DefiniteFailureError` from the function. Any other error, and any timeout, counts as ambiguous.

## Journals

| Journal | Use it for |
|---|---|
| `MemoryJournal` | Tests, and processes where a restart may forget everything |
| `FileJournal(path)` | One process: an append-only log, fsync'd before each call; pending intents are recovered as unknown on restart |
| `SqliteJournal(path)` | Many workers on one host: atomic claims and leases (Node 22.5+) |

All three implement `Journal`: `get`, `put`, `all`, `close`, and an optional atomic `claim`. A journal for Postgres or Redis is one class, as long as it can claim a key atomically.

## Observing decisions

```ts
const ekam = new Ekam({ onEvent: (e) => logger.info(e) });
// { type: "execute" | "commit" | "replay" | "unknown" | "reconcile" | "block" | "fail" | "wait", key, tool, ... }
ekam.stats; // { executed, replayed, reconciled, blocked, failed, lateCommits, waits }
```

## The proxy in code

```ts
import { Ekam, McpProxy, HttpUpstream, SqliteJournal } from "ekam-mcp";

const engine = new Ekam({ journal: new SqliteJournal("ekam.db"), policies });
await new McpProxy(engine, new HttpUpstream("https://mcp.example.com/mcp", { Authorization: `Bearer ${token}` })).start();
```
