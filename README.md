<p align="center">
  <img src="docs/images/banner.svg" alt="Ekam: exactly-once side effects for AI agents" width="100%">
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#is-your-mcp-server-retry-safe">Audit</a> ·
  <a href="#the-benchmark">Benchmark</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#many-workers-one-journal">Fleets</a> ·
  <a href="docs/configuration.md">Configuration</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-1F4E8C" alt="MIT license">
  <img src="https://img.shields.io/badge/node-%3E%3D20-1F4E8C" alt="Node 20 or newer">
  <img src="https://img.shields.io/badge/runtime%20dependencies-0-1F4E8C" alt="zero runtime dependencies">
  <img src="https://img.shields.io/badge/tests-33%20passing-1F4E8C" alt="33 tests passing">
  <img src="https://img.shields.io/badge/MCP-stdio%20%7C%20Streamable%20HTTP-1F4E8C" alt="MCP stdio and Streamable HTTP">
</p>

---

**Your AI agent charged a customer twice, and the model did nothing wrong.**

The tool call timed out, so the agent retried. Both requests went through.

Ekam is a drop-in proxy for any MCP server that makes every side effect happen **once per intent**: a charge, an email, a refund, a ticket. You add one line to your MCP config. Your agent, your model and your server stay exactly as they are.

<p align="center">
  <img src="docs/images/demo.svg" alt="npm run demo: without Ekam the customer is charged twice; with Ekam, once" width="92%">
</p>

## The problem every agent framework ships with

Every agent loop does the same thing when a tool call fails: it tries again. For reads, that's correct. For writes, it's a time bomb, because a "failure" often means **"I don't know"**:

| What the agent sees | What actually happened |
|---|---|
| `ECONNRESET` | The charge went through, but the acknowledgement was lost. |
| `502 Bad Gateway` | The backend committed, then the load balancer gave up. |
| Timeout after 30 s | The request is still running, and will finish at 31 s. |
| The process crashed | Nobody knows. There is no record either way. |

Then the model makes it worse. On the retry it rewords the arguments: `4000` becomes `"4000.00"`, and "Payment for order 91" becomes "Retrying charge for order #91". So even a cache keyed on the exact arguments misses the duplicate.

Distributed systems solved this decades ago with idempotency keys and write-ahead logs. Agents lost both, because the client is now a model that rewrites its own requests. **Ekam puts them back.**

## Quickstart

No install is needed. Run it straight from GitHub with `npx` (on npm it will be the `ekam-mcp` package; the command is `ekam`):

```bash
# 1. Is your server retry-safe? (it exits with code 2 if not)
npx -y github:karthikrshet/ekam audit -- npx -y @modelcontextprotocol/server-github

# 2. Write a starter config from what the audit found
npx -y github:karthikrshet/ekam init -- npx -y @modelcontextprotocol/server-github

# 3. Put Ekam in front of the server
npx -y github:karthikrshet/ekam proxy -- npx -y @modelcontextprotocol/server-github
```

**Claude Code**

```bash
claude mcp add payments -- npx -y github:karthikrshet/ekam proxy -- node ./payments-server.js
```

**Claude Desktop, Cursor, or any MCP client** (the `mcpServers` config; a full file is in [examples/claude-desktop.json](examples/claude-desktop.json))

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "github:karthikrshet/ekam", "proxy", "--", "npx", "-y", "@modelcontextprotocol/server-github"]
    }
  }
}
```

**A remote server** over Streamable HTTP, with auth:

```bash
ekam proxy --url https://mcp.example.com/mcp --header "Authorization: Bearer $TOKEN"
```

With no config file, Ekam protects every tool that isn't marked `readOnlyHint`, in block mode. `ekam init` writes a better starting point, and [docs/configuration.md](docs/configuration.md) explains every field.

## Is your MCP server retry-safe?

`ekam audit` connects to any server, lists its tools, and answers the question no agent runtime asks: *if this call times out and the agent retries, can the effect happen twice?*

<p align="center">
  <img src="docs/images/audit.svg" alt="ekam audit: charge_card is AT RISK, with a starter policy" width="80%">
</p>

Each write tool is rated **AT RISK**, **WEAK** (keyed on every argument, so a reworded retry slips through), **GUARDED** (unknown outcomes are blocked) or **VERIFIED** (Ekam checks with the server before any retry). The starter policy leaves free text such as `body` and `note` out of the key, because the model rewrites those on every retry. Add the policy, and the same command confirms it:

<p align="center">
  <img src="docs/images/audit-verified.svg" alt="ekam audit after the policy: VERIFIED" width="80%">
</p>

The exit code is 2 while anything is at risk, so the audit can run in CI.

## The benchmark

The benchmark runs 2,000 payment intents against a payments API that fails the way real ones do: lost acknowledgements, late responses, 5xx errors after the write committed, 429s and outages. The agent behaves the way real agent loops do. It retries up to 4 times, rewords its arguments, and fans out 10% of its calls in parallel. Every strategy faces the same seeded fault schedule.

<p align="center">
  <img src="docs/images/bench.svg" alt="npm run bench: naive retry double-charges 493 customers; Ekam none" width="92%">
</p>

| Strategy | Completed | Escalated | Duplicate charges | Customers double-charged | Overcharged |
|---|---:|---:|---:|---:|---:|
| Naive retry | 1,970 | 0 | **628** | **493 (24.7%)** | **INR 16,08,985** |
| Args-hash cache | 1,966 | 0 | **403** | **340 (17.0%)** | **INR 10,56,347** |
| Ekam, block mode | 1,522 | 459 | 0 | 0 | 0 |
| Ekam, verify mode | **1,979** | 0 | **0** | **0** | **0** |

- **Block mode** needs nothing from you. When an outcome is unknown, Ekam refuses to guess and tells the agent to escalate. Under this deliberately harsh fault rate, that means asking a human about 23% of the time.
- **Verify mode** needs one read-only lookup tool. Ekam asks the server "did this happen?" before it decides. The result is zero duplicates and more completed payments than naive retry, because Ekam never wastes an attempt redoing work that already succeeded.

To reproduce it, run `npm run bench`. It's seeded and deterministic, and takes about 20 seconds.

## How it works

<p align="center">
  <img src="docs/images/architecture.svg" alt="Agent to ekam proxy to MCP server, with the journal below the proxy" width="92%">
</p>

```mermaid
stateDiagram-v2
    [*] --> pending: intent journaled (fsync)<br/>BEFORE the call is sent
    pending --> committed: success
    pending --> failed: definite error (400, 401, 404, 422...)
    pending --> unknown: timeout, reset, 5xx, crash
    unknown --> committed: late response lands<br/>or reconcile finds it
    unknown --> pending: reconcile proves absence<br/>(safe to execute again)
    unknown --> blocked: no reconciler<br/>(agent is told to escalate)
    committed --> [*]: retries replay the stored result
    failed --> pending: retry allowed
```

1. **Intent keys come from meaning, not tokens.** A key is built from the fields you declare (`order_id`, `amount`), then canonicalised and normalised. `4000`, `"4000.00"` and `" 4000 "` are the same intent, and a reworded `note` is not a new payment.
2. **A write-ahead journal.** The `pending` record is saved to disk *before* the side effect leaves the process. If the process dies mid-call, the evidence is already there. On restart, orphaned records become `unknown`.
3. **One in flight per intent.** Duplicates that arrive in parallel wait for the first call and share its result. With the SQLite journal this holds across processes too.
4. **Replay.** A committed intent never runs again within its TTL. The agent gets the original result, plus a note that nothing was repeated.
5. **`unknown` is a real state.** This is what everything else gets wrong. An ambiguous outcome is not a failure, so Ekam never retries it blindly. It waits briefly for the original call to land, then asks a reconcile tool, and executes again only once absence is *proven*. With no reconciler, it blocks and tells the agent, in plain words, not to try again.

The message the agent sees is part of the design. Models follow tool results, so `OUTCOME_UNKNOWN ... Do not call charge_card again for this intent. Tell the user the action needs verification` turns a retry loop into an escalation. Ekam also marks protected tools with `idempotentHint: true` in `tools/list`.

## Many workers, one journal

Run ten agent workers off one queue, and the same intent can reach two of them at once. Point them all at one SQLite journal. It's built into Node 22.5 and later, so there are still zero dependencies.

```bash
ekam proxy --journal /var/lib/ekam/ekam.db -- node ./payments-server.js
```

- **Atomic claims.** Each attempt claims its intent in an `IMMEDIATE` transaction, so two racing workers can't both win. The loser waits for the winner's outcome and replays it.
- **Leases, not locks.** A claim expires after `timeoutMs + graceMs`. If its worker dies mid-call, the intent reads as `unknown` and goes to reconcile or escalation. It is never treated as free to run again.
- **Tested hard.** In the test suite, 8 workers race over 40 intents, 320 calls in all, and each intent executes exactly once.

## See what happened

Every decision is recorded. `ekam ledger --state unknown` is your on-call view: every action whose outcome a human should confirm.

<p align="center">
  <img src="docs/images/ledger.svg" alt="ekam ledger: three charges, each committed once after reconcile" width="92%">
</p>

<p align="center">
  <img src="docs/images/stats.svg" alt="ekam stats" width="55%">
</p>

`--log events.jsonl` (or `EKAM_LOG`) records each decision (execute, commit, replay, unknown, reconcile, block, wait) as JSON lines for your log pipeline. `ekam resolve <intent> --committed | --failed` settles an intent by hand.

## As a library

For tools that aren't behind MCP, such as a LangChain tool, a queue consumer or a plain function:

```ts
import { Ekam, SqliteJournal, once } from "ekam-mcp";

const ekam = new Ekam({
  journal: new SqliteJournal(".ekam/ekam.db"),
  policies: [{ match: "refund", key: ["orderId"], scope: "global" }],
});

const refund = once(ekam, "refund", (a: { orderId: string; reason: string }) => payments.refund(a.orderId));

await refund({ orderId: "ord_91", reason: "damaged" });              // refunds
await refund({ orderId: "ord_91", reason: "item arrived damaged" }); // same intent: returns the first result
```

`ekam.call()` returns the full outcome (`executed`, `replayed`, `reconciled`, `blocked` or `failed`) if you'd rather handle each case yourself. See [docs/library.md](docs/library.md).

## What Ekam guarantees, and what it doesn't

Exactly-once *delivery* over an unreliable network is impossible, and Ekam doesn't claim it. What it guarantees is exactly-once **effect per intent**, within these limits:

| Guaranteed | Not guaranteed |
|---|---|
| A committed intent is never re-executed within its TTL | That the first attempt was the right action (that's what evals and approvals are for) |
| An ambiguous outcome is never retried until absence is proven | Deduplication across machines (SQLite covers the workers on one host; a Postgres journal is on the roadmap) |
| A crash mid-call is detected on restart | Effects caused by other clients of the same API, outside Ekam |
| Parallel duplicates execute once, across processes with SQLite | That a reconcile tool tells the truth |

## Where Ekam fits

| | What you get | What you don't |
|---|---|---|
| MCP `idempotentHint` | A *hint* that a tool is safe to retry | Any enforcement. The spec says clients must not trust it from untrusted servers. |
| Durable execution (Temporal, Restate, DBOS) | Exactly-once workflows, if you rewrite your agent on their runtime | Drop-in protection for an existing agent and an MCP server you don't own |
| Idempotency-key libraries | Deduplication on a key you supply | Handling of the ambiguous case, crash recovery, or reworded arguments |
| **Ekam** | A drop-in proxy, intent keys from meaning, a write-ahead journal, `unknown` resolved by reconcile, an audit | A workflow engine. Ekam is one layer, and it works alongside all of the above. |

## FAQ

**Does it slow my agent down?** Ekam adds one fsync before and one after each write tool call, well under a millisecond on an SSD, which is noise next to a model round trip. Read tools pass straight through.

**What if my API already takes idempotency keys?** Then use them. Set `inject: { field: "idempotency_key" }` and `onUnknown: "retry"`. Ekam derives a stable key from the intent and passes it through, so retries are safe on the server's side too.

**What does the agent see when Ekam blocks a call?** A normal tool result with `isError: true` and a plain-language explanation. Models handle that well: they stop and tell the user.

**Will it break my server's other features?** No. Every message except `tools/call` passes through untouched, including resources, prompts, sampling and notifications.

**Can a reworded retry still slip through?** Only if the fields you put in the key change. Choose key fields that define the action (who, what and how much) and leave free text out. `ekam init` does that for you.

## Roadmap

- [x] Engine: intent keys, write-ahead journal, single-flight, replay, unknown state, late commit
- [x] MCP proxy for stdio and Streamable HTTP servers, with `tools/list` annotations
- [x] `ekam audit` and `ekam init`
- [x] A shared SQLite journal with atomic claims and leases
- [x] `ekam ledger`, `ekam stats`, a JSON-lines decision log
- [ ] Postgres and Redis journals for fleets across machines
- [ ] Built-in reconcilers for Stripe, Razorpay, GitHub, Gmail and Slack
- [ ] Human-in-the-loop resolution of `unknown` intents from Slack
- [ ] OpenTelemetry spans for every decision

## Development

```bash
git clone https://github.com/karthikrshet/ekam && cd ekam
npm install
npm test             # 33 tests: engine, crash recovery, multi-worker SQLite, audit, stdio and HTTP proxies
npm run demo         # the before and after at the top of this page
npm run bench        # the benchmark table
npm run screenshots  # regenerates docs/images from real command output
```

Every terminal image in this README comes from real output, produced by `scripts/screenshots.ts`. Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

MIT, by [Karthik Rajesh Shet](https://karthikshet.com).

If Ekam saved you from a double charge, a star helps other people find it.
