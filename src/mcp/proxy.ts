import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Ekam, errMsg } from "../engine.js";
import { renderTemplate } from "../policy.js";
import { DefiniteFailureError, type Outcome } from "../types.js";
import { StdioUpstream, type Upstream } from "./upstream.js";

type Json = Record<string, any>;

interface Pending {
  resolve: (v: Json) => void;
  reject: (e: Error) => void;
}

export interface ProxyOptions {
  /** Scope for intent identity. Default: EKAM_SCOPE env var, else "default". */
  scope?: string;
  /** Mark protected tools in tools/list so clients know retries are safe. Default true. */
  annotate?: boolean;
  log?: (line: string) => void;
}

/**
 * A transparent MCP stdio proxy.
 *
 *   MCP client  <->  ekam proxy  <->  any MCP server
 *
 * Every message passes through untouched except tools/call, which runs
 * through the exactly-once engine, and tools/list, which gains an
 * idempotentHint on protected tools. No change to the client, the server,
 * or the model's prompt.
 */
export class McpProxy {
  private readonly upstream: Upstream;
  private readonly pending = new Map<string, Pending>();
  private readonly listRequests = new Set<string | number>();
  private readonly hints = new Map<string, { readOnlyHint?: boolean }>();
  private seq = 0;
  private readonly scope: string;
  private readonly log: (line: string) => void;
  private readonly opts: ProxyOptions;

  /** Pass an Upstream (stdio or HTTP), or a command and its arguments for a local stdio server. */
  constructor(engine: Ekam, upstream: Upstream, opts?: ProxyOptions);
  constructor(engine: Ekam, command: string, args: string[], opts?: ProxyOptions);
  constructor(
    private readonly engine: Ekam,
    upstreamOrCommand: Upstream | string,
    argsOrOpts?: string[] | ProxyOptions,
    maybeOpts?: ProxyOptions
  ) {
    let opts: ProxyOptions;
    if (typeof upstreamOrCommand === "string") {
      this.upstream = new StdioUpstream(upstreamOrCommand, (argsOrOpts as string[]) ?? []);
      opts = maybeOpts ?? {};
    } else {
      this.upstream = upstreamOrCommand;
      opts = (argsOrOpts as ProxyOptions) ?? {};
    }
    this.opts = opts;
    this.scope = opts.scope ?? process.env.EKAM_SCOPE ?? "default";
    this.log = opts.log ?? ((l) => process.stderr.write(`[ekam] ${l}\n`));
  }

  start(clientIn: Readable = process.stdin, clientOut: Writable = process.stdout): Promise<number> {
    const toClient = (msg: Json) => clientOut.write(JSON.stringify(msg) + "\n");
    const toServer = (msg: Json) => this.upstream.send(msg);

    this.upstream.start(
      (msg) => {
        if (typeof msg.id === "string" && msg.id.startsWith("ekam:") && ("result" in msg || "error" in msg)) {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            msg.error ? p.reject(new DefiniteFailureError(`MCP error ${msg.error.code}: ${msg.error.message}`)) : p.resolve(msg.result);
          }
          return;
        }
        if (msg.id !== undefined && this.listRequests.has(msg.id) && msg.result?.tools) {
          this.listRequests.delete(msg.id);
          msg.result.tools = msg.result.tools.map((t: Json) => this.annotate(t));
        }
        toClient(msg);
      },
      (msg, err) => {
        // Lost in transit: ambiguous for Ekam's own calls, an error for the client's.
        const p = typeof msg.id === "string" ? this.pending.get(msg.id) : undefined;
        if (p) {
          this.pending.delete(msg.id);
          p.reject(new Error(`upstream unreachable: ${err.message}`));
        } else if (msg.id !== undefined) {
          toClient({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `upstream unreachable: ${err.message}` } });
        } else {
          this.log(`upstream error: ${err.message}`);
        }
      }
    );

    createInterface({ input: clientIn }).on("line", (line) => {
      const msg = parse(line);
      if (!msg) return;
      if (msg.method === "tools/call" && msg.id !== undefined) {
        this.handleCall(msg, toServer).then(
          (result) => toClient({ jsonrpc: "2.0", id: msg.id, result }),
          (err) => toClient({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: errMsg(err) } })
        );
        return;
      }
      if (msg.method === "tools/list" && msg.id !== undefined) this.listRequests.add(msg.id);
      toServer(msg);
    });

    clientIn.on("end", () => this.upstream.close());

    return this.upstream.closed.then((code) => {
      // Anything still in flight is now ambiguous, not failed.
      for (const [id, p] of this.pending) {
        p.reject(new Error("upstream closed while the call was in flight"));
        this.pending.delete(id);
      }
      return code;
    });
  }

  private annotate(tool: Json): Json {
    this.hints.set(tool.name, { readOnlyHint: tool.annotations?.readOnlyHint });
    if (this.opts.annotate === false) return tool;
    const policy = this.engine.policyFor(tool.name, this.hints.get(tool.name));
    if (policy.effect === "read") return tool;
    return {
      ...tool,
      description: `${tool.description ?? ""} [Exactly-once: retries of the same intent are deduplicated by Ekam.]`.trim(),
      annotations: { ...(tool.annotations ?? {}), idempotentHint: true },
    };
  }

  private request(method: string, params: Json, toServer: (m: Json) => void): Promise<Json> {
    const id = `ekam:${++this.seq}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      toServer({ jsonrpc: "2.0", id, method, params });
    });
  }

  private async handleCall(msg: Json, toServer: (m: Json) => void): Promise<Json> {
    const name: string = msg.params?.name;
    const args: Json = msg.params?.arguments ?? {};
    const meta: Json | undefined = msg.params?._meta;
    const scope: string = meta?.["ekam/scope"] ?? this.scope;
    const policy = this.engine.policyFor(name, this.hints.get(name));

    const invoke = async (finalArgs: Json) => {
      const result = await this.request("tools/call", { name, arguments: finalArgs, ...(meta ? { _meta: meta } : {}) }, toServer);
      if (result?.isError) throw new Error(contentText(result) || "tool returned isError");
      return result;
    };

    const spec = policy.reconcile;
    const reconcile = spec
      ? async (key: string, callArgs: Json) => {
          const r = await this.request(
            "tools/call",
            { name: spec.tool, arguments: renderTemplate(spec.args, key, callArgs) },
            toServer
          );
          const text = contentText(r);
          return { found: !r?.isError && new RegExp(spec.found, "i").test(text), result: r };
        }
      : undefined;

    const outcome = await this.engine.call({ tool: name, args, scope }, invoke, {
      reconcile,
      hints: this.hints.get(name),
    });
    if (outcome.status !== "passthrough") this.log(`${name} ${outcome.status} ${outcome.key?.slice(0, 12) ?? ""}`);
    return toMcpResult(outcome, spec?.tool);
  }
}

function toMcpResult(outcome: Outcome, reconcileTool?: string): Json {
  const meta = outcome.key ? { "ekam/status": outcome.status, "ekam/intent": outcome.key.slice(0, 12) } : undefined;
  switch (outcome.status) {
    case "passthrough":
    case "executed":
      return withMeta(outcome.result as Json, meta);
    case "replayed": {
      const r = (outcome.result as Json) ?? { content: [] };
      return withMeta(
        {
          ...r,
          content: [
            ...(r.content ?? []),
            { type: "text", text: `[ekam] Already done in an earlier attempt. Returned the original result; nothing was repeated.` },
          ],
        },
        meta
      );
    }
    case "reconciled":
      return withMeta(
        {
          content: [
            {
              type: "text",
              text:
                `[ekam] An earlier attempt did not report back, but ${reconcileTool ?? "a lookup"} confirms it took effect. ` +
                `Not repeated.\n${contentText(outcome.result as Json)}`,
            },
          ],
        },
        meta
      );
    case "blocked":
    case "failed":
      return withMeta({ content: [{ type: "text", text: outcome.error ?? "failed" }], isError: true }, meta);
  }
}

function withMeta(result: Json, meta?: Json): Json {
  if (!meta) return result;
  return { ...result, _meta: { ...(result?._meta ?? {}), ...meta } };
}

function contentText(result: Json | undefined): string {
  if (!result?.content) return "";
  return result.content
    .filter((c: Json) => c.type === "text")
    .map((c: Json) => c.text)
    .join("\n");
}

function parse(line: string): Json | undefined {
  if (!line.trim()) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function runProxy(engine: Ekam, command: string, args: string[], opts?: ProxyOptions): Promise<number> {
  return new McpProxy(engine, command, args, opts).start();
}

/** Proxy to any upstream, such as an HttpUpstream for a remote server. */
export function runProxyTo(engine: Ekam, upstream: Upstream, opts?: ProxyOptions): Promise<number> {
  return new McpProxy(engine, upstream, opts).start();
}
