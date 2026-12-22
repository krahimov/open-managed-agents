// One row per scheduled occurrence of an ambient rule, so that servers
// sweeping the same rules (every rolling deploy runs two for a while) start
// it once.
//
// The primary key decides who gets it. The row also fixes the session id up
// front: a server that takes over after the first one died continues with the
// same session, and the wake message's id is derived from the occurrence, so
// repeating any step changes nothing.

import { generateSessionId } from "@open-managed-agents/shared";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { nanoid } from "nanoid";

/** How long a claim holds without finishing before its server counts as
 *  dead. Starting a run takes seconds. If a slow one is taken over anyway,
 *  both use the same session and message id. */
const CLAIM_TTL_MS = 2 * 60_000;
const KEEP_MS = 30 * 24 * 60 * 60_000;

export type OccurrenceClaim =
  | { state: "claimed"; sessionId: string; finish(): Promise<void> }
  /** Another server is on it. */
  | { state: "held" }
  /** It already ran. */
  | { state: "finished" };

export class AmbientOccurrenceClaims {
  constructor(
    private readonly sql: SqlClient,
    private readonly dialect: "sqlite" | "postgres",
  ) {}

  async ensureSchema(): Promise<void> {
    const big = this.dialect === "postgres" ? "BIGINT" : "INTEGER";
    await this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ambient_rule_claims (
        rule_id TEXT NOT NULL,
        scheduled_for ${big} NOT NULL,
        claimed_by TEXT NOT NULL,
        claimed_at ${big} NOT NULL,
        session_id TEXT NOT NULL,
        finished_at ${big},
        PRIMARY KEY (rule_id, scheduled_for)
      )`);
  }

  async claim(ruleId: string, scheduledFor: number, nowMs: number): Promise<OccurrenceClaim> {
    const token = nanoid();
    const row = await this.sql
      .prepare(
        `INSERT INTO ambient_rule_claims (rule_id, scheduled_for, claimed_by, claimed_at, session_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (rule_id, scheduled_for) DO UPDATE
            SET claimed_by = excluded.claimed_by, claimed_at = excluded.claimed_at
          WHERE ambient_rule_claims.finished_at IS NULL AND ambient_rule_claims.claimed_at < ?
         RETURNING session_id`,
      )
      .bind(ruleId, scheduledFor, token, nowMs, generateSessionId(), nowMs - CLAIM_TTL_MS)
      .first<{ session_id: string }>();
    if (!row) {
      const other = await this.sql
        .prepare(`SELECT finished_at FROM ambient_rule_claims WHERE rule_id = ? AND scheduled_for = ?`)
        .bind(ruleId, scheduledFor)
        .first<{ finished_at: number | null }>();
      return { state: other?.finished_at != null ? "finished" : "held" };
    }
    return {
      state: "claimed",
      sessionId: row.session_id,
      finish: async () => {
        await this.sql
          .prepare(
            `UPDATE ambient_rule_claims SET finished_at = ?
              WHERE rule_id = ? AND scheduled_for = ? AND claimed_by = ?`,
          )
          .bind(nowMs, ruleId, scheduledFor, token)
          .run();
        await this.sql
          .prepare(`DELETE FROM ambient_rule_claims WHERE rule_id = ? AND claimed_at < ?`)
          .bind(ruleId, nowMs - KEEP_MS)
          .run();
      },
    };
  }
}
