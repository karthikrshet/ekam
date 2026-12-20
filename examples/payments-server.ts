/**
 * The demo payments backend as an MCP server over stdio.
 * No SDK, so the wire protocol is visible: newline-delimited JSON-RPC.
 */
import { createInterface } from "node:readline";
import { createPayments } from "./payments-core.js";

const payments = createPayments();
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const reply = payments.handle(JSON.parse(line));
  if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
});
