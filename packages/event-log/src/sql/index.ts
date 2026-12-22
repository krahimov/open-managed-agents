// SqlClient-backed adapter for EventLogRepo + StreamRepo. Works with any
// SqlClient (D1 / better-sqlite3 / postgres.js) — schema is plain SQLite-
// flavoured DDL with portable types, with two narrow PG branches noted
// below (json_insert vs jsonb concat, PRAGMA vs information_schema).
//
// This is the self-host cousin of cf-do/index.ts, which scopes everything to a
// per-DO SQLite namespace. Here we share one SqlClient across all sessions
// in a process, so every table carries an explicit `session_id` column and
// every read/write is filtered by it. The repo instance is bound to one
// session_id at construction.

import type { SessionEvent } from "@open-managed-agents/shared";
import type { SqlClient } from "@open-managed-agents/sql-client";
import type { EventLogRepo, StreamRepo, StreamRow, WriteGuard } from "../ports";

export type SqlDialect = "sqlite" | "postgres";

/**
 * How many times {@link SqlEventLog.appendAsync} re-attempts the
 * seq-minting INSERT when it loses the MAX(seq)+1 race. Each retry
 * recomputes the subquery against committed rows, so a loser converges
 * once the winner commits — but each round crowns only ONE winner among
 * the concurrent colliders, so a writer can lose up to
 * <concurrent-writers> times in a burst. postgres.js pools 10
 * connections by default, bounding true concurrency at ~10; 20 attempts
 * leaves headroom for retry-queue unfairness on top of that.
 */
const MAX_APPEND_ATTEMPTS = 20;

/**
 * Unique-violation detection across the drivers SqlClient wraps. The
 * adapters propagate driver errors unwrapped, so the native shapes reach
 * us directly:
 *   - postgres.js: PostgresError with code "23505" and message
 *     `duplicate key value violates unique constraint "..."`
 *   - better-sqlite3: SqliteError with code "SQLITE_CONSTRAINT_PRIMARYKEY"
 *     (or ..._UNIQUE) and message "UNIQUE constraint failed: ..."
 *   - D1: plain Error whose message contains "UNIQUE constraint failed"
 */
function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "23505") return true;
  if (typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT")) return true;
  const msg = (err as { message?: unknown }).message;
  return (
    typeof msg === "string" &&
    (msg.includes("UNIQUE constraint failed") ||
      msg.includes("duplicate key value violates unique constraint"))
  );
}

/** Remove a deleted session's events and stream buffers. */
export async function deleteSessionEvents(sql: SqlClient, sessionId: string): Promise<void> {
  await sql.prepare(`DELETE FROM session_events WHERE session_id = ?`).bind(sessionId).run();
  await sql.prepare(`DELETE FROM session_streams WHERE session_id = ?`).bind(sessionId).run();
}

/**
 * Optional write guard for {@link SqlEventLog}. When set, every INSERT is
 * conditional on `EXISTS (<clause>)` evaluated in the same statement, and
 * a guarded insert that matches no row throws {@link AppendRejectedError}
 * instead of writing. Used by the Node work queue to fence event writes
 * behind the current lease epoch: a worker whose lease was reclaimed by
 * another replica can no longer add rows to the session's history.
 *
 * `clause` is a complete SELECT (e.g. `SELECT 1 FROM t WHERE id = ? AND
 * epoch = ?`); `params` binds its placeholders in order.
 */
export type AppendGuard = WriteGuard;

/**
 * Thrown by a guarded append whose guard no longer holds (the writer lost
 * its lease). `code` is stable so callers in packages that can't import
 * this class can still detect it structurally.
 */
export class AppendRejectedError extends Error {
  readonly code = "append_rejected";
  constructor(message = "event append rejected: write guard no longer holds") {
    super(message);
    this.name = "AppendRejectedError";
  }
}

export function isAppendRejectedError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "append_rejected"
  );
}

interface EventRow {
  seq: number;
  type?: string;
  data?: string;
  ts: number;
  processed_at: number | null;
  cancelled_at?: number | null;
  session_thread_id: string | null;
}

/**
 * Per-session event log backed by a shared SQL store.
 *
 * `seq` is per-session; we mint it on insert via a subquery instead of
 * relying on AUTOINCREMENT. SQLite doesn't expose per-partition
 * autoincrement, and the cross-session global counter that AUTOINCREMENT
 * would give us is not what we want (a session's seq should start at 1).
 *
 * The subquery is racy under concurrent writers: on Postgres (READ
 * COMMITTED, one pooled connection per writer) two inserts can read the
 * same MAX(seq) and collide on the (session_id, seq) PRIMARY KEY. That
 * happens in practice — SessionStateMachine, NodeHarnessRuntime's
 * broadcast chain, and the HTTP session router each append through their
 * own SqlEventLog instance/connection, so no single call-site chain can
 * serialise them all. appendAsync therefore treats a unique violation as
 * "lost the seq race" and retries; the re-run recomputes MAX(seq)+1.
 * better-sqlite3 never hits this (sync writes serialise in-process), and
 * cross-session writes never collide because they hit different
 * (session_id) partitions of the PRIMARY KEY.
 *
 * appendAsync returns the row exactly as stored (seq via RETURNING), so
 * callers publish THAT event instead of re-reading the log to find "the
 * last row" (quadratic, and racy with other writers).
 */
export class SqlEventLog implements EventLogRepo {
  /** Serial chain for the sync append() port method + its first error. */
  private syncChain: Promise<void> = Promise.resolve();
  private syncError: unknown = null;

  constructor(
    private sql: SqlClient,
    private sessionId: string,
    /** Stamps event.id and event.processed_at; mirrors cf-do/index.ts. */
    private stamp: (e: SessionEvent) => void,
    private guard: AppendGuard | null = null,
  ) {}

  get writeGuard(): AppendGuard | null {
    return this.guard;
  }

  /** Same log, with every write fenced behind `guard` (see AppendGuard). */
  withGuard(guard: AppendGuard | null): SqlEventLog {
    return new SqlEventLog(this.sql, this.sessionId, this.stamp, guard);
  }

  /**
   * append() is documented as sync in the EventLogRepo port to match the
   * CF DO adapter's free synchronous SQL. The SQL impl queues the write on
   * a per-instance serial chain; failures are retained and rethrown by
   * {@link flush}. Callers that need durability (or the stored seq) before
   * continuing should use {@link appendAsync}.
   */
  append(event: SessionEvent): void {
    this.stamp(event);
    this.syncChain = this.syncChain
      .then(() => this.appendAsync(event))
      .then(
        () => undefined,
        (err) => {
          this.syncError ??= err;
        },
      );
  }

  /** Await every append() issued so far; rethrow the first failure. */
  async flush(): Promise<void> {
    await this.syncChain;
    if (this.syncError) {
      const err = this.syncError;
      this.syncError = null;
      throw err;
    }
  }

  async appendAsync(event: SessionEvent): Promise<SessionEvent> {
    this.stamp(event);
    const ts = Date.now();
    // User-side inputs enter the log only when the runtime promotes them
    // out of its pending queue (see apps/main-node's work queue), so every
    // row is "ingested" at write time. Rows written before that change
    // may still carry processed_at NULL; readers treat them as processed.
    const processedAt = ts;
    const threadId =
      (event as unknown as { session_thread_id?: string }).session_thread_id ??
      "sthr_primary";
    const eventId = (event as { id?: string }).id ?? null;
    const guardSql = this.guard ? ` WHERE EXISTS (${this.guard.clause})` : "";
    const guardParams = this.guard ? this.guard.params : [];
    const data = JSON.stringify(event);
    for (let attempt = 1; ; attempt++) {
      try {
        // The aggregate lives in a derived table so the guard can filter
        // it to zero rows (a bare aggregate always yields exactly one row).
        const row = await this.sql
          .prepare(
            `INSERT INTO session_events (session_id, seq, type, data, ts, processed_at, session_thread_id, event_id)
             SELECT ?, m.next_seq, ?, ?, ?, ?, ?, ?
               FROM (SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
                       FROM session_events WHERE session_id = ?) m${guardSql}
             RETURNING seq, ts, processed_at, session_thread_id`,
          )
          .bind(
            this.sessionId,
            event.type,
            data,
            ts,
            processedAt,
            threadId,
            eventId,
            this.sessionId,
            ...guardParams,
          )
          .first<EventRow>();
        if (!row) {
          if (this.guard) throw new AppendRejectedError();
          throw new Error("session_events insert returned no row");
        }
        return rowToEvent({ ...row, data });
      } catch (err) {
        if (!isUniqueViolation(err) || attempt >= MAX_APPEND_ATTEMPTS) throw err;
        // Lost the MAX(seq)+1 race to a concurrent writer. Jittered
        // linear backoff de-interleaves a burst of losers; the common
        // case retries once, immediately after the winner's commit.
        await new Promise((r) => setTimeout(r, Math.random() * 5 * attempt));
      }
    }
  }

  /**
   * Indexed lookup by event id (event_id column, backfilled by
   * ensureSchema). Returns the stored event or null.
   */
  async findEventByIdAsync(eventId: string): Promise<SessionEvent | null> {
    const row = await this.sql
      .prepare(
        `SELECT seq, type, data, ts, processed_at, cancelled_at, session_thread_id
           FROM session_events
          WHERE session_id = ? AND event_id = ?
          ORDER BY seq ASC LIMIT 1`,
      )
      .bind(this.sessionId, eventId)
      .first<EventRow>();
    return row ? rowToEvent(row) : null;
  }

  async hasEventAsync(eventId: string): Promise<boolean> {
    return (await this.findEventByIdAsync(eventId)) !== null;
  }

  /**
   * Synchronous read in the port contract — implemented as a deopt: we
   * cache last results in `eventsCache` and refresh via {@link refresh}.
   * Code paths that need fresh reads call {@link getEventsAsync} directly.
   *
   * In practice today (Phase B-resume PoC) all callers are async-friendly,
   * so we route sync `getEvents` to the cache and let async readers refresh
   * explicitly. SessionDO's CF impl gets sync because DO storage is in-isolate.
   */
  private eventsCache: SessionEvent[] = [];

  getEvents(afterSeq?: number): SessionEvent[] {
    if (afterSeq === undefined) return this.eventsCache.slice();
    // Each event has its own .seq stamped during refresh; filter the cache.
    return this.eventsCache.filter((e) => (e as { seq?: number }).seq! > afterSeq);
  }

  async refresh(): Promise<void> {
    this.eventsCache = await this.getEventsAsync();
  }

  /** Fresh read from the database. Use this when you can await. */
  async getEventsAsync(afterSeq?: number): Promise<SessionEvent[]> {
    const sql =
      afterSeq !== undefined
        ? `SELECT seq, type, data, ts, processed_at, cancelled_at, session_thread_id FROM session_events
           WHERE session_id = ? AND seq > ? ORDER BY seq`
        : `SELECT seq, type, data, ts, processed_at, cancelled_at, session_thread_id FROM session_events
           WHERE session_id = ? ORDER BY seq`;
    const stmt =
      afterSeq !== undefined
        ? this.sql.prepare(sql).bind(this.sessionId, afterSeq)
        : this.sql.prepare(sql).bind(this.sessionId);
    const r = await stmt.all<EventRow>();
    return (r.results ?? []).map(rowToEvent);
  }

  getLastEventSeq(_type: string): number {
    // Synchronous interface deopt — return -1 if nothing cached. Async users
    // call getLastEventSeqAsync.
    let max = -1;
    for (const e of this.eventsCache) {
      const s = (e as { seq?: number }).seq;
      if (s !== undefined && s > max && e.type === _type) max = s;
    }
    return max;
  }

  /** Highest seq of any type, 0 when the session has no events. */
  async getLastSeqAsync(): Promise<number> {
    const r = await this.sql
      .prepare(`SELECT MAX(seq) AS seq FROM session_events WHERE session_id = ?`)
      .bind(this.sessionId)
      .first<{ seq: number | null }>();
    return Number(r?.seq ?? 0);
  }

  async getLastEventSeqAsync(type: string): Promise<number> {
    const r = await this.sql
      .prepare(
        `SELECT seq FROM session_events
         WHERE session_id = ? AND type = ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .bind(this.sessionId, type)
      .first<{ seq: number }>();
    return r?.seq ?? -1;
  }

  getFirstEventAfter(
    afterSeq: number,
    types: string[],
  ): { seq: number; data: string } | null {
    if (types.length === 0) return null;
    for (const e of this.eventsCache) {
      const s = (e as { seq?: number }).seq;
      if (s !== undefined && s > afterSeq && types.includes(e.type)) {
        return { seq: s, data: JSON.stringify(e) };
      }
    }
    return null;
  }
}

function rowToEvent(row: EventRow): SessionEvent {
  const ev = JSON.parse(row.data ?? "{}") as SessionEvent & Record<string, unknown>;
  ev.seq = Number(row.seq);
  ev.ts = Number(row.ts);
  // Stash row-level pending lifecycle onto the event object — same
  // contract as cf-do/index.ts so eventsToMessages can skip cancelled
  // events without a separate query path.
  if (row.processed_at != null) ev.processed_at_ms = Number(row.processed_at);
  if (row.cancelled_at != null) ev.cancelled_at_ms = Number(row.cancelled_at);
  if (row.session_thread_id != null) ev.session_thread_id = row.session_thread_id;
  return ev as SessionEvent;
}

/**
 * Per-session in-flight LLM stream state. Mirrors CfDoStreamRepo + the
 * recovery semantics in apps/agent/src/runtime/recovery.ts. Schema mirrors
 * the cf-do version with an added `session_id` column.
 */
export class SqlStreamRepo implements StreamRepo {
  constructor(
    private sql: SqlClient,
    private sessionId: string,
    /** Set to "postgres" when the underlying SqlClient is postgres.js;
     *  controls the json-array append SQL (no portable equivalent of
     *  json_insert across SQLite + PG). Defaults to "sqlite". */
    private dialect: SqlDialect = "sqlite",
  ) {}

  async start(messageId: string, startedAt: number): Promise<void> {
    // ON CONFLICT … DO NOTHING is the portable upsert no-op; both
    // SQLite and PG accept it (replaces the prior INSERT OR IGNORE).
    await this.sql
      .prepare(
        `INSERT INTO session_streams
           (session_id, message_id, status, chunks_json, started_at)
         VALUES (?, ?, 'streaming', '[]', ?)
         ON CONFLICT (session_id, message_id) DO NOTHING`,
      )
      .bind(this.sessionId, messageId, startedAt)
      .run();
  }

  async appendChunk(messageId: string, delta: string): Promise<void> {
    // Atomic JSON-array append. SQLite has json_insert with the '$[#]'
    // selector; PG has no equivalent on TEXT columns, so we round-trip
    // through jsonb. The harness already serialises broadcasts per
    // session via writeChain, so concurrent writers on the same row
    // aren't an issue in practice.
    const updateSql =
      this.dialect === "postgres"
        ? `UPDATE session_streams
             SET chunks_json = ((chunks_json::jsonb) || jsonb_build_array(?::text))::text
           WHERE session_id = ? AND message_id = ? AND status = 'streaming'`
        : `UPDATE session_streams
             SET chunks_json = json_insert(chunks_json, '$[#]', ?)
           WHERE session_id = ? AND message_id = ? AND status = 'streaming'`;
    await this.sql
      .prepare(updateSql)
      .bind(delta, this.sessionId, messageId)
      .run();
  }

  async finalize(
    messageId: string,
    status: "completed" | "aborted" | "interrupted",
    errorText?: string,
  ): Promise<void> {
    await this.sql
      .prepare(
        `UPDATE session_streams
           SET status = ?, completed_at = ?, error_text = ?
         WHERE session_id = ? AND message_id = ?`,
      )
      .bind(status, Date.now(), errorText ?? null, this.sessionId, messageId)
      .run();
  }

  async get(messageId: string): Promise<StreamRow | null> {
    const r = await this.sql
      .prepare(
        `SELECT message_id, status, chunks_json, started_at, completed_at, error_text
           FROM session_streams
           WHERE session_id = ? AND message_id = ?`,
      )
      .bind(this.sessionId, messageId)
      .first<DbStream>();
    return r ? toStreamRow(r) : null;
  }

  async listByStatus(status: StreamRow["status"]): Promise<StreamRow[]> {
    const r = await this.sql
      .prepare(
        `SELECT message_id, status, chunks_json, started_at, completed_at, error_text
           FROM session_streams
           WHERE session_id = ? AND status = ?
           ORDER BY started_at`,
      )
      .bind(this.sessionId, status)
      .all<DbStream>();
    return (r.results ?? []).map(toStreamRow);
  }
}

interface DbStream {
  message_id: string;
  status: string;
  chunks_json: string;
  started_at: number;
  completed_at: number | null;
  error_text: string | null;
}

function toStreamRow(r: DbStream): StreamRow {
  return {
    message_id: r.message_id,
    status: r.status as StreamRow["status"],
    chunks: JSON.parse(r.chunks_json) as string[],
    started_at: r.started_at,
    completed_at: r.completed_at ?? undefined,
    error_text: r.error_text ?? undefined,
  };
}

/**
 * Idempotent schema bootstrap. Call once at app startup (before any
 * SessionRegistry / repo construction).
 *
 * Schema notes:
 *  - PK (session_id, seq) on events: per-session monotone, queried by seq.
 *  - PK (session_id, message_id) on streams: matches CF DO's per-DO PK
 *    semantics with an explicit session scope column added.
 *  - JSON1 functions are assumed available; better-sqlite3 bundles SQLite
 *    with JSON1 enabled, D1 also has JSON1, and Postgres has native JSONB
 *    so a future PG flavour will swap to that.
 */
export async function ensureSchema(
  sql: SqlClient,
  dialect: SqlDialect = "sqlite",
): Promise<void> {
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS session_events (
      session_id TEXT NOT NULL,
      seq BIGINT NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      ts BIGINT NOT NULL,
      -- Mirror of cf-do/index.ts pending lifecycle. processed_at is NULL
      -- for queued user.* events, set to wall-clock ms when the harness
      -- ingests them. cancelled_at is set by user.interrupt's flush
      -- UPDATE. session_thread_id defaults to 'sthr_primary'; sub-agent
      -- threads use 'sthr_*' ids spawned by SessionStateMachine when
      -- it grows multi-thread support.
      processed_at BIGINT,
      cancelled_at BIGINT,
      session_thread_id TEXT,
      event_id TEXT,
      PRIMARY KEY (session_id, seq)
    );
  `);
  // Idempotent ALTER for pre-existing schemas. Neither SQLite nor PG has
  // ADD COLUMN IF NOT EXISTS in our supported versions; probe with the
  // dialect-appropriate catalog query (PRAGMA on sqlite,
  // information_schema on postgres) and add only what's missing.
  const cols = await readSessionEventColumns(sql, dialect);
  if (!cols.has("processed_at")) {
    await sql.exec(`ALTER TABLE session_events ADD COLUMN processed_at BIGINT`);
    await sql.exec(`UPDATE session_events SET processed_at = ts WHERE processed_at IS NULL`);
  }
  if (!cols.has("cancelled_at")) {
    await sql.exec(`ALTER TABLE session_events ADD COLUMN cancelled_at BIGINT`);
  }
  if (!cols.has("session_thread_id")) {
    await sql.exec(`ALTER TABLE session_events ADD COLUMN session_thread_id TEXT`);
    await sql.exec(`UPDATE session_events SET session_thread_id = 'sthr_primary' WHERE session_thread_id IS NULL`);
  }
  // event_id: indexed copy of data.id so id lookups (dedupe on pending
  // promotion, wakeup idempotency) don't scan + parse the whole log.
  // One-shot backfill from the JSON payload when the column is added.
  if (!cols.has("event_id")) {
    await sql.exec(`ALTER TABLE session_events ADD COLUMN event_id TEXT`);
    await sql.exec(
      dialect === "postgres"
        ? `UPDATE session_events SET event_id = (data::jsonb ->> 'id') WHERE event_id IS NULL`
        : `UPDATE session_events SET event_id = json_extract(data, '$.id') WHERE event_id IS NULL`,
    );
  }
  await sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_events_event_id
      ON session_events (session_id, event_id);
  `);
  await sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_events_type
      ON session_events (session_id, type, seq DESC);
  `);
  // Pending hot-path index. Both SQLite and PG support partial indexes
  // with WHERE clauses. Mirrors cf-do/index.ts idx_events_pending.
  await sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_events_pending
      ON session_events (session_id, session_thread_id, seq)
      WHERE processed_at IS NULL AND cancelled_at IS NULL
        AND (type = 'user.message' OR type = 'user.tool_confirmation' OR type = 'user.custom_tool_result');
  `);
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS session_streams (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      status TEXT NOT NULL,
      chunks_json TEXT NOT NULL DEFAULT '[]',
      started_at BIGINT NOT NULL,
      completed_at BIGINT,
      error_text TEXT,
      PRIMARY KEY (session_id, message_id)
    );
  `);
  await sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_streams_status
      ON session_streams (session_id, status);
  `);
}

async function readSessionEventColumns(
  sql: SqlClient,
  dialect: SqlDialect,
): Promise<Set<string>> {
  const cols = new Set<string>();
  if (dialect === "postgres") {
    const r = await sql
      .prepare(
        `SELECT column_name AS name FROM information_schema.columns
         WHERE table_name = 'session_events'`,
      )
      .all<{ name: string }>();
    for (const row of r.results ?? []) cols.add(row.name);
  } else {
    const r = await sql
      .prepare(`PRAGMA table_info(session_events)`)
      .all<{ name: string }>();
    for (const row of r.results ?? []) cols.add(row.name);
  }
  return cols;
}
