import { createRequire } from "node:module";
import type { LogEntry } from "./log.js";

type DB = {
  exec(sql: string): void;
  prepare(sql: string): { run(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; get(...a: unknown[]): unknown };
  close(): void;
};

const USAGE_DIMS = [
  "role", "persona", "model", "family", "tier", "effort", "cli", "task_kind", "escalation_rung",
  "parent_tool_use_id", "subagent", "tool",
] as const;

/**
 * SQLite query index over the JSONL log (§7a). The JSONL file stays the
 * source of truth; this index can always be rebuilt from it.
 */
export class HistoryIndex {
  private db: DB;
  constructor(file: string) {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (f: string) => DB };
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, ts TEXT, type TEXT, project TEXT, run TEXT, task TEXT,
        attempt INTEGER, actor TEXT, machine TEXT, data TEXT, hash TEXT);
      CREATE INDEX IF NOT EXISTS ev_run ON events(run, task);
      CREATE INDEX IF NOT EXISTS ev_type ON events(type);
      CREATE TABLE IF NOT EXISTS usage (
        seq INTEGER PRIMARY KEY, kind TEXT, project TEXT, run TEXT, task TEXT, attempt INTEGER, machine TEXT,
        ${USAGE_DIMS.map((d) => `${d} TEXT`).join(", ")},
        message_id TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cache_write_tokens INTEGER, cache_read_tokens INTEGER,
        result_size INTEGER, turns INTEGER, duration_ms INTEGER, cost_equiv REAL);
      CREATE TABLE IF NOT EXISTS attempts (
        run TEXT, task TEXT, attempt INTEGER, outcome TEXT, PRIMARY KEY (run, task, attempt));
      CREATE VIEW IF NOT EXISTS usage_with_outcome AS
        SELECT u.*, COALESCE(a.outcome, 'pending') AS outcome
        FROM usage u LEFT JOIN attempts a ON a.run = u.run AND a.task IS u.task AND a.attempt IS u.attempt;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    `);
  }

  get lastSeq(): number {
    const r = this.db.prepare("SELECT MAX(seq) AS s FROM events").get() as { s: number | null };
    return r?.s ?? 0;
  }

  /** Catches the index up with the log (idempotent). */
  sync(entries: Iterable<LogEntry>): number {
    const from = this.lastSeq;
    let n = 0;
    for (const e of entries) {
      if (e.seq <= from) continue;
      this.add(e);
      n++;
    }
    return n;
  }

  add(e: LogEntry): void {
    this.db
      .prepare("INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(e.seq, e.ts, e.type, e.project ?? null, e.run ?? null, e.task ?? null, e.attempt ?? null, e.actor,
        e.machine ?? null, JSON.stringify(e.data), e.hash);
    const d = e.data as Record<string, unknown>;
    if (e.type === "usage.turn" || e.type === "usage.recorded") {
      const num = (k: string) => (typeof d[k] === "number" ? (d[k] as number) : null);
      const str = (k: string) => (d[k] === undefined || d[k] === null ? null : String(d[k]));
      this.db
        .prepare(`INSERT OR IGNORE INTO usage VALUES (${new Array(7 + USAGE_DIMS.length + 9).fill("?").join(",")})`)
        .run(e.seq, e.type === "usage.turn" ? "turn" : "run", e.project ?? null, e.run ?? null, e.task ?? null,
          e.attempt ?? null, e.machine ?? null, ...USAGE_DIMS.map(str), str("message_id"),
          num("input_tokens"), num("output_tokens"), num("cache_write_tokens"), num("cache_read_tokens"),
          num("result_size"), num("turns"), num("duration_ms"), num("cost_equiv"));
    }
    if (e.type === "attempt.resolved") {
      this.db
        .prepare("INSERT OR REPLACE INTO attempts VALUES (?,?,?,?)")
        .run(e.run ?? null, e.task ?? null, e.attempt ?? null, String(d.outcome));
    }
  }

  query<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  /** Token totals grouped by a usage dimension (dashboard building block). */
  tokensBy(dim: (typeof USAGE_DIMS)[number] | "outcome" | "run" | "task", where = "1=1"): Array<Record<string, unknown>> {
    return this.query(
      `SELECT ${dim} AS key, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
              SUM(cache_read_tokens) AS cache_read, SUM(cache_write_tokens) AS cache_write
       FROM usage_with_outcome WHERE kind = 'run' AND ${where} GROUP BY ${dim} ORDER BY input DESC`,
    );
  }

  /** Tokens spent on attempts later rejected, rolled back or retried. */
  wastedTokens(run?: string): { wasted: number; total: number } {
    const r = this.query<{ wasted: number | null; total: number | null }>(
      `SELECT SUM(CASE WHEN outcome IN ('rejected','rolled_back','infra_retry')
                  THEN COALESCE(input_tokens,0)+COALESCE(output_tokens,0) ELSE 0 END) AS wasted,
              SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)) AS total
       FROM usage_with_outcome WHERE kind='run' ${run ? "AND run = ?" : ""}`,
      ...(run ? [run] : []),
    )[0];
    return { wasted: r?.wasted ?? 0, total: r?.total ?? 0 };
  }

  close(): void {
    this.db.close();
  }
}
