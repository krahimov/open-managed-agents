// After POST /v1/sessions/:id/composio/graft attaches a Composio toolkit to
// an AGENT (tool-router mcp_server + vault link + toolkit list), carry the
// same wiring into that agent's OPEN sessions.
//
// A session freezes its agent config at creation (agent_snapshot) and its
// vault list (vault_ids); both runtimes read MCP servers off the snapshot and
// the MCP proxy authenticates them from the session's vaults. Grafting only
// the agent row therefore helped FUTURE sessions alone — observed in Aurra
// QA (F02): after connecting Gmail/Calendar from the main chat, that chat
// still said it had no Composio tools while a newly created task on the same
// bot read both accounts. Here the requesting session and every other live
// session of the same agent get the server, the vault and the toolkit list
// merged into what they already have (never replaced: snapshots carry
// per-session enrichments, e.g. the install bridge's Slack prompt).

import type { AgentConfig } from "@open-managed-agents/shared";

type McpServer = NonNullable<AgentConfig["mcp_servers"]>[number];

export interface GraftWiring {
  /** The tool-router server to declare when the snapshot has none. */
  server: McpServer;
  /** True for any server that already IS a Composio tool router. */
  isComposioServer: (server: McpServer) => boolean;
  vaultId: string;
  /** The agent's full toolkit list after the graft. */
  toolkits: string[];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}

/** The snapshot with the graft merged in, or null when it already had it all. */
export function graftAgentSnapshot(snapshot: AgentConfig, wiring: GraftWiring): AgentConfig | null {
  const servers = [...(snapshot.mcp_servers ?? [])];
  const addServer = !servers.some((s) => wiring.isComposioServer(s));
  if (addServer) servers.push(wiring.server);

  const metadata = { ...((snapshot.metadata as Record<string, unknown> | null | undefined) ?? {}) };
  const vaults = strings(metadata.default_vault_ids);
  const addVault = !vaults.includes(wiring.vaultId);
  const toolkits = strings(metadata.composio_toolkits);
  const mergedToolkits = [...new Set([...toolkits, ...wiring.toolkits])];
  const addToolkits = mergedToolkits.length !== toolkits.length;
  if (!addServer && !addVault && !addToolkits) return null;

  if (addVault) metadata.default_vault_ids = [...vaults, wiring.vaultId];
  if (addToolkits) metadata.composio_toolkits = mergedToolkits;
  return { ...snapshot, mcp_servers: servers, metadata };
}

/** Structural subset of the sessions service this needs. */
export interface GraftSessionRow {
  id: string;
  agent_id: string | null;
  status: string;
  vault_ids: string[] | null;
  agent_snapshot: AgentConfig | null;
  archived_at: string | null;
  terminated_at?: string | null;
}

export interface GraftSessionsPort {
  get(opts: { tenantId: string; sessionId: string }): Promise<GraftSessionRow | null>;
  list(opts: { tenantId: string; agentId?: string; limit?: number }): Promise<GraftSessionRow[]>;
  update(opts: {
    tenantId: string;
    sessionId: string;
    agentSnapshot?: AgentConfig;
    vaultIds?: string[];
  }): Promise<unknown>;
}

/** How many of the agent's most recent sessions a graft refreshes. */
export const GRAFT_REFRESH_SESSION_LIMIT = 200;

function isOpen(row: GraftSessionRow): boolean {
  return !row.archived_at && !row.terminated_at && row.status !== "terminated";
}

/**
 * Merge the graft into the requesting session and the agent's other open
 * sessions. Returns the ids actually changed. A failure on one session never
 * stops the others (the agent row already carries the graft).
 */
export async function refreshSessionsAfterGraft(
  sessions: GraftSessionsPort,
  input: { tenantId: string; agentId: string; sessionId: string } & GraftWiring,
  onError?: (sessionId: string, err: unknown) => void,
): Promise<string[]> {
  const { tenantId, agentId, sessionId } = input;
  const rows = new Map<string, GraftSessionRow>();
  const requesting = await sessions.get({ tenantId, sessionId });
  if (requesting) rows.set(requesting.id, requesting);
  const siblings = await sessions
    .list({ tenantId, agentId, limit: GRAFT_REFRESH_SESSION_LIMIT })
    .catch((err) => {
      onError?.(sessionId, err);
      return [] as GraftSessionRow[];
    });
  for (const row of siblings) if (!rows.has(row.id)) rows.set(row.id, row);

  const changed: string[] = [];
  for (const row of rows.values()) {
    if (row.agent_id !== agentId || !isOpen(row)) continue;
    // A snapshot of another agent (never expected) is left alone.
    if (row.agent_snapshot?.id && row.agent_snapshot.id !== agentId) continue;
    try {
      const snapshot = row.agent_snapshot ? graftAgentSnapshot(row.agent_snapshot, input) : null;
      const vaults = row.vault_ids ?? [];
      const addVault = !vaults.includes(input.vaultId);
      if (!snapshot && !addVault) continue;
      await sessions.update({
        tenantId,
        sessionId: row.id,
        ...(snapshot ? { agentSnapshot: snapshot } : {}),
        ...(addVault ? { vaultIds: [...vaults, input.vaultId] } : {}),
      });
      changed.push(row.id);
    } catch (err) {
      onError?.(row.id, err);
    }
  }
  return changed;
}
