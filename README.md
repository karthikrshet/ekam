<div align="center">

# Ekam

**Exactly-once side effects for AI agents.**

Your agent charged a customer twice. The model did nothing wrong.<br/>
The tool call timed out, the agent retried, and both requests landed.<br/>
Ekam makes that impossible, with one line in your MCP config.

[Quickstart](#quickstart) · [Audit](#is-your-mcp-server-retry-safe) · [Benchmark](#the-benchmark) · [How it works](#how-it-works) · [Fleets](#many-workers-one-journal) · [Guarantees](#what-ekam-guarantees-and-what-it-does-not) · [Architecture](docs/ARCHITECTURE.md)

![license](https://img.shields.io/badge/license-MIT-black) ![node](https://img.shields.io/badge/node-%3E%3D20-black) ![deps](https://img.shields.io/badge/runtime%20deps-0-black) ![tests](https://img.shields.io/badge/tests-29%20passing-black)

</div>

---

## The problem nobody's agent framework handles

Every agent loop does the same thing when a tool call fails: it tries again.

That is correct for reads. For writes it is a time bomb, because "failed" usually means **"I don't know"**:

| What the agent sees | What actually happened |
|---|---|
| `ECONNRESET` | The charge went through. The ACK was lost. |
| `502 Bad Gateway` | The backend committed, then the load balancer gave up. |
| Timeout after 30s | The request is still running and will finish at 31s. |
| Process crashed | Nobody knows. There is no record either way. |

Then the model makes it worse. On the retry it rewords the arguments: `4000` becomes `"4000.00"`, "Payment for order 91" becomes "Retrying charge for order #91". So even a cache keyed on the exact arguments does not catch the duplicate.

Distributed systems solved this decades ago with idempotency keys and write-ahead logs. Agents threw that away, because the client is now a model that rewrites its own requests.

**Ekam puts it back, without changing your agent, your model, or your MCP server.**

## The 30-second demo

```
$ npm run demo

Without Ekam  (agent -> MCP server)
  attempt 1: ERROR 502 Bad Gateway
  attempt 2: Charged 4000.00 for ord_91 (ch_2)
  customer was charged 2 times

With Ekam     (agent -> ekam proxy -> MCP server)
  attempt 1: ERROR OUTCOME_UNKNOWN: charge_card did not report a clear result (502 Bad Gateway).
             It may already have taken effect, so Ekam will not repeat it blindly.
  attempt 2: [ekam] An earlier attempt did not report back, but find_charge confirms it took effect.
             Not repeated.
  customer was charged 1 time

Result: 2 charges without Ekam, 1 with Ekam. Same agent, same server, zero code changes.
```

## Is your MCP server retry-safe?

Find out in one command, before your agent finds out in production:

```
$ npx ekam audit -- node examples/payments-server.js

  AT RISK    charge_card    no Ekam policy: a timed-out call that the agent retries can take effect twice
  read-only  find_charge    declares readOnlyHint
  read-only  count_charges  declares readOnlyHint

1 of 1 write tool can take effect twice when an agent retries.

Starter policies (review the key fields, then add a reconcile lookup where the server has one):
{ "policies": [ { "match": "charge_card", "key": ["order_id", "amount"] } ] }
```

Point it at any server: `npx ekam audit -- npx -y @modelcontextprotocol/server-github`.

`ekam audit` lists every tool on the server, classifies each write as **AT RISK**, **WEAK** (keyed on all arguments, so a reworded retry slips through), **GUARDED** (blocked when unknown) or **VERIFIED** (checked against the world before any retry), and writes the starter config for you. It leaves free text such as `body` and `note` out of the key fields, because the model rewrites those on every retry. It exits with code 2 while anything is at risk, so you can run it in CI.

## The benchmark

2,000 payment intents. A payments API that fails the way real ones do (lost ACKs, late responses, 5xx after commit, 429s, outages). An agent that behaves the way real agent loops do (retries up to 4 times, rewords arguments, fans out 10% of calls in parallel). Every strategy faces the same seeded fault schedule.

| Strategy | Completed | Escalated to human | Duplicate charges | Customers double-charged | Overcharged |
|---|---:|---:|---:|---:|---:|
| Naive retry | 1,970 | 0 | **628** | **493 (24.7%)** | **INR 16,08,985** |
| Args-hash cache | 1,966 | 0 | **403** | **340 (17.0%)** | **INR 10,56,347** |
| Ekam, block mode | 1,522 | 459 | 0 | 0 | 0 |
| Ekam, verify mode | **1,979** | 0 | **0** | **0** | **0** |

Read the last two rows carefully:

- **Block mode** needs nothing from you. When an outcome is unknown, Ekam refuses to guess and tells the agent to escalate. Zero duplicates, at the cost of asking a human about 23% of the time under this (deliberately brutal) fault rate.
- **Verify mode** adds one read-only lookup tool. Ekam asks the world "did this happen?" before deciding. Zero duplicates **and** more completed payments than naive retry, because it never wastes an attempt re-doing work that already succeeded.

Reproduce it: `npm run bench` (seeded, deterministic, about 20 seconds).

## Quickstart

Ekam is a transparent MCP proxy. Put `ekam proxy --` in front of any server command.

**Claude Code**

```bash
claude mcp add payments -- npx ekam proxy -- node ./payments-server.js
```

**Claude Desktop, Cursor, any MCP client** (`mcpServers` config)

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["ekam", "proxy", "--", "npx", "-y", "@modelcontextprotocol/server-github"]
    }
  }
}
```

That is the whole install. With no config file, every tool not marked `readOnlyHint` is protected with block mode.

**Tell Ekam what an intent is** (`ekam.config.json` next to where the proxy runs):

```json
{
  "policies": [
    {
      "match": "charge_card",
      "key": ["order_id", "amount"],
      "inject": { "field": "idempotency_key" },
      "reconcile": { "tool": "find_charge", "args": { "marker": "{{key}}" }, "found": "^FOUND" }
    },
    {
      "match": "send_email",
      "key": ["to", "subject"],
      "ttlSeconds": 3600
    },
    {
      "match": "create_issue",
      "key": ["repo", "title"],
      "reconcile": { "tool": "search_issues", "args": { "q": "repo:{{args.repo}} in:title \"{{args.title}}\"" }, "found": "\"total_count\":\\s*[1-9]" }
    },
    { "match": "get_*", "effect": "read" }
  ]
}
```

**As a library**, for tools that are not behind MCP:

```ts
import { Ekam, FileJournal, once } from "ekam";

const ekam = new Ekam({
  journal: new FileJournal(".ekam/journal.jsonl"),
  policies: [{ match: "refund", key: ["orderId"], scope: "global" }],
});

const refund = once(ekam, "refund", (a: { orderId: string; reason: string }) => stripe.refunds.create(/* ... */));

await refund({ orderId: "ord_91", reason: "damaged" });              // refunds
await refund({ orderId: "ord_91", reason: "item arrived damaged" }); // same intent: returns the first result
```

## How it works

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

Five mechanisms, each one boring on its own. Together they are the guarantee.

1. **Intent identity from meaning, not tokens.** The key is derived from the fields you declare (`order_id`, `amount`), canonicalised and normalised. `4000`, `"4000.00"` and `" 4000 "` are the same intent. A reworded `note` is not a new payment.
2. **Write-ahead journal.** The `pending` record is fsync'd to disk *before* the side effect leaves the process. If the process dies at any instant, there is evidence an effect may have happened. On restart, orphaned `pending` records become `unknown`.
3. **Single-flight.** When the model fans out the same call twice in parallel, the second waits for the first and shares its result.
4. **Replay.** A committed intent never runs again within its TTL. The agent gets the original result, plus a note that nothing was repeated.
5. **`unknown` as a first-class state.** This is the part everything else gets wrong. An ambiguous outcome is not a failure, so it is never retried blindly. Ekam first waits a bounded grace period for the original request to land, then asks a reconcile tool, and only re-executes when absence is *proven*. Without a reconciler, it blocks and tells the agent, in plain language, not to try again.

The agent-facing message is part of the design. Models follow tool results. `OUTCOME_UNKNOWN ... Do not call charge_card again for this intent. Tell the user the action needs verification` turns a retry loop into an escalation.

Ekam also rewrites `tools/list` so protected tools carry `idempotentHint: true`, telling MCP clients that retries through this proxy are now safe.

## Many workers, one journal

Run ten agent workers off one queue and the same intent can arrive at two of them at once. Point them all at one SQLite journal (Node 22.5+, built in, still zero dependencies):

```bash
ekam proxy --journal /var/lib/ekam/ekam.db -- node ./payments-server.js
```

```ts
import { Ekam, SqliteJournal } from "ekam";
const ekam = new Ekam({ journal: new SqliteJournal("/var/lib/ekam/ekam.db"), policies });
```

- **Atomic claims.** Each attempt takes an `IMMEDIATE` transaction to claim its intent. Two workers racing on one intent cannot both win: the loser waits for the winner's outcome and replays it.
- **Leases, not locks.** A claim expires after `timeoutMs + graceMs`. If its worker dies mid-call, the intent reads as `unknown` and goes through reconcile or escalation. It is never treated as free to run again.
- **Tested hard.** In the suite, 8 workers race over 40 intents, 320 calls in all, and each intent executes exactly once.

## What Ekam guarantees, and what it does not

Exactly-once *delivery* over an unreliable network is impossible. Ekam does not claim it. It guarantees exactly-once **effect per intent**, within these bounds:

| Guaranteed | Not guaranteed |
|---|---|
| A committed intent is never re-executed within its TTL | That the first attempt was the right action (that is what evals and approvals are for) |
| An ambiguous outcome is never retried until proven absent | Dedup across machines (the SQLite journal covers workers on one host; a Postgres journal is on the roadmap) |
| A crash mid-call is detected on restart | Effects caused outside Ekam, by other clients of the same API |
| Parallel duplicates execute once | Reconcile correctness: your lookup tool must be truthful |

## Where Ekam fits

| | What it gives you | What it does not |
|---|---|---|
| MCP `idempotentHint` | A *hint* that a tool is safe to retry | Any enforcement. The spec says clients must not trust it from untrusted servers. |
| Durable execution (Temporal, Restate, DBOS) | Exactly-once workflows, if you rewrite your agent on their runtime | Drop-in protection for an existing agent and an MCP server you do not own |
| Idempotency-key libraries | Dedup on a key you supply | Handling of the ambiguous case, crash recovery, reworded arguments |
| **Ekam** | Drop-in proxy, intent keys from meaning, WAL, `unknown` state with reconcile | A workflow engine. Ekam is one layer, and it composes with all of the above. |

## CLI

```
ekam proxy  [--config file] [--journal path] [--log file] -- <mcp server command...>
ekam audit  [--config file] [--json] -- <mcp server command...>
ekam ledger [--journal path] [--state pending|committed|failed|unknown] [--json]
ekam stats  [--journal path] [--json]
ekam resolve <intent-prefix> --committed | --failed
```

A journal path ending in `.db`, `.sqlite` or `.sqlite3` is the shared SQLite journal; anything else is the single-writer file log. `--log` (or `EKAM_LOG`) appends every decision the engine makes (execute, commit, replay, unknown, reconcile, block, wait) as JSON lines, ready for your log pipeline.

`ekam ledger --state unknown` is your on-call view: every action whose outcome a human should confirm.

```
INTENT        TOOL                  STATE      TRIES  RESOLVED     IDENTITY
65b8354df918  charge_card           committed  1      reconciled   {"order_id":"ord_91","amount":4000}
1c07e9a2b4f3  send_email            unknown    1      -            {"to":"ops@acme.com","subject":"Q4 invoice"}
```

## Policy reference

| Field | Default | Meaning |
|---|---|---|
| `match` | required | Tool name or glob (`stripe_*`) |
| `effect` | `write` (or `read` if the tool has `readOnlyHint`) | `read` passes straight through |
| `key` | all arguments | Argument paths that define the intent |
| `normalize` | `true` | Ignore case, whitespace, `"40"` vs `40` |
| `scope` | `run` | `global` dedups across runs (never refund an order twice) |
| `ttlSeconds` | `86400` | How long a committed result is replayed |
| `timeoutMs` | `30000` | Per-attempt deadline |
| `graceMs` | `3 x timeoutMs` | How long a retry waits for a straggling original |
| `definiteErrors` | common 4xx patterns | Errors that prove nothing happened |
| `onUnknown` | `reconcile` if available, else `block` | `retry` only when the downstream API honours the injected key |
| `inject` | none | Pass the intent key downstream (`set` or `append` to a field) |
| `reconcile` | none | Read-only tool, args template (`{{key}}`, `{{args.x}}`) and a `found` regex |

Scope per run from the client with `_meta: { "ekam/scope": "<run-id>" }`, or set `EKAM_SCOPE`.

## Design

- Zero runtime dependencies. The MCP wire protocol is handled directly, so the proxy works with any server and any transport-compatible client.
- The engine depends on a small `Journal` interface: `get`, `put`, `all`, `close`, and an optional atomic `claim` for shared journals. Memory, file (WAL) and SQLite journals ship today; a Postgres or Redis journal is a single class.
- Conservative by default: an unmatched tool is a write, an unclassified error is ambiguous. Every default errs toward "do not do it twice".

Full write-up, including the failure-mode analysis and design decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Roadmap

- [x] Engine: intent keys, WAL, single-flight, replay, unknown state, late commit
- [x] MCP stdio proxy with `tools/list` annotation
- [x] Chaos benchmark and end-to-end demo
- [x] `ekam audit`: retry-safety report and starter config for any MCP server
- [x] Shared SQLite journal with atomic claims and leases for worker fleets
- [x] `ekam stats`, `ekam ledger --json`, JSON-lines decision log
- [ ] Postgres and Redis journals for fleets across machines
- [ ] Streamable HTTP transport
- [ ] Built-in reconcilers for Stripe, Razorpay, GitHub, Gmail, Slack
- [ ] Human-in-the-loop resolution (approve or reject `unknown` intents from Slack)
- [ ] OpenTelemetry spans for every decision

## Development

```bash
npm install
npm test        # 29 tests: engine, crash recovery, multi-worker SQLite, audit, end-to-end proxy
npm run demo    # the before/after above
npm run bench   # the table above
```

## License

MIT. Built by [Karthik Rajesh Shet](https://karthikshet.com).

If Ekam saved you from a double charge, a star helps other people find it.
