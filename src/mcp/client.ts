import { HttpUpstream, StdioUpstream, type Upstream } from "./upstream.js";

/**
 * A minimal MCP client over any upstream (a local stdio server or a remote
 * Streamable HTTP server): enough to initialize and list tools for an audit.
 */
export class McpClient {
  private seq = 0;
  private readonly waiting = new Map<number, { resolve: (m: any) => void; reject: (e: Error) => void }>();

  constructor(private readonly upstream: Upstream) {
    upstream.start(
      (msg) => {
        const w = this.waiting.get(msg.id);
        if (!w) return;
        this.waiting.delete(msg.id);
        msg.error ? w.reject(new Error(`${msg.error.code}: ${msg.error.message}`)) : w.resolve(msg.result);
      },
      (msg, err) => {
        const w = this.waiting.get(msg.id);
        if (w) {
          this.waiting.delete(msg.id);
          w.reject(err);
        }
      }
    );
    upstream.closed.then((code) => {
      for (const [, w] of this.waiting) w.reject(new Error(`server closed (exit ${code})`));
      this.waiting.clear();
    });
  }

  static stdio(command: string, args: string[]) {
    return new McpClient(new StdioUpstream(command, args));
  }

  static http(url: string, headers: Record<string, string> = {}) {
    return new McpClient(new HttpUpstream(url, headers));
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiting.set(id, {
        resolve: (m) => (clearTimeout(timer), resolve(m)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.upstream.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async initialize() {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ekam", version: "0.3.0" } });
    this.upstream.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  async listTools(): Promise<any[]> {
    const tools: any[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.request("tools/list", cursor ? { cursor } : {});
      tools.push(...(r?.tools ?? []));
      cursor = r?.nextCursor;
    } while (cursor);
    return tools;
  }

  async close(): Promise<void> {
    this.upstream.close();
    await Promise.race([this.upstream.closed, new Promise((r) => setTimeout(r, 2000).unref())]);
  }

  describe() {
    return this.upstream.describe();
  }
}
