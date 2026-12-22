// Delete guard for agents and environments.
//
// Sessions carry their own snapshot of both, so an idle one keeps working
// after its agent or environment row is gone. Only a turn in progress blocks
// the delete; archiving a session also unblocks it.

import type { SqlClient } from "@open-managed-agents/sql-client";

export async function hasRunningSession(
  sql: SqlClient,
  tenantId: string,
  by: { agentId: string } | { environmentId: string },
): Promise<boolean> {
  const [column, value] = "agentId" in by ? ["agent_id", by.agentId] : ["environment_id", by.environmentId];
  const row = await sql
    .prepare(
      `SELECT 1 AS one FROM sessions
        WHERE tenant_id = ? AND ${column} = ? AND status = 'running' AND archived_at IS NULL LIMIT 1`,
    )
    .bind(tenantId, value)
    .first<{ one: number }>();
  return !!row;
}
