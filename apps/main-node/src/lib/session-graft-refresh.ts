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

/** Structural subset of a session row this needs. */
export interface GraftSessionRow {
  id: string;
  agent_id: string | null;
  vault_ids: string[] | null;
  agent_snapshot: AgentConfig | null;
}

/** Structural subset of SessionService this needs. */
export interface GraftSessionsPort {
  listPage(opts: {
    tenantId: string;
    agentId?: string;
    includeArchived?: boolean;
    excludeTerminated?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: GraftSessionRow[]; nextCursor?: string }>;
  /**
   * Compare-and-swap merge into an OPEN session: `merge` runs against the
   * current row (again on every retry) and nothing is written if the session
   * was archived/terminated in the meantime.
   */
  mergeOpenConfig(opts: {
    tenantId: string;
    sessionId: string;
    merge: (row: GraftSessionRow) => { agentSnapshot?: AgentConfig; vaultIds?: string[] } | null;
  }): Promise<{ outcome: "updated" | "unchanged" | "closed" | "not_found" }>;
}

/** Page size while walking the agent's open sessions (the list API max). */
export const GRAFT_REFRESH_PAGE_SIZE = 200;

/** The ids of the agent's open sessions (all pages), plus `sessionId`.
 *  A listing failure is reported (onError, and `listingError`) and the ids
 *  read so far are still returned. */
async function openSessionIds(
  sessions: GraftSessionsPort,
  input: { tenantId: string; agentId: string; sessionId?: string },
  onError?: (sessionId: string, err: unknown) => void,
): Promise<{ ids: Set<string>; listingError: string | null }> {
  const { tenantId, agentId, sessionId } = input;
  const ids = new Set<string>(sessionId ? [sessionId] : []);
  try {
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await sessions.listPage({
        tenantId,
        agentId,
        includeArchived: false,
        excludeTerminated: true,
        limit: GRAFT_REFRESH_PAGE_SIZE,
        cursor,
      });
      for (const row of page.items) ids.add(row.id);
      cursor = page.nextCursor;
      // A cursor that does not advance would loop forever.
      if (cursor !== undefined) {
        if (seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
      }
    } while (cursor !== undefined);
  } catch (err) {
    // Still refresh the requesting session (and whatever pages were read).
    onError?.(sessionId ?? agentId, err);
    return { ids, listingError: errorText(err) };
  }
  return { ids, listingError: null };
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

type SessionMerge = (row: GraftSessionRow) => { agentSnapshot?: AgentConfig; vaultIds?: string[] } | null;

/** One session that could not be reconciled. */
export interface SessionRefreshFailure {
  session_id: string;
  error: string;
}

async function applyToSessions(
  sessions: GraftSessionsPort,
  tenantId: string,
  ids: Iterable<string>,
  merge: SessionMerge,
  onError?: (sessionId: string, err: unknown) => void,
): Promise<{ changed: string[]; failed: SessionRefreshFailure[] }> {
  const changed: string[] = [];
  const failed: SessionRefreshFailure[] = [];
  for (const id of ids) {
    try {
      const result = await sessions.mergeOpenConfig({ tenantId, sessionId: id, merge });
      if (result.outcome === "updated") changed.push(id);
    } catch (err) {
      onError?.(id, err);
      failed.push({ session_id: id, error: errorText(err) });
    }
  }
  return { changed, failed };
}

/**
 * Merge the graft into the requesting session and EVERY other open session
 * of the agent (all pages, terminated ones filtered in the query). Each
 * session is merged against its current row with compare-and-swap, so two
 * grafts racing (different vaults / toolkits) both land. Returns the ids
 * actually changed. A failure on one session never stops the others (the
 * agent row already carries the graft).
 */
export async function refreshSessionsAfterGraft(
  sessions: GraftSessionsPort,
  input: { tenantId: string; agentId: string; sessionId: string } & GraftWiring,
  onError?: (sessionId: string, err: unknown) => void,
): Promise<string[]> {
  const { tenantId, agentId } = input;
  const { ids } = await openSessionIds(sessions, input, onError);
  const merge: SessionMerge = (row) => {
    if (row.agent_id !== agentId) return null;
    // A snapshot of another agent (never expected) is left alone.
    if (row.agent_snapshot?.id && row.agent_snapshot.id !== agentId) return null;
    const snapshot = row.agent_snapshot ? graftAgentSnapshot(row.agent_snapshot, input) : null;
    const vaults = row.vault_ids ?? [];
    const addVault = !vaults.includes(input.vaultId);
    if (!snapshot && !addVault) return null;
    return {
      ...(snapshot ? { agentSnapshot: snapshot } : {}),
      ...(addVault ? { vaultIds: [...vaults, input.vaultId] } : {}),
    };
  };
  return (await applyToSessions(sessions, tenantId, ids, merge, onError)).changed;
}

// ─── Per-agent scope (Aurra: a bot gets exactly the apps added to it) ─────

export interface ScopeWiring {
  /** The tool-router server to declare (the generic sentinel URL). */
  server: McpServer;
  isComposioServer: (server: McpServer) => boolean;
  /** The agent's own vault holding its scoped router. */
  routerVaultId: string;
  /** Vaults that must NOT reach the agent's Composio anymore (the shared
   *  Connected Apps vault whose router spans every app of the tenant). */
  dropVaultIds: string[];
  /** EXACTLY the agent's toolkits; empty removes Composio altogether. */
  toolkits: string[];
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Server list and metadata with the scope REPLACING whatever Composio wiring
 *  was there (unlike a graft, which only adds): one router server (the
 *  name of the first existing one, so toolsets/policies keyed by it still
 *  apply), the router vault in, the dropped vaults out, the exact toolkits. */
export function scopeAgentConfig<T extends Pick<AgentConfig, "mcp_servers" | "metadata">>(config: T, wiring: ScopeWiring): T {
  const existing = config.mcp_servers ?? [];
  const firstComposio = existing.find((s) => wiring.isComposioServer(s));
  const servers = existing.filter((s) => !wiring.isComposioServer(s));
  if (wiring.toolkits.length > 0) {
    servers.push({ ...wiring.server, name: firstComposio?.name ?? wiring.server.name });
  }
  const metadata = { ...((config.metadata as Record<string, unknown> | null | undefined) ?? {}) };
  const drop = new Set(wiring.dropVaultIds);
  const vaults = strings(metadata.default_vault_ids).filter((v) => !drop.has(v));
  if (!vaults.includes(wiring.routerVaultId)) vaults.push(wiring.routerVaultId);
  metadata.default_vault_ids = vaults;
  if (wiring.toolkits.length > 0) metadata.composio_toolkits = [...wiring.toolkits];
  else delete metadata.composio_toolkits;
  metadata.composio_router_vault_id = wiring.routerVaultId;
  return { ...config, mcp_servers: servers, metadata };
}

/** The snapshot with the scope applied, or null when it already matches. */
export function scopeAgentSnapshot(snapshot: AgentConfig, wiring: ScopeWiring): AgentConfig | null {
  const next = scopeAgentConfig(snapshot, wiring);
  if (sameJson(next.mcp_servers ?? [], snapshot.mcp_servers ?? []) && sameJson(next.metadata, snapshot.metadata ?? {})) {
    return null;
  }
  return next;
}

/** A session's vault list under the scope (dropped vaults out, router vault
 *  in), or null when unchanged. */
export function scopeSessionVaults(vaultIds: string[] | null, wiring: ScopeWiring): string[] | null {
  const current = vaultIds ?? [];
  const drop = new Set(wiring.dropVaultIds);
  const next = current.filter((v) => !drop.has(v));
  if (!next.includes(wiring.routerVaultId)) next.push(wiring.routerVaultId);
  return sameJson(next, current) ? null : next;
}

/** The outcome of carrying a scope into the agent's open sessions. */
export interface ScopeRefreshReport {
  /** Sessions whose snapshot or vault list changed. */
  refreshed: string[];
  /** Sessions whose update failed: they may still hold a dropped vault. */
  failed: SessionRefreshFailure[];
  /** Set when the open sessions could not all be enumerated: sessions not
   *  read may still hold a dropped vault. */
  listing_error: string | null;
  /** Every open session is known to match the scope. */
  complete: boolean;
}

function scopeMerge(agentId: string, wiring: ScopeWiring): SessionMerge {
  return (row) => {
    if (row.agent_id !== agentId) return null;
    if (row.agent_snapshot?.id && row.agent_snapshot.id !== agentId) return null;
    const snapshot = row.agent_snapshot ? scopeAgentSnapshot(row.agent_snapshot, wiring) : null;
    const vaults = scopeSessionVaults(row.vault_ids, wiring);
    if (!snapshot && !vaults) return null;
    return {
      ...(snapshot ? { agentSnapshot: snapshot } : {}),
      ...(vaults ? { vaultIds: vaults } : {}),
    };
  };
}

/**
 * Apply a per-agent scope to the agent's OPEN sessions (and `sessionId`):
 * their snapshots get exactly the scoped Composio wiring and their vault
 * lists lose the shared vault — otherwise a chat opened before the scope
 * kept the tenant-wide router (every app of the tenant) until it ended.
 * Never throws for a session: the report says which sessions (or, after a
 * listing failure, which unknown ones) may still hold a dropped vault.
 */
export async function refreshSessionsAfterScope(
  sessions: GraftSessionsPort,
  input: { tenantId: string; agentId: string; sessionId?: string } & ScopeWiring,
  onError?: (sessionId: string, err: unknown) => void,
): Promise<ScopeRefreshReport> {
  const { tenantId, agentId } = input;
  const { ids, listingError } = await openSessionIds(sessions, input, onError);
  const { changed, failed } = await applyToSessions(sessions, tenantId, ids, scopeMerge(agentId, input), onError);
  return {
    refreshed: changed,
    failed,
    listing_error: listingError,
    complete: listingError === null && failed.length === 0,
  };
}

/** Apply the scope to ONE session (turn start). Throws when the update
 *  fails, so the caller can refuse the turn rather than run it with a
 *  dropped vault still attached. */
export async function scopeOneSession(
  sessions: GraftSessionsPort,
  input: { tenantId: string; agentId: string; sessionId: string } & ScopeWiring,
): Promise<"updated" | "unchanged" | "closed" | "not_found"> {
  const result = await sessions.mergeOpenConfig({
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    merge: scopeMerge(input.agentId, input),
  });
  return result.outcome;
}
