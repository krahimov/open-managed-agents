/**
 * The `Idempotency-Key` record behind POST /v1/sessions/:id/events (the
 * route's logic is in packages/http-routes sessions/index.ts; this is the
 * Node store it is given).
 *
 * One row per (tenant, session, key), kept 24 hours from the first request:
 *  - `pending` while the first request is being processed (a repeat then
 *    gets 409 and appends nothing). A pending row older than
 *    STALE_PENDING_MS was left by a process that died mid-request: where the
 *    caller allows it (`takeover`), one repeat takes it over. It gets the
 *    first request's `claimId`, so its events carry the same ids and the
 *    durable input queue drops whatever the first request already queued;
 *  - `done` with the response the first request got (a repeat gets it back);
 *  - released (deleted) when the first request provably appended nothing, so
 *    the client may retry under the same key;
 *  - abandoned (still `pending`, open to takeover at once) when the append
 *    failed without saying whether it was stored: the retry re-appends under
 *    the same event ids.
 * Every claim and every takeover gets its own `lease`. Only the current
 * lease can settle the row, so a request that stalled past the takeover can
 * neither free nor overwrite its successor's claim.
 * The body's SHA-256 is kept so a different body under the same key is
 * refused (422) instead of being answered with another request's response.
 *
 * DDL is owned by ensureSchema (CREATE TABLE IF NOT EXISTS), like the other
 * session runtime tables (session_work_items, session_wakeups, usage_turns):
 * SQLite and Postgres alike, BIGINT on Postgres. The postgres driver returns
 * BIGINT as a string, so every number read back goes through Number().
 */

import { randomUUID } from "node:crypto";
import type { SqlClient } from "@open-managed-agents/sql-client";
import type {
  SessionEventIdempotencyBegin,
  SessionEventIdempotencyStore,
} from "@open-managed-agents/http-routes";

/** How long a key is remembered: 24 hours from the first request. */
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A claim still pending after this long belongs to a request that died. */
export const STALE_PENDING_MS = 2 * 60 * 1000;
/** Expired rows are swept at most this often (per process). */
const PRUNE_EVERY_MS = 60 * 60 * 1000;

export interface NodeSessionEventIdempotencyDeps {
  sql: SqlClient;
  dialect: "sqlite" | "postgres";
  /** Injectable clock for tests. */
  now?: () => number;
  windowMs?: number;
}

type Key = { tenantId: string; sessionId: string; key: string };
type Lease = Key & { lease: string };

export class NodeSessionEventIdempotency implements SessionEventIdempotencyStore {
  #lastPrune = 0;

  constructor(private readonly deps: NodeSessionEventIdempotencyDeps) {}

  #now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  #cutoff(): number {
    return this.#now() - (this.deps.windowMs ?? IDEMPOTENCY_WINDOW_MS);
  }

  async ensureSchema(): Promise<void> {
    const int = this.deps.dialect === "postgres" ? "BIGINT" : "INTEGER";
    await this.deps.sql.exec(`
      CREATE TABLE IF NOT EXISTS session_event_idempotency (
        tenant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        idem_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL,
        response_status INTEGER,
        response_body TEXT,
        response_content_type TEXT,
        lease TEXT NOT NULL,
        created_at ${int} NOT NULL,
        completed_at ${int},
        PRIMARY KEY (tenant_id, session_id, idem_key)
      );
      CREATE INDEX IF NOT EXISTS idx_session_event_idempotency_created
        ON session_event_idempotency(created_at);
    `);
    // Tables from before leases. A row without one can't be settled by the
    // request that made it (its process is gone); a pending one is taken over.
    if (this.deps.dialect === "postgres") {
      await this.deps.sql.exec(
        `ALTER TABLE session_event_idempotency ADD COLUMN IF NOT EXISTS lease TEXT NOT NULL DEFAULT ''`,
      );
      return;
    }
    const cols = await this.deps.sql.prepare(`PRAGMA table_info(session_event_idempotency)`).all<{ name: string }>();
    if (!(cols.results ?? []).some((c) => c.name === "lease")) {
      await this.deps.sql.exec(`ALTER TABLE session_event_idempotency ADD COLUMN lease TEXT NOT NULL DEFAULT ''`);
    }
  }

  async begin(input: Key & { fingerprint: string; takeover?: boolean }): Promise<SessionEventIdempotencyBegin> {
    const { sql } = this.deps;
    const now = this.#now();
    const cutoff = this.#cutoff();
    await this.#maybePrune(now, cutoff);
    // An expired record of this key is gone before the claim.
    await sql
      .prepare(
        `DELETE FROM session_event_idempotency
          WHERE tenant_id = ? AND session_id = ? AND idem_key = ? AND created_at <= ?`,
      )
      .bind(input.tenantId, input.sessionId, input.key, cutoff)
      .run();
    const lease = randomUUID();
    const claimed = await sql
      .prepare(
        `INSERT INTO session_event_idempotency
           (tenant_id, session_id, idem_key, fingerprint, state, lease, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT (tenant_id, session_id, idem_key) DO NOTHING`,
      )
      .bind(input.tenantId, input.sessionId, input.key, input.fingerprint, lease, now)
      .run();
    if ((claimed.meta.changes ?? 0) > 0) return { state: "new", claimId: String(now), lease };

    const row = await sql
      .prepare(
        `SELECT fingerprint, state, response_status, response_body, response_content_type, created_at
           FROM session_event_idempotency
          WHERE tenant_id = ? AND session_id = ? AND idem_key = ?`,
      )
      .bind(input.tenantId, input.sessionId, input.key)
      .first<{
        fingerprint: string;
        state: string;
        response_status: number | string | null;
        response_body: string | null;
        response_content_type: string | null;
        created_at: number | string;
      }>();
    // Released between our insert and select: treat as in progress (the
    // client retries; claiming here could race the releasing request).
    if (!row) return { state: "in_progress" };
    if (row.fingerprint !== input.fingerprint) return { state: "mismatch" };
    if (row.state !== "done") {
      if (!input.takeover) return { state: "in_progress" };
      // While pending, completed_at holds the time of the last takeover (0:
      // abandoned), so only one repeat wins and created_at (the claim id)
      // never changes.
      const taken = await sql
        .prepare(
          `UPDATE session_event_idempotency SET completed_at = ?, lease = ?
            WHERE tenant_id = ? AND session_id = ? AND idem_key = ? AND state = 'pending'
              AND COALESCE(completed_at, created_at) <= ?`,
        )
        .bind(now, lease, input.tenantId, input.sessionId, input.key, now - STALE_PENDING_MS)
        .run();
      return (taken.meta.changes ?? 0) > 0
        ? { state: "new", claimId: String(Number(row.created_at)), lease }
        : { state: "in_progress" };
    }
    return {
      state: "replay",
      status: Number(row.response_status ?? 202),
      body: row.response_body ?? "",
      contentType: row.response_content_type ?? null,
    };
  }

  async finish(input: Lease & { status: number; body: string; contentType: string | null }): Promise<void> {
    await this.deps.sql
      .prepare(
        `UPDATE session_event_idempotency
            SET state = 'done', response_status = ?, response_body = ?, response_content_type = ?, completed_at = ?
          WHERE tenant_id = ? AND session_id = ? AND idem_key = ? AND state = 'pending' AND lease = ?`,
      )
      .bind(input.status, input.body, input.contentType, this.#now(), input.tenantId, input.sessionId, input.key, input.lease)
      .run();
  }

  async abandon(input: Lease): Promise<void> {
    await this.deps.sql
      .prepare(
        `UPDATE session_event_idempotency SET completed_at = 0
          WHERE tenant_id = ? AND session_id = ? AND idem_key = ? AND state = 'pending' AND lease = ?`,
      )
      .bind(input.tenantId, input.sessionId, input.key, input.lease)
      .run();
  }

  async release(input: Lease): Promise<void> {
    await this.deps.sql
      .prepare(
        `DELETE FROM session_event_idempotency
          WHERE tenant_id = ? AND session_id = ? AND idem_key = ? AND state = 'pending' AND lease = ?`,
      )
      .bind(input.tenantId, input.sessionId, input.key, input.lease)
      .run();
  }

  async #maybePrune(now: number, cutoff: number): Promise<void> {
    if (now - this.#lastPrune < PRUNE_EVERY_MS) return;
    this.#lastPrune = now;
    await this.deps.sql
      .prepare(`DELETE FROM session_event_idempotency WHERE created_at <= ?`)
      .bind(cutoff)
      .run()
      .catch(() => undefined);
  }
}
