import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/** A minimal MCP stdio client: enough to list a server's tools for an audit. */
export class StdioClient {
  private seq = 0;
  private readonly waiting = new Map<number, { resolve: (m: any) => void; reject: (e: Error) => void }>();
  private readonly proc: ChildProcessWithoutNullStreams;
  private stderr = "";

  constructor(command: string, args: string[]) {
    this.proc = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });
    createInterface({ input: this.proc.stdout }).on("line", (line) => {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      msg.error ? w.reject(new Error(`${msg.error.code}: ${msg.error.message}`)) : w.resolve(msg.result);
    });
    this.proc.stderr.on("data", (d) => (this.stderr = (this.stderr + d).slice(-2000)));
    this.proc.on("exit", (code) => {
      for (const [, w] of this.waiting) w.reject(new Error(`server exited (${code}). ${this.stderr.trim()}`));
      this.waiting.clear();
    });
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
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async initialize() {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ekam-audit", version: "0.2.0" } });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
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

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      this.proc.on("exit", () => resolve());
      this.proc.stdin.end();
      setTimeout(() => this.proc.kill(), 2000).unref();
    });
  }
}
