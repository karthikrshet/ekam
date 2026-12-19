import { test } from "node:test";
import assert from "node:assert/strict";
import { Ekam } from "../src/engine.js";
import { MemoryJournal } from "../src/journal.js";
import { canonicalize } from "../src/canonical.js";
import { deriveIdentity, PolicySet } from "../src/policy.js";
import { once } from "../src/index.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function counter(impl?: (n: number, args: any) => Promise<unknown>) {
  const calls: any[] = [];
  const fn = async (args: any) => {
    calls.push(args);
    return impl ? impl(calls.length, args) : { ok: calls.length };
  };
  return { fn, calls };
}

test("canonical JSON ignores key order", () => {
  assert.equal(canonicalize({ b: 1, a: { d: 2, c: 3 } }), canonicalize({ a: { c: 3, d: 2 }, b: 1 }));
});

test("identity survives the model rewording non-key fields", () => {
  const p = new PolicySet([{ match: "send_email", key: ["to", "subject"] }]).resolve("send_email");
  const a = deriveIdentity({ tool: "send_email", args: { to: "A@x.com", subject: "Invoice 7", body: "Hi!" } }, p);
  const b = deriveIdentity({ tool: "send_email", args: { to: " a@x.com", subject: "invoice  7", body: "Hello there" } }, p);
  assert.equal(a.key, b.key);
});

test("identity separates different intents and different scopes", () => {
  const p = new PolicySet([{ match: "*", key: ["order"] }]).resolve("refund");
  const k = (order: string, scope?: string) => deriveIdentity({ tool: "refund", args: { order }, scope }, p).key;
  assert.notEqual(k("1"), k("2"));
  assert.notEqual(k("1", "run-a"), k("1", "run-b"));
  const g = new PolicySet([{ match: "*", key: ["order"], scope: "global" }]).resolve("refund");
  assert.equal(
    deriveIdentity({ tool: "refund", args: { order: "1" }, scope: "run-a" }, g).key,
    deriveIdentity({ tool: "refund", args: { order: "1" }, scope: "run-b" }, g).key
  );
});

test("a committed intent is replayed, never re-executed", async () => {
  const ekam = new Ekam();
  const { fn, calls } = counter();
  const a = await ekam.call({ tool: "charge", args: { order: 1 } }, fn);
  const b = await ekam.call({ tool: "charge", args: { order: 1 } }, fn);
  assert.equal(a.status, "executed");
  assert.equal(b.status, "replayed");
  assert.deepEqual(b.result, a.result);
  assert.equal(calls.length, 1);
});

test("parallel duplicates share one execution (single-flight)", async () => {
  const ekam = new Ekam();
  const { fn, calls } = counter(async () => {
    await sleep(20);
    return "done";
  });
  const outs = await Promise.all(Array.from({ length: 8 }, () => ekam.call({ tool: "charge", args: { order: 1 } }, fn)));
  assert.equal(calls.length, 1);
  assert.equal(outs.filter((o) => o.deduplicated).length, 7);
});

test("lost ACK: outcome becomes unknown and the blind retry is blocked", async () => {
  const ekam = new Ekam();
  const { fn, calls } = counter(async () => {
    throw new Error("ECONNRESET");
  });
  const first = await ekam.call({ tool: "charge", args: { order: 1 } }, fn);
  const retry = await ekam.call({ tool: "charge", args: { order: 1 } }, fn);
  assert.equal(first.status, "blocked");
  assert.equal(retry.status, "blocked");
  assert.match(retry.error!, /OUTCOME_UNKNOWN/);
  assert.equal(calls.length, 1);
});

test("unknown + reconciler that finds the effect: committed without a second call", async () => {
  const ekam = new Ekam();
  const world: string[] = [];
  const { fn, calls } = counter(async (_n, args) => {
    world.push(args.idempotency_key);
    throw new Error("502 Bad Gateway");
  });
  const policies = [{ match: "charge", inject: { field: "idempotency_key" } }];
  const e = new Ekam({ policies });
  const reconcile = async (key: string) => ({ found: world.includes(key.slice(0, 24)), result: "exists" });
  await e.call({ tool: "charge", args: { order: 1 } }, fn, { reconcile });
  const retry = await e.call({ tool: "charge", args: { order: 1 } }, fn, { reconcile });
  assert.equal(retry.status, "reconciled");
  assert.equal(calls.length, 1);
  void ekam;
});

test("unknown + reconciler that proves absence: safe to execute again", async () => {
  const ekam = new Ekam();
  const { fn, calls } = counter(async (n) => {
    if (n === 1) throw new Error("503 Service Unavailable");
    return "charged";
  });
  const reconcile = async () => ({ found: false });
  await ekam.call({ tool: "charge", args: { order: 1 } }, fn, { reconcile });
  const retry = await ekam.call({ tool: "charge", args: { order: 1 } }, fn, { reconcile });
  assert.equal(retry.status, "executed");
  assert.equal(calls.length, 2);
});

test("a definite failure (4xx) is recorded as failed and may be retried", async () => {
  const ekam = new Ekam();
  const { fn, calls } = counter(async (n) => {
    if (n === 1) throw new Error("400 invalid card number");
    return "charged";
  });
  const first = await ekam.call({ tool: "charge", args: { order: 1 } }, fn);
  const retry = await ekam.call({ tool: "charge", args: { order: 1 } }, fn);
  assert.equal(first.status, "failed");
  assert.equal(retry.status, "executed");
  assert.equal(calls.length, 2);
});

test("a response that lands after the deadline is late-committed and replayed", async () => {
  const ekam = new Ekam({ policies: [{ match: "charge", timeoutMs: 15 }] });
  const { fn, calls } = counter(async () => {
    await sleep(40);
    return "charged late";
  });
  const first = await ekam.call({ tool: "charge", args: { order: 1 } }, fn);
  assert.equal(first.status, "blocked");
  const retry = await ekam.call({ tool: "charge", args: { order: 1 } }, fn);
  assert.equal(retry.status, "replayed");
  assert.equal(retry.result, "charged late");
  assert.equal(calls.length, 1);
  assert.equal(ekam.stats.lateCommits, 1);
});

test("read tools pass straight through", async () => {
  const ekam = new Ekam({ policies: [{ match: "get_*", effect: "read" }] });
  const { fn, calls } = counter();
  await ekam.call({ tool: "get_balance", args: {} }, fn);
  await ekam.call({ tool: "get_balance", args: {} }, fn);
  assert.equal(calls.length, 2);
});

test("intent key is injected downstream", async () => {
  const ekam = new Ekam({ policies: [{ match: "*", inject: { field: "idempotency_key" } }] });
  const { fn, calls } = counter();
  await ekam.call({ tool: "charge", args: { order: 1 } }, fn);
  assert.equal(typeof calls[0].idempotency_key, "string");
  assert.equal(calls[0].idempotency_key.length, 24);
});

test("expired committed intents can run again", async () => {
  const journal = new MemoryJournal();
  const ekam = new Ekam({ journal, policies: [{ match: "*", ttlSeconds: 0.01 }] });
  const { fn, calls } = counter();
  await ekam.call({ tool: "ping_user", args: { id: 1 } }, fn);
  await sleep(20);
  await ekam.call({ tool: "ping_user", args: { id: 1 } }, fn);
  assert.equal(calls.length, 2);
});

test("once() wraps a plain function", async () => {
  const ekam = new Ekam({ policies: [{ match: "refund", key: ["orderId"] }] });
  let refunds = 0;
  const refund = once(ekam, "refund", async (_: { orderId: string; reason: string }) => ++refunds);
  await refund({ orderId: "o1", reason: "damaged" });
  await refund({ orderId: "o1", reason: "item arrived damaged" });
  assert.equal(refunds, 1);
});
