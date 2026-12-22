import type { SqlClient } from "@open-managed-agents/sql-client";

/** Whether a session may still start turns. */
export type SessionState = "active" | "archived" | "deleted";

export async function readSessionState(sql: SqlClient, sessionId: string): Promise<SessionState> {
  const row = await sql
    .prepare(`SELECT archived_at FROM sessions WHERE id = ?`)
    .bind(sessionId)
    .first<{ archived_at: number | string | null }>();
  if (!row) return "deleted";
  return row.archived_at == null ? "active" : "archived";
}
