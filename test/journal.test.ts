import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileJournal } from "../src/journal.js";
import { Ekam } from "../src/engine.js";
import { deriveIdentity } from "../src/policy.js";
import type { IntentRecord } from "../src/types.js";

const rec = (key: string, state: IntentRecord["state"]): IntentRecord => ({
  key,
  tool: "charge",
  argsDigest: "d",
  identity: {},
  state,
  attempts: 1,
  createdAt: 1,
  updatedAt: 1,
});

test("records survive a reopen", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ekam-")), "j.jsonl");
  const j = new FileJournal(path);
  j.put(rec("a", "committed"));
  j.close();
  const j2 = new FileJournal(path);
  assert.equal(j2.get("a")?.state, "committed");
  j2.close();
});

test("crash mid-call: pending is recovered as unknown on restart", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ekam-")), "j.jsonl");
  const j = new FileJournal(path);
  j.put(rec("a", "pending"));
  j.close(); // the process "dies" here, before the effect reported back
  const j2 = new FileJournal(path);
  assert.equal(j2.get("a")?.state, "unknown");
  assert.equal(j2.recovered.length, 1);
  j2.close();
});

test("a torn final line from a crash mid-write is ignored", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ekam-")), "j.jsonl");
  const j = new FileJournal(path);
  j.put(rec("a", "committed"));
  j.close();
  appendFileSync(path, '{"key":"b","state":"pen');
  const j2 = new FileJournal(path);
  assert.equal(j2.get("a")?.state, "committed");
  assert.equal(j2.get("b"), undefined);
  j2.close();
});

test("the intent is on disk before the side effect runs", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "ekam-")), "j.jsonl");
  const j = new FileJournal(path);
  const ekam = new Ekam({ journal: j });
  let seenOnDisk = "";
  await ekam.call({ tool: "charge", args: { order: 1 } }, async () => {
    seenOnDisk = readFileSync(path, "utf8");
    return "ok";
  });
  assert.match(seenOnDisk, /"state":"pending"/);
  j.close();
});

test("after a crash, the retried intent is blocked instead of duplicated", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "ekam-")), "j.jsonl");
  const j = new FileJournal(path);
  // Simulate the process dying mid-call: the engine wrote "pending", then nothing.
  const first = new Ekam({ journal: j });
  const { key } = deriveIdentity({ tool: "charge", args: { order: 1 } }, first.policyFor("charge"));
  j.put({ ...rec(key, "pending") });
  j.close();

  const j2 = new FileJournal(path);
  const second = new Ekam({ journal: j2 });
  let calls = 0;
  const out = await second.call({ tool: "charge", args: { order: 1 } }, async () => ++calls);
  assert.equal(out.status, "blocked");
  assert.equal(calls, 0);
  j2.close();
});
