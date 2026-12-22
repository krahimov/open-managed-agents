import type { AgentConfig } from "@open-managed-agents/shared";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { withDeclaredMcpServer } from "./setup-harness.js";

type AccessEvent = {
  type: string;
  request_id?: string;
  service?: string;
  mcp_server_url?: string;
  vault_id?: string;
  auth_kind?: string;
};

// Keep the versioned snapshot intact. The only changes visible to this
// conversation are grants made through its own connect cards. A vault for
// one URL must never become a fallback for a different URL.
export function sessionOAuth(agent: AgentConfig, events: AccessEvent[]) {
  const requests = new Map<string, AccessEvent>();
  const vaultByUrl = new Map<string, string>();
  for (const event of events) {
    const { request_id, service, mcp_server_url: url } = event;
    if (!request_id || !service || !url) continue;
    // An API key saved for this request counts like a sign-in: both leave one
    // credential for this URL in the granted vault.
    if (event.type === "system.access_request" && (event.auth_kind === "mcp_oauth" || event.auth_kind === "mcp_api_key")) {
      requests.set(request_id, event);
      continue;
    }
    const request = requests.get(request_id);
    if (event.type !== "system.access_granted" || !event.vault_id ||
        request?.service !== service || request.mcp_server_url !== url) continue;
    const declaration = withDeclaredMcpServer(agent, { name: service, url });
    if (declaration) agent = { ...agent, ...declaration };
    vaultByUrl.set(url, event.vault_id);
  }
  return { agent, vaultByUrl };
}

export async function loadSessionOAuth(sql: SqlClient, tenantId: string, sessionId: string, agent: AgentConfig) {
  const { results } = await sql.prepare(
    `SELECT e.data FROM session_events e JOIN sessions s ON s.id = e.session_id
     WHERE s.tenant_id = ? AND e.session_id = ?
       AND e.type IN ('system.access_request', 'system.access_granted')
     ORDER BY e.seq`,
  ).bind(tenantId, sessionId).all<{ data: string | AccessEvent }>();
  return sessionOAuth(agent, (results ?? []).map(({ data }) => typeof data === "string" ? JSON.parse(data) : data));
}
