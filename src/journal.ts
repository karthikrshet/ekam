import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { IntentRecord } from "./types.js";

/**
 * Storage for intent records. The engine needs only these operations, so a
 * Postgres, Redis or DynamoDB backend is a small class away.
 */
export interface Journal {
  get(key: string): IntentRecord | undefined;
  /** Durably persist the record before returning. */
  put(record: IntentRecord): void;
  all(): IntentRecord[];
  close(): void;
  /**
   * Optional, for journals shared by several processes: atomically write
   * `record` (state "pending") unless another owner holds a live lease on
   * the key. Journals without it are single-writer.
   */
  claim?(record: IntentRecord): { ok: true } | { ok: false; holder: IntentRecord };
}

export class MemoryJournal implements Journal {
  private readonly map = new Map<string, IntentRecord>();
  get(key: string) {
    const r = this.map.get(key);
    return r ? { ...r } : undefined;
  }
  put(record: IntentRecord) {
    this.map.set(record.key, { ...record });
  }
  all() {
    return [...this.map.values()].map((r) => ({ ...r }));
  }
  close() {}
}

/**
 * Append-only write-ahead log on local disk.
 *
 * Every state change is one JSON line, fsync'd before put() returns. That is
 * the whole durability argument: the "pending" line is on disk before the
 * side effect is sent, so a crash at any instant leaves evidence that an
 * effect may have happened. On open, any record still "pending" belonged to
 * a process that died mid-call, and is recovered as "unknown".
 *
 * The log is compacted on open when it holds many superseded lines.
 * Single writer per file; use one journal per agent worker, or a shared
 * database backend for many workers.
 */
export class FileJournal implements Journal {
  private readonly map = new Map<string, IntentRecord>();
  private fd: number;
  private lines = 0;
  readonly recovered: IntentRecord[] = [];

  constructor(private readonly path: string, opts: { recoverPending?: boolean } = {}) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as IntentRecord;
          this.map.set(rec.key, rec);
          this.lines++;
        } catch {
          // A torn final line from a crash mid-write. Everything before it is intact.
        }
      }
    }
    if (this.lines > 1000 && this.lines > this.map.size * 2) this.compact();
    this.fd = openSync(path, "a");
    if (opts.recoverPending !== false) {
      for (const rec of this.map.values()) {
        if (rec.state === "pending") {
          const fixed: IntentRecord = {
            ...rec,
            state: "unknown",
            error: "process stopped while this call was in flight",
            updatedAt: Date.now(),
          };
          this.put(fixed);
          this.recovered.push(fixed);
        }
      }
    }
  }

  get(key: string) {
    const r = this.map.get(key);
    return r ? { ...r } : undefined;
  }

  put(record: IntentRecord) {
    writeSync(this.fd, JSON.stringify(record) + "\n");
    fsyncSync(this.fd);
    this.map.set(record.key, { ...record });
    this.lines++;
  }

  all() {
    return [...this.map.values()].map((r) => ({ ...r }));
  }

  close() {
    closeSync(this.fd);
  }

  private compact() {
    const tmp = this.path + ".compact";
    const fd = openSync(tmp, "w");
    for (const rec of this.map.values()) writeSync(fd, JSON.stringify(rec) + "\n");
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, this.path);
    this.lines = this.map.size;
  }
}
