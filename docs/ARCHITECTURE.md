# Ekam architecture

This document explains why Ekam is built the way it is. It is written for engineers deciding whether to trust it with money.

## 1. Problem statement

An agent turns a goal into tool calls. Some calls change the world: charge a card, send an email, open a ticket, merge a PR. Each such call is an **intent**. The requirement is:

> For every intent, the world changes at most once, and the agent learns the truth about whether it did.

Three properties of agents make this harder than in a conventional service:

1. **Retries are automatic and eager.** Agent loops retry on any error. MCP clients retry on 429 and 5xx. The model itself may simply call the tool again.
2. **The client rewrites its own requests.** Between attempts the model rephrases free-text fields, changes number formatting, reorders keys. Identity cannot be "the same bytes".
3. **Fan-out.** Given "bill everyone for last month", a model issues parallel calls, sometimes two for the same customer.

## 2. Failure model

Ekam is designed against these failures, each of which is exercised by the test suite or the benchmark:

| Failure | Effect happened? | What a naive client sees |
|---|---|---|
| Success | yes | success |
| Definite rejection (400/401/404/422) | no | error |
| Outage before write (503, 429) | no | error |
| Lost ACK (connection reset after write) | yes | error |
| 5xx after commit (gateway timeout over a slow backend) | yes | error |
| Late response (completes after the client deadline) | yes, later | timeout |
| Client crash mid-call | unknown | nothing |
| Torn journal write during crash | n/a | n/a |

The key observation: four of the eight rows produce an error while the effect happened. A client that treats "error" as "did not happen" will duplicate. A client that treats "error" as "did happen" will lose work. Neither is safe. The only correct model has a third state.

## 3. State machine

```
             fsync before send
   (new) ----------------------> pending
                                   |
        success                    |  definite error            ambiguous error / timeout / crash
   +-------------------------------+-----------------------------+
   v                               v                             v
committed                        failed                       unknown
   ^   (replay within TTL)         | (retry allowed)             |
   |                               v                             |
   +---- late response lands ---------------------------------- -+
   +---- reconcile: found ------------------------------------- -+
                                 pending <-- reconcile: absent --+
                                 blocked <-- no reconciler ------+
```

`blocked` is not stored. It is the answer given to a caller while the record stays `unknown`, so an operator can later `ekam resolve` it.

## 4. Intent identity

```
key = sha256( canonical({ v, tool, scope, normalize(pick(args, policy.key)) }) )
```

- **pick**: only the fields the policy names. A payment is `order_id + amount + currency`; the free-text `description` is not part of the intent.
- **normalize**: trim, collapse whitespace, lowercase, numeric strings to numbers. Chosen to absorb the cosmetic drift LLMs introduce, and nothing more. It is on by default and can be disabled per tool when case matters.
- **canonical**: sorted keys, no whitespace. Key order from the model does not matter.
- **scope**: `run` (default) isolates identical intents in different runs; `global` is for business invariants such as "an order is refunded once, ever".
- **v**: a version byte so the derivation can change without colliding with old journals.

Deriving identity from declared fields rather than from the model's output is the central design choice. The alternative, hashing all arguments, failed in the benchmark: the args-hash strategy still double-charged 17% of customers because retries were reworded.

## 5. Durability

`FileJournal` is an append-only JSON-lines log.

- `put()` writes one line and calls `fsync` before returning. The engine calls `put(pending)` before invoking the tool, so the intent is durable before the effect can exist.
- On open, the log is replayed; the last line per key wins. A torn final line (crash mid-write) fails to parse and is skipped; everything before it is intact because writes are append-only.
- Any record still `pending` after replay belonged to a process that died with a call in flight. It is rewritten as `unknown`. This is how Ekam turns "crashed, nobody knows" into an explicit state.
- Compaction rewrites the live set to a temp file, fsyncs, and renames over the log, which is atomic on POSIX filesystems.

Cost: one fsync per state transition, two per successful call. On NVMe that is well under a millisecond, which is noise next to an LLM round trip.

The file journal assumes a single writer. For workers that share one journal, `SqliteJournal` (section 6a) adds an atomic `claim`. The engine depends only on the `Journal` interface, so Postgres (`INSERT ... ON CONFLICT` with a lease column) or Redis (`SET NX PX`) is additive.

## 6. Concurrency

Within a process, `inflight: Map<key, Promise<Outcome>>` gives single-flight: the first caller executes, others await the same promise. Duplicates are counted as replays.

After a timeout the original request may still complete. Ekam keeps a `straggler` promise per key. A later attempt for that key first waits up to `graceMs` for the straggler. If it lands, the intent is committed (`late-commit`) and the retry is answered with a replay. This closes the most common real-world duplicate: the retry that races its own original.

### 6a. Across processes

`SqliteJournal` runs SQLite in WAL mode with `synchronous = FULL`. Its `claim(record)` runs in a `BEGIN IMMEDIATE` transaction: it reads the key, and if another owner holds a `pending` record whose lease has not expired, it returns that holder; otherwise it writes the new `pending` record. Writers are serialised, so exactly one worker wins.

The engine treats a lost claim like a local in-flight duplicate. It polls the journal, bounded by the holder's lease, until the record leaves `pending`, then runs the decision again: replay if committed, reconcile or block if unknown, execute if failed. Each engine has its own owner id (`host:pid:random`), so two workers in one process are still two owners.

A lease is `timeoutMs + graceMs`. A `pending` record past its lease is read as `unknown`, because its owner may have sent the effect before dying. Expiry never makes an intent free to run again, so a stalled worker can cause an escalation but never a duplicate.

## 7. Reconciliation

When an intent is `unknown`, the only way to make progress safely is to observe the world. A reconcile spec names a read-only tool on the same server, an argument template and a regex:

```json
{ "tool": "find_charge", "args": { "marker": "{{key}}" }, "found": "^FOUND" }
```

Combined with `inject`, which writes the intent key into the outgoing call (for example as an idempotency key or a metadata field), this gives a precise lookup even when the downstream API does not natively support idempotency. When the API does honour idempotency keys (Stripe, Razorpay), `onUnknown: "retry"` is safe and cheaper, because the server deduplicates.

Reconcile failures (the lookup itself errors) leave the intent `unknown` and block. Ekam never upgrades uncertainty into action.

## 8. Error classification

An error is **definite** only if it matches `definiteErrors` (default: common 4xx wording such as `invalid`, `not found`, `unauthorized`, 400/401/403/404/409/422) or is a JSON-RPC protocol error from the MCP server. Everything else, including 429 and every 5xx, is **ambiguous**. Timeouts are always ambiguous.

This is deliberately conservative. Misclassifying an ambiguous error as definite causes duplicates; misclassifying a definite error as ambiguous costs one reconcile lookup.

## 9. The proxy

The MCP stdio transport is newline-delimited JSON-RPC 2.0, so the proxy is a pair of line readers:

- client to server: `tools/call` is intercepted and run through the engine; `tools/list` request ids are remembered; everything else is forwarded untouched, including notifications and requests Ekam does not understand.
- server to client: responses to Ekam's own requests (ids prefixed `ekam:`) are consumed; `tools/list` responses gain `idempotentHint: true` and a short description note on protected tools; everything else is forwarded untouched, including server-initiated requests such as sampling.

Ekam issues its own request ids for upstream calls so it can retry, reconcile and observe late responses independently of the client's ids. If the upstream server exits, every in-flight call becomes ambiguous, not failed.

### 9a. Remote servers

Upstreams sit behind an `Upstream` interface: `StdioUpstream` spawns a local server; `HttpUpstream` speaks MCP Streamable HTTP. Each message is a POST to one endpoint. The reply is JSON, an SSE stream of messages, or 202 for a notification. `initialize` is sent first and alone, so the server's `mcp-session-id` is known before anything else; after that, requests run concurrently. The negotiated protocol version is echoed as `mcp-protocol-version`. On close the session is ended with a DELETE.

The transport decides how failures are classified. A request that fails in transit (refused, reset, timed out) is reported to the proxy as lost, not as a JSON-RPC error. For Ekam's own calls that means *ambiguous*: the POST may have reached the server before the connection dropped. A JSON-RPC error that the server actually returns is still definite.

## 10. Talking to the model

A tool result is a prompt. The blocked result is written for the model:

```
OUTCOME_UNKNOWN: charge_card (intent 65b8354df918) did not report a clear result (502 Bad Gateway).
It may already have taken effect, so Ekam will not repeat it blindly. Do not call charge_card again
for this intent. Tell the user the action needs verification, or resolve it with:
ekam resolve 65b8354df918 --committed | --retry
```

It names the state, says what not to do, says what to do instead, and gives a human the exact command. Replays and reconciles append a sentence telling the model nothing was repeated, which stops it from "trying once more to be sure".

## 11. Design decisions

| Decision | Alternatives considered | Why |
|---|---|---|
| Proxy first, library second | SDK middleware per framework | One integration point covers every MCP client and server, including ones you do not own |
| Identity from declared fields | Hash all args; ask the model for a key | Hashing failed the benchmark; model-generated keys drift between attempts |
| Third state `unknown` | Retry with backoff; assume success | Both are wrong for four of eight failure rows |
| fsync per transition | Batch writes; in-memory only | Crash safety is the point; cost is negligible next to model latency |
| Zero runtime dependencies | MCP SDK | Smaller trust surface for a component in the money path; protocol surface needed is tiny |
| Block by default | Retry by default | An unnecessary escalation is cheap; a duplicate refund is not |
| Leases expire to `unknown` | Expire to free | A dead worker may have sent the effect; freeing the intent would duplicate it |
| SQLite from `node:sqlite` for fleets | A Redis or Postgres dependency | Zero dependencies and one file covers every worker on a host; networked journals plug into the same interface |
