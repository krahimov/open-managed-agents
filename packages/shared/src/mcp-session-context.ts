// Opt-in session context for upstream MCP servers.
//
// A URL MCP server declared with `forward_session_context: true` receives the
// calling session's identity on every request, so a first-party MCP server
// (one the tenant runs for its own agents) can key state per session/agent
// without the model having to pass ids as tool arguments:
//
//   X-OMA-Session-Id   the OMA session making the call
//   X-OMA-Agent-Id     the agent that session runs
//   X-OMA-Tenant-Id    the tenant that owns both
//
// Off by default: third-party servers never see platform ids unless the
// agent author asked for it. The values are identifiers, not credentials.
// Every path that talks to an agent's MCP servers applies the same rule
// through mcpSessionContextHeaders (the Node and CF MCP proxies, and the
// claude-agent-sdk / codex-sdk harnesses that connect to upstreams directly),
// and the proxies drop any inbound copies first so the values always come
// from the platform's own session record.

export const MCP_SESSION_CONTEXT_HEADERS = {
  sessionId: "X-OMA-Session-Id",
  agentId: "X-OMA-Agent-Id",
  tenantId: "X-OMA-Tenant-Id",
} as const;

export interface McpSessionContext {
  sessionId?: string | null;
  agentId?: string | null;
  tenantId?: string | null;
}

/** True only for an explicit `forward_session_context: true`. */
export function forwardsMcpSessionContext(
  server: { forward_session_context?: unknown } | null | undefined,
): boolean {
  return server?.forward_session_context === true;
}

/**
 * The context headers to send upstream for `server`: empty unless the server
 * opted in; an id that is missing or blank is left out rather than sent empty.
 */
export function mcpSessionContextHeaders(
  server: { forward_session_context?: unknown } | null | undefined,
  context: McpSessionContext,
): Record<string, string> {
  if (!forwardsMcpSessionContext(server)) return {};
  const out: Record<string, string> = {};
  for (const key of ["sessionId", "agentId", "tenantId"] as const) {
    const value = context[key];
    if (typeof value === "string" && value.trim()) out[MCP_SESSION_CONTEXT_HEADERS[key]] = value;
  }
  return out;
}

/** Remove any caller-supplied copies of the context headers (case-insensitive). */
export function stripMcpSessionContextHeaders(headers: Headers): void {
  for (const name of Object.values(MCP_SESSION_CONTEXT_HEADERS)) headers.delete(name);
}

/**
 * Validate the `forward_session_context` field on an agent's `mcp_servers`.
 * Returns an error message, or null when every entry is acceptable. Only the
 * field this module owns is checked; the rest of the entry is left alone.
 */
export function invalidMcpServerSessionContext(servers: unknown): string | null {
  if (servers === undefined || servers === null || !Array.isArray(servers)) return null;
  for (let i = 0; i < servers.length; i++) {
    const server = servers[i] as { forward_session_context?: unknown; stdio?: unknown } | null;
    if (!server || typeof server !== "object") continue;
    const value = server.forward_session_context;
    if (value === undefined || value === null) continue;
    if (typeof value !== "boolean") {
      return `mcp_servers[${i}].forward_session_context must be a boolean`;
    }
    if (value && server.stdio !== undefined && server.stdio !== null) {
      return `mcp_servers[${i}].forward_session_context is only supported for URL MCP servers (not stdio)`;
    }
  }
  return null;
}
