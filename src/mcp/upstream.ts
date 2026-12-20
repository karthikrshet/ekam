import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

type Json = Record<string, any>;

/**
 * Where the proxy sends messages: a local server over stdio, or a remote
 * server over MCP's Streamable HTTP transport. Either way the proxy sees a
 * stream of JSON-RPC messages coming back.
 */
export interface Upstream {
  /** Begin. `onMessage` gets every message the server sends; `onError` a message that could not be delivered. */
  start(onMessage: (msg: Json) => void, onError: (msg: Json, err: Error) => void): void;
  send(msg: Json): void;
  /** Resolves with an exit code when the upstream is gone. */
  readonly closed: Promise<number>;
  close(): void;
  describe(): string;
}

export class StdioUpstream implements Upstream {
  private child?: ChildProcessWithoutNullStreams;
  private resolveClosed!: (code: number) => void;
  readonly closed = new Promise<number>((r) => (this.resolveClosed = r));

  constructor(private readonly command: string, private readonly args: string[]) {}

  start(onMessage: (msg: Json) => void, onError: (msg: Json, err: Error) => void) {
    const child = spawn(this.command, this.args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });
    this.child = child;
    child.stderr.pipe(process.stderr);
    createInterface({ input: child.stdout }).on("line", (line) => {
      const msg = parse(line);
      if (msg) onMessage(msg);
    });
    child.stdin.on("error", () => {});
    child.on("error", (err) => {
      onError({}, err);
      this.resolveClosed(1);
    });
    child.on("exit", (code) => this.resolveClosed(code ?? 0));
  }

  send(msg: Json) {
    this.child?.stdin.write(JSON.stringify(msg) + "\n");
  }

  close() {
    if (!this.child || this.child.exitCode !== null) return;
    this.child.stdin.end();
    const child = this.child;
    setTimeout(() => child.exitCode === null && child.kill(), 2000).unref();
  }

  describe() {
    return [this.command, ...this.args].join(" ");
  }
}

/**
 * MCP Streamable HTTP, client side: each message is a POST to one endpoint.
 * The server answers with JSON, with an SSE stream of messages, or with 202
 * for a notification. The session id the server assigns is echoed on every
 * later request.
 *
 * A request that fails in transit (refused, reset, timed out) is reported
 * through `onError`, never turned into a JSON-RPC error, so the engine can
 * treat it as ambiguous rather than as a definite failure.
 */
export class HttpUpstream implements Upstream {
  private session?: string;
  private protocol?: string;
  private onMessage!: (msg: Json) => void;
  private onError!: (msg: Json, err: Error) => void;
  private resolveClosed!: (code: number) => void;
  readonly closed = new Promise<number>((r) => (this.resolveClosed = r));
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly url: string, private readonly headers: Record<string, string> = {}) {}

  start(onMessage: (msg: Json) => void, onError: (msg: Json, err: Error) => void) {
    this.onMessage = onMessage;
    this.onError = onError;
  }

  send(msg: Json) {
    // initialize must finish before anything else, so the session id is known.
    const go = () => this.post(msg).catch((err) => this.onError(msg, err instanceof Error ? err : new Error(String(err))));
    if (msg.method === "initialize" || !this.session) {
      this.chain = this.chain.then(go);
    } else {
      this.chain.then(go);
    }
  }

  private async post(msg: Json) {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(this.session ? { "mcp-session-id": this.session } : {}),
        ...(this.protocol ? { "mcp-protocol-version": this.protocol } : {}),
        ...this.headers,
      },
      body: JSON.stringify(msg),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.session = sid;
    if (res.status === 202 || res.status === 204) return;
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok && !type.includes("json") && !type.includes("event-stream")) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
    }
    if (type.includes("text/event-stream")) {
      await this.readSse(res);
    } else {
      const body = await res.json();
      for (const m of Array.isArray(body) ? body : [body]) this.deliver(m);
    }
  }

  private deliver(m: Json) {
    if (m?.result?.protocolVersion && !this.protocol) this.protocol = m.result.protocolVersion;
    this.onMessage(m);
  }

  private async readSse(res: Response) {
    if (!res.body) return;
    const decoder = new TextDecoder();
    let buf = "";
    let data: string[] = [];
    const flush = () => {
      if (data.length) {
        const m = parse(data.join("\n"));
        if (m) this.deliver(m);
      }
      data = [];
    };
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (line === "") flush();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
    }
    flush();
  }

  close() {
    const done = () => this.resolveClosed(0);
    if (!this.session) return done();
    // Politely end the session; servers that do not support DELETE answer 405.
    this.chain
      .then(() => fetch(this.url, { method: "DELETE", headers: { "mcp-session-id": this.session!, ...this.headers } }))
      .catch(() => {})
      .finally(done);
  }

  describe() {
    return this.url;
  }
}

function parse(line: string): Json | undefined {
  if (!line.trim()) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
