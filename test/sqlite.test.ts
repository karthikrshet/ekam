import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { Ekam } from "../src/engine.js";
import { SqliteJournal } from "../src/sqlite-journal.js";
import { deriveIdentity } from "../src/policy.js";

let hasSqlite = true;
try {
  process.removeAllListeners("warning");
  createRequire(import.meta.url)("node:sqlite");
} catch {
  hasSqlite = false;
}
const skip = hasSqlite ? false : "needs Node 22.5+ (node:sqlite)";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dbPath = () => join(mkdtempSync(join(tmpdir(), "ekam-sql-")), "ekam.db");

test("two workers sharing one journal execute an intent once", { skip }, async () => {
  const path = dbPath();
  const a = new Ekam({ journal: new SqliteJournal(path) });
  const b = new Ekam({ journal: new SqliteJournal(path) });
  let effects = 0;
  const charge = async () => {
    await sleep(40);
    return { charged: ++effects };
  };
  const [x, y] = await Promise.all([
    a.call({ tool: "charge", args: { order: 91 } }, charge),
    b.call({ tool: "charge", args: { order: 91 } }, charge),
  ]);
  assert.equal(effects, 1);
  assert.deepEqual(x.result, y.result);
  assert.equal(a.stats.waits + b.stats.waits, 1);
});

test("eight workers, forty intents, every intent executes exactly once", { skip }, async () => {
  const path = dbPath();
  const workers = Array.from({ length: 8 }, () => new Ekam({ journal: new SqliteJournal(path) }));
  const effects = new Map<number, number>();
  const charge = async (args: any) => {
    await sleep(5 + (args.order % 7));
    effects.set(args.order, (effects.get(args.order) ?? 0) + 1);
    return "ok";
  };
  await Promise.all(
    workers.flatMap((w) => Array.from({ length: 40 }, (_, i) => w.call({ tool: "charge", args: { order: i } }, charge)))
  );
  assert.equal(effects.size, 40);
  assert.ok([...effects.values()].every((n) => n === 1), "some intent ran twice");
});

test("a worker that dies mid-call leaves an unknown intent, not a free one", { skip }, async () => {
  const path = dbPath();
  const dead = new Ekam({ journal: new SqliteJournal(path), policies: [{ match: "*", timeoutMs: 20, graceMs: 20 }] });
  const { key } = deriveIdentity({ tool: "charge", args: { order: 1 } }, dead.policyFor("charge"));
  // The dead worker's claim, written just before it vanished.
  new SqliteJournal(path).put({
    key, tool: "charge", argsDigest: "d", identity: {}, state: "pending", attempts: 1,
    createdAt: Date.now(), updatedAt: Date.now(), owner: "gone:1:abc", leaseUntil: Date.now() + 30,
  });
  const alive = new Ekam({ journal: new SqliteJournal(path), policies: [{ match: "*", timeoutMs: 20, graceMs: 20 }] });
  let calls = 0;
  const out = await alive.call({ tool: "charge", args: { order: 1 } }, async () => ++calls);
  assert.equal(out.status, "blocked");
  assert.equal(calls, 0);
});

test("committed results replay across workers", { skip }, async () => {
  const path = dbPath();
  const a = new Ekam({ journal: new SqliteJournal(path) });
  await a.call({ tool: "email", args: { to: "x" } }, async () => "sent");
  const b = new Ekam({ journal: new SqliteJournal(path) });
  let sends = 0;
  const out = await b.call({ tool: "email", args: { to: "x" } }, async () => ++sends);
  assert.equal(out.status, "replayed");
  assert.equal(out.result, "sent");
  assert.equal(sends, 0);
});
