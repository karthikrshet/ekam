import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Journal } from "./journal.js";
import type { IntentRecord } from "./types.js";

const require = createRequire(import.meta.url);

/**
 * A journal many agent workers can share: SQLite in WAL mode, from Node's
 * built-in `node:sqlite` (Node 22.5+), so still zero dependencies.
 *
 * Every write is a committed transaction before it returns. `claim` takes an
 * IMMEDIATE transaction, so two processes racing on one intent cannot both
 * win: the loser sees the holder and waits for its outcome instead of
 * executing. A claim is a lease. If its owner dies, the lease expires and the
 * record reads as "unknown", never as free to run again.
 */
export class SqliteJournal implements Journal {
  private readonly db: any;
  private readonly q: Record<string, any>;

  constructor(path: string, opts: { busyTimeoutMs?: number } = {}) {
    let sqlite: any;
    try {
      sqlite = require("node:sqlite");
    } catch {
      throw new Error("SqliteJournal needs Node 22.5 or newer (node:sqlite). Use FileJournal on older Node.");
    }
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new sqlite.DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = ${Math.floor(opts.busyTimeoutMs ?? 5000)};
      CREATE TABLE IF NOT EXISTS ekam_intents (
        key TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        state TEXT NOT NULL,
        owner TEXT,
        lease_until INTEGER,
        updated_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ekam_intents_state ON ekam_intents(state, updated_at);
    `);
    this.q = {
      get: this.db.prepare("SELECT data FROM ekam_intents WHERE key = ?"),
      put: this.db.prepare(
        `INSERT INTO ekam_intents (key, tool, state, owner, lease_until, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET tool = excluded.tool, state = excluded.state, owner = excluded.owner,
         lease_until = excluded.lease_until, updated_at = excluded.updated_at, data = excluded.data`
      ),
      all: this.db.prepare("SELECT data FROM ekam_intents ORDER BY updated_at DESC"),
    };
  }

  /** A pending record whose lease ran out belonged to a worker that died mid-call. */
  private view(rec: IntentRecord): IntentRecord {
    if (rec.state === "pending" && rec.leaseUntil !== undefined && rec.leaseUntil < Date.now()) {
      return { ...rec, state: "unknown", error: rec.error ?? "the worker holding this call stopped (lease expired)" };
    }
    return rec;
  }

  get(key: string): IntentRecord | undefined {
    const row = this.q.get.get(key);
    return row ? this.view(JSON.parse(row.data)) : undefined;
  }

  put(record: IntentRecord): void {
    this.q.put.run(
      record.key,
      record.tool,
      record.state,
      record.owner ?? null,
      record.leaseUntil ?? null,
      record.updatedAt,
      JSON.stringify(record)
    );
  }

  claim(record: IntentRecord): { ok: true } | { ok: false; holder: IntentRecord } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.q.get.get(record.key);
      if (row) {
        const cur = JSON.parse(row.data) as IntentRecord;
        const live = cur.state === "pending" && cur.owner !== record.owner && (cur.leaseUntil ?? Infinity) >= Date.now();
        if (live) {
          this.db.exec("COMMIT");
          return { ok: false, holder: cur };
        }
      }
      this.put(record);
      this.db.exec("COMMIT");
      return { ok: true };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw err;
    }
  }

  all(): IntentRecord[] {
    return this.q.all.all().map((r: any) => this.view(JSON.parse(r.data)));
  }

  close(): void {
    this.db.close();
  }
}

/** Pick a journal by path: *.db, *.sqlite or *.sqlite3 is shared SQLite, anything else the file WAL. */
export function isSqlitePath(path: string): boolean {
  return /\.(db|sqlite3?)$/i.test(path);
}
