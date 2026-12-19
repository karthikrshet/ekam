/**
 * A tiny MCP server over stdio with one honest flaw: the first attempt of
 * every charge commits the payment and then answers "502 Bad Gateway",
 * exactly like a load balancer that times out after the backend wrote.
 *
 * No SDK, so the wire protocol is visible: newline-delimited JSON-RPC.
 */
import { createInterface } from "node:readline";

const charges: { id: string; order_id: string; amount: number; marker?: string }[] = [];
const attempts = new Map<string, number>();
const FLAKY = process.env.FLAKY !== "0";

const tools = [
  {
    name: "charge_card",
    description: "Charge a customer's card for an order.",
    inputSchema: {
      type: "object",
      properties: { order_id: { type: "string" }, amount: { type: "number" }, note: { type: "string" } },
      required: ["order_id", "amount"],
    },
    annotations: { destructiveHint: false, idempotentHint: false },
  },
  {
    name: "find_charge",
    description: "Look up a charge by the marker stored with it.",
    inputSchema: { type: "object", properties: { marker: { type: "string" } }, required: ["marker"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "count_charges",
    description: "How many charges exist for an order.",
    inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
    annotations: { readOnlyHint: true },
  },
];

const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });

function call(name: string, args: Record<string, any>) {
  if (name === "charge_card") {
    const n = (attempts.get(args.order_id) ?? 0) + 1;
    attempts.set(args.order_id, n);
    const id = `ch_${charges.length + 1}`;
    charges.push({ id, order_id: args.order_id, amount: Number(args.amount), marker: args.idempotency_key });
    if (FLAKY && n === 1) return text("502 Bad Gateway", true);
    return text(`Charged ${args.amount} for ${args.order_id} (${id})`);
  }
  if (name === "find_charge") {
    const hit = charges.find((c) => c.marker && args.marker && c.marker === args.marker);
    return text(hit ? `FOUND ${hit.id} ${hit.order_id} ${hit.amount}` : "NONE");
  }
  if (name === "count_charges") {
    return text(String(charges.filter((c) => c.order_id === args.order_id).length));
  }
  return text(`unknown tool ${name}`, true);
}

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // notifications
  switch (msg.method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "demo-payments", version: "0.1.0" } },
      });
    case "tools/list":
      return send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
    case "tools/call":
      return send({ jsonrpc: "2.0", id: msg.id, result: call(msg.params.name, msg.params.arguments ?? {}) });
    default:
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
});
