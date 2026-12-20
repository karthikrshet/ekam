/**
 * The demo payments backend as a remote MCP server over Streamable HTTP.
 *
 *   node dist/examples/payments-http-server.js [port]     # JSON responses
 *   SSE=1 node dist/examples/payments-http-server.js      # answers as event streams
 *
 * One POST endpoint, /mcp. initialize assigns a session id; later requests
 * must carry it. Notifications get 202.
 */
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createPayments } from "./payments-core.js";

export function startPaymentsHttp(port = 0, opts: { sse?: boolean; token?: string } = {}) {
  const sessions = new Map<string, ReturnType<typeof createPayments>>();
  const server = createServer((req, res) => {
    if (req.url !== "/mcp") return void res.writeHead(404).end();
    if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) return void res.writeHead(401).end();
    const sid = req.headers["mcp-session-id"] as string | undefined;
    if (req.method === "DELETE") {
      if (sid) sessions.delete(sid);
      return void res.writeHead(204).end();
    }
    if (req.method !== "POST") return void res.writeHead(405).end();
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let msg: any;
      try {
        msg = JSON.parse(body);
      } catch {
        return void res.writeHead(400).end();
      }
      let session = sid ? sessions.get(sid) : undefined;
      const headers: Record<string, string> = {};
      if (msg.method === "initialize") {
        const id = randomUUID();
        session = createPayments();
        sessions.set(id, session);
        headers["mcp-session-id"] = id;
      } else if (!session) {
        return void res.writeHead(404, { "content-type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32001, message: "unknown session" } })
        );
      }
      const reply = session!.handle(msg);
      if (!reply) return void res.writeHead(202, headers).end();
      if (opts.sse) {
        res.writeHead(200, { ...headers, "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        return void res.end();
      }
      res.writeHead(200, { ...headers, "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  return new Promise<{ url: string; close: () => void }>((resolve) =>
    server.listen(port, "127.0.0.1", () => {
      const a = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${a.port}/mcp`, close: () => server.close() });
    })
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startPaymentsHttp(Number(process.argv[2] ?? 8787), { sse: process.env.SSE === "1", token: process.env.TOKEN }).then((s) =>
    process.stderr.write(`demo payments MCP server on ${s.url}\n`)
  );
}
