/**
 * Chaos benchmark: what actually happens to money when an agent retries.
 *
 * A simulated payments API fails the way real ones do: lost ACKs, responses
 * that arrive after the client gave up, 5xx after the write committed,
 * rate limits, and outages that happened before the write. A simulated agent
 * behaves the way real agent loops do: it retries on any error, rewords its
 * arguments between attempts, and sometimes fans out the same call twice.
 *
 * Four strategies run against identical, seeded fault schedules:
 *   naive          - call the tool, retry on error
 *   args-hash      - cache successful results by a hash of the exact arguments
 *   ekam (block)   - Ekam with no reconciler: unknown outcomes are escalated
 *   ekam (verify)  - Ekam with a reconciler: unknown outcomes are checked
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { Ekam } from "../src/engine.js";
import { MemoryJournal } from "../src/journal.js";
import type { ToolPolicy } from "../src/policy.js";

const INTENTS = Number(process.env.INTENTS ?? 2000);
const SEED = Number(process.env.SEED ?? 42);
const TIMEOUT_MS = 30;
const MAX_ATTEMPTS = 4;
const FANOUT_RATE = 0.1;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Fault = "ok" | "lost_ack" | "late" | "5xx_after_commit" | "429" | "503_before" | "400";

/** Fault schedule is drawn per (order, attempt) so every strategy sees the same world. */
function faultFor(seed: number, order: number, attempt: number): Fault {
  const r = rng(seed * 1_000_003 + order * 97 + attempt)();
  if (r < 0.07) return "lost_ack";
  if (r < 0.12) return "late";
  if (r < 0.16) return "5xx_after_commit";
  if (r < 0.2) return "429";
  if (r < 0.23) return "503_before";
  if (r < 0.24) return "400";
  return "ok";
}

class PaymentsApi {
  readonly charges: { orderId: string; amount: number; marker?: string }[] = [];
  private attempts = new Map<string, number>();

  async charge(args: Record<string, unknown>): Promise<unknown> {
    const orderId = String(args.order_id);
    const order = Number(orderId.split("_")[1]);
    const n = (this.attempts.get(orderId) ?? 0) + 1;
    this.attempts.set(orderId, n);
    const fault = faultFor(SEED, order, n);
    const amount = Number(args.amount);
    const write = () => {
      const id = `ch_${this.charges.length + 1}`;
      this.charges.push({ orderId, amount, marker: args.idempotency_key as string | undefined });
      return { content: [{ type: "text", text: `charged ${amount} for ${orderId} as ${id}` }] };
    };
    await sleep(2);
    switch (fault) {
      case "ok":
        return write();
      case "lost_ack":
        write();
        await sleep(5);
        throw new Error("ECONNRESET: socket hang up");
      case "late":
        await sleep(TIMEOUT_MS * 2);
        return write();
      case "5xx_after_commit":
        write();
        throw new Error("502 Bad Gateway");
      case "429":
        throw new Error("429 Too Many Requests");
      case "503_before":
        throw new Error("503 Service Unavailable");
      case "400":
        throw new Error("400 invalid card number");
    }
  }

  async find(marker: string): Promise<{ found: boolean; result?: unknown }> {
    const hit = this.charges.find((c) => c.marker && c.marker === marker);
    return hit
      ? { found: true, result: { content: [{ type: "text", text: `charge for ${hit.orderId} exists` }] } }
      : { found: false };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
}

/** The model rewords non-identity fields between attempts, like real LLMs do. */
function argsFor(order: number, amount: number, attempt: number) {
  const descriptions = [`Payment for order ${order}`, `Charge for order #${order}`, `Order ${order} payment`, `Billing order ${order}`];
  return {
    order_id: `ord_${order}`,
    amount: attempt % 2 === 0 ? amount : `${amount}.00`,
    currency: attempt === 3 ? "inr" : "INR",
    description: descriptions[(attempt - 1) % descriptions.length],
  };
}

type Verdict = "done" | "escalated" | "gave_up";
type Strategy = (api: PaymentsApi, order: number, amount: number) => Promise<Verdict>;

const naive: Strategy = async (api, order, amount) => {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await withTimeout(api.charge(argsFor(order, amount, attempt)), TIMEOUT_MS);
      return "done";
    } catch (e) {
      if (String(e).includes("400")) return "gave_up";
      await sleep(3);
    }
  }
  return "gave_up";
};

function argsHashStrategy(): Strategy {
  const cache = new Map<string, unknown>();
  const inflight = new Map<string, Promise<unknown>>();
  return async (api, order, amount) => {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const args = argsFor(order, amount, attempt);
      const h = createHash("sha256").update(JSON.stringify(args)).digest("hex");
      if (cache.has(h)) return "done";
      try {
        let p = inflight.get(h);
        if (!p) {
          p = withTimeout(api.charge(args), TIMEOUT_MS);
          inflight.set(h, p);
        }
        const r = await p.finally(() => inflight.delete(h));
        cache.set(h, r);
        return "done";
      } catch (e) {
        if (String(e).includes("400")) return "gave_up";
        await sleep(3);
      }
    }
    return "gave_up";
  };
}

const POLICY: ToolPolicy = {
  match: "charge",
  key: ["order_id", "amount", "currency"],
  timeoutMs: TIMEOUT_MS,
  inject: { field: "idempotency_key" },
};

function ekamStrategy(verify: boolean): Strategy {
  const ekam = new Ekam({ journal: new MemoryJournal(), policies: [POLICY] });
  return async (api, order, amount) => {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const out = await ekam.call(
        { tool: "charge", args: argsFor(order, amount, attempt), scope: "run-1" },
        (a) => api.charge(a),
        verify ? { reconcile: async (key) => api.find(key.slice(0, 24)) } : {}
      );
      if (out.status === "executed" || out.status === "replayed" || out.status === "reconciled") return "done";
      if (out.status === "blocked" && !verify) return "escalated";
      if (out.status === "failed" && String(out.error).includes("400")) return "gave_up";
      await sleep(3);
    }
    return "gave_up";
  };
}

interface Row {
  strategy: string;
  intents: number;
  completed: number;
  escalated: number;
  duplicateCharges: number;
  ordersDoubleCharged: number;
  overchargedInr: number;
  missedCharges: number;
}

async function run(name: string, strategy: Strategy): Promise<Row> {
  const api = new PaymentsApi();
  const r = rng(SEED);
  const plan = Array.from({ length: INTENTS }, (_, i) => ({
    order: i + 1,
    amount: 100 + Math.floor(r() * 4900),
    fanout: r() < FANOUT_RATE,
  }));
  const verdicts = new Map<number, Verdict>();
  const BATCH = 100;
  for (let i = 0; i < plan.length; i += BATCH) {
    await Promise.all(
      plan.slice(i, i + BATCH).map(async ({ order, amount, fanout }) => {
        const calls = fanout ? [strategy(api, order, amount), strategy(api, order, amount)] : [strategy(api, order, amount)];
        const vs = await Promise.all(calls);
        verdicts.set(order, vs.includes("done") ? "done" : vs.includes("escalated") ? "escalated" : "gave_up");
      })
    );
  }
  await sleep(TIMEOUT_MS * 3); // let late writes land

  const byOrder = new Map<string, number>();
  for (const c of api.charges) byOrder.set(c.orderId, (byOrder.get(c.orderId) ?? 0) + 1);
  let duplicateCharges = 0;
  let ordersDoubleCharged = 0;
  let overcharged = 0;
  for (const p of plan) {
    const n = byOrder.get(`ord_${p.order}`) ?? 0;
    if (n > 1) {
      duplicateCharges += n - 1;
      ordersDoubleCharged++;
      overcharged += (n - 1) * p.amount;
    }
  }
  const missed = plan.filter((p) => verdicts.get(p.order) === "done" && !byOrder.has(`ord_${p.order}`)).length;
  return {
    strategy: name,
    intents: INTENTS,
    completed: [...verdicts.values()].filter((v) => v === "done").length,
    escalated: [...verdicts.values()].filter((v) => v === "escalated").length,
    duplicateCharges,
    ordersDoubleCharged,
    overchargedInr: overcharged,
    missedCharges: missed,
  };
}

async function main() {
  const rows = [
    await run("naive retry", naive),
    await run("args-hash cache", argsHashStrategy()),
    await run("ekam (block)", ekamStrategy(false)),
    await run("ekam (verify)", ekamStrategy(true)),
  ];
  const fmt = (n: number) => n.toLocaleString("en-IN");
  const cols = ["strategy", "completed", "escalated", "duplicate charges", "orders hit", "overcharged (INR)", "false 'done'"];
  const widths = [18, 11, 11, 19, 12, 19, 13];
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("") + "\n";
  process.stdout.write(`\nEkam chaos benchmark: ${fmt(INTENTS)} payment intents, seed ${SEED}, ${FANOUT_RATE * 100}% fan-out, up to ${MAX_ATTEMPTS} attempts\n\n`);
  process.stdout.write(line(cols));
  process.stdout.write(line(widths.map((w) => "-".repeat(w - 2))));
  for (const r of rows) {
    process.stdout.write(
      line([
        r.strategy,
        fmt(r.completed),
        fmt(r.escalated),
        fmt(r.duplicateCharges),
        fmt(r.ordersDoubleCharged),
        fmt(r.overchargedInr),
        fmt(r.missedCharges),
      ])
    );
  }
  mkdirSync("bench", { recursive: true });
  writeFileSync("bench/results.json", JSON.stringify({ intents: INTENTS, seed: SEED, rows }, null, 2) + "\n");
  process.stdout.write(`\nwritten to bench/results.json\n`);
}

main();
