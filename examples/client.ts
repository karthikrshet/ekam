import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** Minimal MCP stdio client, enough to drive a server or the Ekam proxy. */
export class StdioClient {
  private seq = 0;
  private readonly waiting = new Map<number, (msg: any) => void>();
  private readonly proc;

  constructor(command: string, args: string[], env: Record<string, string> = {}) {
    this.proc = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    createInterface({ input: this.proc.stdout }).on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      this.waiting.get(msg.id)?.(msg);
      this.waiting.delete(msg.id);
    });
    this.proc.stderr.on("data", (d) => {
      if (process.env.EKAM_DEMO_VERBOSE) process.stderr.write(d);
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async initialize() {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "demo", version: "0" } });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }

  async callTool(name: string, args: Record<string, unknown>) {
    const res = await this.request("tools/call", { name, arguments: args });
    return res.result;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.proc.on("exit", () => resolve());
      this.proc.stdin.end();
    });
  }
}

export const textOf = (r: any): string => (r?.content ?? []).map((c: any) => c.text).join(" ");
