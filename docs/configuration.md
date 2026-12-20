# Configuration

Ekam reads `ekam.config.json` from the working directory, or the file given with `--config`. Everything is optional: with no file, every tool that isn't marked `readOnlyHint` is protected in block mode and keyed on all of its arguments. The quickest way to a good file is `ekam init`, which audits the server and writes starter policies.

```json
{
  "journal": ".ekam/journal.jsonl",
  "defaultEffect": "write",
  "policies": [
    {
      "match": "charge_card",
      "key": ["order_id", "amount", "currency"],
      "inject": { "field": "idempotency_key" },
      "reconcile": { "tool": "find_charge", "args": { "marker": "{{key}}" }, "found": "^FOUND" }
    },
    { "match": "send_email", "key": ["to", "subject"], "ttlSeconds": 3600 },
    { "match": "refund_*", "key": ["order_id"], "scope": "global" },
    { "match": "get_*", "effect": "read" }
  ]
}
```

## Top level

| Field | Default | Meaning |
|---|---|---|
| `journal` | `.ekam/journal.jsonl` | Where intents are recorded. A path ending in `.db`, `.sqlite` or `.sqlite3` is the shared SQLite journal (Node 22.5+); anything else is the single-writer file log. `--journal` and `EKAM_JOURNAL` override it. |
| `defaultEffect` | `write` | What an unmatched tool is assumed to be. `write` is the safe choice. |
| `policies` | `[]` | Per-tool rules. The first one that matches wins. |

## A policy

| Field | Default | Meaning |
|---|---|---|
| `match` | required | A tool name or glob: `charge_card`, `stripe_*`, `*`. |
| `effect` | `write`, or `read` if the tool declares `readOnlyHint` | `read` tools pass straight through. |
| `key` | every argument | The argument paths that define the intent (`customer.id` and `items.0.sku` work). Two calls with equal key fields are the same action. |
| `normalize` | `true` | Ignore case, whitespace, and `"40"` versus `40`, in the key fields. |
| `scope` | `run` | `run`: identity is per run or session. `global`: across runs, for business rules like "refund an order at most once, ever". |
| `ttlSeconds` | `86400` | How long a committed result is replayed instead of re-run. |
| `timeoutMs` | `30000` | The deadline for each attempt. Past it, the outcome is unknown. |
| `graceMs` | `3 x timeoutMs` | How long a retry waits for a late original before deciding. Also part of a claim's lease. |
| `definiteErrors` | common 4xx wording | Regexes for errors that prove nothing happened (validation, 400, 401, 403, 404, 409, 422). Anything else is treated as ambiguous. |
| `onUnknown` | `reconcile` if a reconciler is set, else `block` | `retry` is safe only when the downstream API honours the injected key. |
| `inject` | none | Passes the intent key downstream. `{ "field": "idempotency_key" }` sets it; `"mode": "append"` adds it to a text field; `"template"` shapes it (`"ekam:{{key}}"`). |
| `reconcile` | none | A read-only tool that answers "did it happen?": `tool`, an `args` template (`{{key}}` is the injected key; `{{args.order_id}}` is the call's own argument) and a `found` regex tested on the result's text. |

## Choosing key fields

The key decides when two calls are the same action. Include who, what and how much: `order_id`, `amount`, `currency`, `to`, `subject`, `repo` and `title`. Leave out free text the model rewrites on every retry: `body`, `note`, `description`, `message` and `reason`. `ekam init` follows this rule.

## Reconcilers

A reconciler turns block mode (zero duplicates, some escalations) into verify mode (zero duplicates, nearly no escalations). The pattern is the same everywhere:

1. `inject` the key into the call, somewhere the server stores it: an idempotency key, a metadata field, or a marker appended to a description.
2. Point `reconcile` at a read tool that can find that stored key.

A server that can search by a natural key needs no injection. For example, a GitHub issue can be found by its title:

```json
{
  "match": "create_issue",
  "key": ["owner", "repo", "title"],
  "reconcile": {
    "tool": "search_issues",
    "args": { "query": "repo:{{args.owner}}/{{args.repo}} in:title \"{{args.title}}\"" },
    "found": "\"total_count\":\\s*[1-9]"
  }
}
```

Check the tool and argument names against your own server's `tools/list`: `ekam audit --json` prints them.

## Scoping runs

Pass a run or session id from your client as `_meta: { "ekam/scope": "<run-id>" }` on a `tools/call`, or set `EKAM_SCOPE` for the whole proxy. Different runs then keep separate identities, while retries inside one run still collapse.

## Environment

| Variable | Meaning |
|---|---|
| `EKAM_JOURNAL` | The journal path, if `--journal` isn't given. |
| `EKAM_SCOPE` | The default scope for intent identity. |
| `EKAM_LOG` | Appends every decision to this file as JSON lines. |
