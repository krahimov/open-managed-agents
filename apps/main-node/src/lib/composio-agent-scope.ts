// Per-agent Composio scope (Aurra: "a bot gets exactly the apps the user
// added to it, and nothing else").
//
// The plain graft (POST /v1/sessions/:id/composio/graft { toolkit, vault_id })
// links the SHARED vault (Aurra's "Connected Apps") to the agent, and that
// vault's tool router is provisioned for every toolkit any agent was ever
// granted: adding Slack to one bot also handed it Gmail, Calendar and Notion
// — including a real Google account — because the proxy serves the agent's
// Composio server from whichever router its vaults hold.
//
// Scoped mode instead gives the agent its OWN router, stored in the agent's
// own vault (`router_vault_id`, which must already be one of the agent's
// default vaults), provisioned for EXACTLY the toolkits the caller lists:
//   - accounts still come from the shared vault's Composio user (the connect
//     flow links them there), bound explicitly per agent;
//   - the shared vault is unlinked from the agent and its open sessions, so
//     its tenant-wide router can no longer reach them;
//   - tool-router toolkit lists are frozen at creation, so every change of
//     the set provisions a new router session and rotates the credential;
//   - an empty set archives the agent's router and drops the Composio server.
// Open sessions are refreshed in place (refreshSessionsAfterScope).
//
// Reconciliation is tracked durably on the agent row:
//   - `composio_scope_dropped_vault_ids` records every shared vault a scope
//     unlinked, so a session that still holds one can be found later;
//   - `composio_scope_pending: true` is set when any open session could not
//     be reconciled (listing or update failed). The scope result then says
//     `scoped: false, complete: false` with the pending sessions, and the
//     next scope / scoped graft call, and every turn start of the agent's
//     sessions (reconcileComposioScope), retries until it is complete.
//   - Until then a turn refuses to start while its session still holds a
//     dropped vault and can't be fixed: the shared router is never served
//     to a scoped agent's session.

import type { AgentConfig } from "@open-managed-agents/shared";
import {
  listAllComposioConnectedAccounts,
  provisionComposioToolRouter,
  composioRouterAuth,
  selectComposioAccountBindings,
  isTenantScopedComposioUserId,
  rotateRouterCredential,
  routerCarryOver,
} from "@open-managed-agents/http-routes";
import {
  refreshSessionsAfterScope,
  scopeAgentConfig,
  scopeOneSession,
  type GraftSessionsPort,
  type ScopeRefreshReport,
  type ScopeWiring,
  type SessionRefreshFailure,
} from "./session-graft-refresh.js";

type McpServer = NonNullable<AgentConfig["mcp_servers"]>[number];

/** Composio slugs are bare alphanumerics ("google-drive" → googledrive). */
export function normalizeToolkit(raw: unknown): string {
  return String(raw ?? "").trim().toLowerCase().replace(/[-_.\s]+/g, "");
}

export function normalizeToolkitList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map(normalizeToolkit).filter((t) => /^[a-z0-9]+$/.test(t)))].sort();
}

interface StoredCredential {
  id: string;
  display_name?: string;
  archived_at?: string | null;
  auth?: unknown;
}

type RouterAuth = {
  type?: string;
  mcp_server_url?: string;
  composio_user_id?: string;
  composio_session_id?: string;
  composio_toolkits?: string[];
  composio_connected_accounts?: Record<string, string>;
  composio_connected_account_ids?: string[];
  composio_auth_configs?: Record<string, string>;
  composio_auth_config_ids?: string[];
  composio_previous_mcp_server_urls?: string[];
};

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}

/** Agent metadata keys this module owns. */
export const SCOPE_PENDING_KEY = "composio_scope_pending";
export const SCOPE_DROPPED_VAULTS_KEY = "composio_scope_dropped_vault_ids";

/** The shared vaults a scoped agent's sessions must not hold: every vault a
 *  scope dropped, minus any the agent row links again (a later plain graft
 *  re-linking a vault is a deliberate change) and its own router vault. */
export function droppedVaultsOf(meta: Record<string, unknown>): string[] {
  const linked = new Set(strings(meta.default_vault_ids));
  const routerVaultId = typeof meta.composio_router_vault_id === "string" ? meta.composio_router_vault_id : "";
  return strings(meta[SCOPE_DROPPED_VAULTS_KEY]).filter((v) => !linked.has(v) && v !== routerVaultId);
}

const authOf = (credential: StoredCredential | undefined): RouterAuth | null =>
  ((credential as { auth?: RouterAuth } | undefined)?.auth ?? null);

/** A provisioned tool-router credential (never the bare API-key one). */
function isRouterCredential(credential: StoredCredential): boolean {
  const auth = authOf(credential);
  return !credential.archived_at && auth?.type === "composio_mcp" && !!auth.composio_session_id;
}

export interface ComposioScopeDeps {
  agents: {
    get(opts: { tenantId: string; agentId: string }): Promise<AgentConfig | null>;
    update(opts: { tenantId: string; agentId: string; input: Record<string, unknown> }): Promise<unknown>;
  };
  sessions: GraftSessionsPort;
  credentials: {
    list(opts: { tenantId: string; vaultId: string }): Promise<StoredCredential[]>;
    listByVaults(opts: { tenantId: string; vaultIds: string[] }): Promise<Array<{ vault_id: string; credentials: ReadonlyArray<StoredCredential> }>>;
    create(opts: { tenantId: string; vaultId: string; displayName: string; auth: never }): Promise<{ id: string }>;
    archive(opts: { tenantId: string; vaultId: string; credentialId: string }): Promise<unknown>;
  };
  withVaultLock<T>(tenantId: string, vaultId: string, fn: () => Promise<T>): Promise<T>;
  markReplaced(tenantId: string, credentialId: string): void;
  composioKey(tenantId: string): Promise<{ apiKey: string; source: "tenant" | "platform" } | null>;
  /** The generic tool-router server the agent declares. */
  routerServer: McpServer;
  isComposioServer(server: McpServer): boolean;
  /** Test seams; default to the real Composio client. */
  listAccounts?: typeof listAllComposioConnectedAccounts;
  provision?: typeof provisionComposioToolRouter;
  onSessionError?(sessionId: string, err: unknown): void;
}

export interface ComposioScopeInput {
  tenantId: string;
  agentId: string;
  /** The shared vault whose Composio user holds the connected accounts. */
  sourceVaultId: string;
  /** The agent's own vault, where its scoped router lives. */
  routerVaultId: string;
  /** EXACTLY the toolkits the agent may use. */
  toolkits: string[];
  /** Just granted (after OAuth): bound to its NEWEST active account, and the
   *  call fails with 409 when it has none. */
  grantedToolkit?: string;
  /** The session that asked (refreshed even if listing open sessions fails). */
  sessionId?: string;
}

export type ComposioScopeResult =
  | {
      ok: true;
      /** The agent row AND every open session match the scope. False when
       *  some session could not be reconciled yet (see pending_sessions):
       *  the agent is marked `composio_scope_pending` and retried. */
      scoped: boolean;
      complete: boolean;
      toolkits: string[];
      connected_accounts: Record<string, string>;
      attached_server: boolean;
      credential_id: string | null;
      refreshed_sessions: string[];
      /** Sessions whose update failed (they may still hold the shared vault). */
      pending_sessions: string[];
      session_errors: SessionRefreshFailure[];
      /** The agent's open sessions could not all be listed: unknown ones may
       *  still hold the shared vault. */
      listing_failed: boolean;
    }
  | { ok: false; status: 400 | 403 | 404 | 409 | 502 | 503; error: string };

export async function scopeAgentComposio(deps: ComposioScopeDeps, input: ComposioScopeInput): Promise<ComposioScopeResult> {
  const { tenantId, agentId, sourceVaultId, routerVaultId } = input;
  const granted = input.grantedToolkit ? normalizeToolkit(input.grantedToolkit) : "";
  const toolkits = normalizeToolkitList([...input.toolkits, ...(granted ? [granted] : [])]);
  if (!sourceVaultId || !routerVaultId) return { ok: false, status: 400, error: "vault_id and router_vault_id are required" };
  if (sourceVaultId === routerVaultId) {
    return { ok: false, status: 400, error: "router_vault_id must be the agent's own vault, not the shared one" };
  }
  const agent = await deps.agents.get({ tenantId, agentId });
  if (!agent) return { ok: false, status: 404, error: "Agent not found" };
  const meta = (agent.metadata as Record<string, unknown> | null | undefined) ?? {};
  const linked = Array.isArray(meta.default_vault_ids) ? (meta.default_vault_ids as unknown[]) : [];
  // Only a vault the agent already owns may hold its router: this route
  // must not become a way to write routers into arbitrary vaults.
  if (!linked.includes(routerVaultId) && meta.composio_router_vault_id !== routerVaultId) {
    return { ok: false, status: 403, error: "router_vault_id is not one of this agent's vaults" };
  }

  let key: { apiKey: string; source: "tenant" | "platform" } | null = null;
  if (toolkits.length > 0) {
    key = await deps.composioKey(tenantId).catch(() => null);
    if (!key) return { ok: false, status: 503, error: "No Composio API key configured for this workspace" };
  }
  const listAccounts = deps.listAccounts ?? listAllComposioConnectedAccounts;
  const provision = deps.provision ?? provisionComposioToolRouter;

  // Router rotation, agent row and sessions under the router vault's lock:
  // two scope calls for one agent (two apps added at once) serialize, and a
  // lazy repair of this vault never races the rotation.
  return deps.withVaultLock(tenantId, routerVaultId, async (): Promise<ComposioScopeResult> => {
    const [routerCreds, sourceCreds] = await Promise.all([
      deps.credentials.list({ tenantId, vaultId: routerVaultId }),
      deps.credentials.list({ tenantId, vaultId: sourceVaultId }).catch(() => [] as StoredCredential[]),
    ]);
    const current = routerCreds.filter(isRouterCredential);
    const active = current[0];
    const activeAuth = authOf(active);
    const shared = sourceCreds.find(isRouterCredential);
    const sharedAuth = authOf(shared);

    let credentialId: string | null = null;
    let connectedAccounts: Record<string, string> = {};
    if (toolkits.length === 0) {
      for (const credential of current) {
        await deps.credentials.archive({ tenantId, vaultId: routerVaultId, credentialId: credential.id });
        deps.markReplaced(tenantId, credential.id);
      }
    } else {
      const apiKey = key!;
      // The connect flow links accounts under the SHARED vault's user.
      const composioUserId =
        activeAuth?.composio_user_id || sharedAuth?.composio_user_id || `oma:${tenantId}:${sourceVaultId}`;
      if (apiKey.source === "platform" && !isTenantScopedComposioUserId(composioUserId, tenantId)) {
        return { ok: false, status: 403, error: "This vault's Composio user belongs to another workspace" };
      }
      const accounts = await listAccounts({ apiKey: apiKey.apiKey }, composioUserId).catch(() => null);
      if (!accounts) {
        return { ok: false, status: 502, error: "Could not list Composio connected accounts — retry in a moment." };
      }
      // Keep what this agent was bound to (else what the shared router bound
      // when migrating), while bindable; the just-granted toolkit takes its
      // newest ACTIVE account.
      const ownCarry = activeAuth ? routerCarryOver(activeAuth) : {};
      const sharedCarry = sharedAuth ? routerCarryOver(sharedAuth) : {};
      const keep: Record<string, string | string[]> = {
        ...(sharedCarry.preferredAccounts ?? {}),
        ...(ownCarry.preferredAccounts ?? {}),
      };
      for (const id of [...(sharedCarry.preferredAccountIds ?? []), ...(ownCarry.preferredAccountIds ?? [])]) {
        const slug = normalizeToolkit(accounts.find((a) => a.id === id)?.toolkit?.slug);
        if (slug && !keep[slug]) keep[slug] = id;
      }
      if (granted) delete keep[granted];
      const bindings = selectComposioAccountBindings({ accounts, userId: composioUserId, enabled: toolkits, preferred: keep });
      if (granted && !bindings[granted]) {
        return {
          ok: false,
          status: 409,
          error: `No active ${granted} account was found in this vault. Complete provider authorization and retry.`,
        };
      }
      const authConfigs = { ...(sharedCarry.authConfigs ?? {}), ...(ownCarry.authConfigs ?? {}) };
      const authConfigIds = [...new Set([...(sharedCarry.authConfigIds ?? []), ...(ownCarry.authConfigIds ?? [])])];
      const router = await provision(
        { apiKey: apiKey.apiKey },
        {
          userId: composioUserId,
          enabled: toolkits,
          accounts,
          preferredAccounts: bindings,
          authConfigs,
          authConfigIds,
        },
      );
      const rotated = await rotateRouterCredential(deps.credentials as never, {
        tenantId,
        vaultId: routerVaultId,
        replaced: active ?? null,
        displayName: active?.display_name ?? `Composio Tool Router (${agent.name ?? agentId})`,
        auth: composioRouterAuth({
          key: apiKey.source === "platform" ? { api_key_env: "COMPOSIO_API_KEY" } : { api_key: apiKey.apiKey },
          userId: composioUserId,
          router,
          enabled: toolkits,
          authConfigIds,
          replacedUrls: activeAuth
            ? [activeAuth.mcp_server_url, ...(activeAuth.composio_previous_mcp_server_urls ?? [])]
            : [],
        }) as never,
      });
      if (active) deps.markReplaced(tenantId, active.id);
      if (rotated.conflict) return { ok: false, status: 409, error: "The agent's Composio router changed meanwhile — retry." };
      // A stray second router in the agent's vault would be mounted too.
      for (const extra of current.slice(1)) {
        await deps.credentials.archive({ tenantId, vaultId: routerVaultId, credentialId: extra.id }).catch(() => {});
        deps.markReplaced(tenantId, extra.id);
      }
      credentialId = rotated.id;
      connectedAccounts = router.connectedAccounts;
    }

    // Every shared vault ever dropped stays dropped (recorded, so a session
    // still holding one is found by later reconciliation). Read under the
    // lock: a scope call that ran meanwhile may have recorded more.
    const lockedMeta =
      ((await deps.agents.get({ tenantId, agentId }).catch(() => null))?.metadata as Record<string, unknown> | null | undefined) ??
      meta;
    const dropVaultIds = [...new Set([...strings(lockedMeta[SCOPE_DROPPED_VAULTS_KEY]), sourceVaultId])].filter(
      (v) => v !== routerVaultId,
    );
    const wiring: ScopeWiring = {
      server: deps.routerServer,
      isComposioServer: deps.isComposioServer,
      routerVaultId,
      dropVaultIds,
      toolkits,
    };
    const hadServer = (agent.mcp_servers ?? []).some((s) => deps.isComposioServer(s));
    const next = scopeAgentConfig(agent, wiring);
    const nextMeta = next.metadata as Record<string, unknown>;
    // Agent metadata updates merge per key (null deletes one).
    await deps.agents.update({
      tenantId,
      agentId,
      input: {
        mcp_servers: next.mcp_servers,
        metadata: {
          default_vault_ids: nextMeta.default_vault_ids,
          composio_toolkits: toolkits.length > 0 ? toolkits : null,
          composio_router_vault_id: routerVaultId,
          [SCOPE_DROPPED_VAULTS_KEY]: dropVaultIds,
        },
      },
    });
    const report = await refreshSessionsAfterScope(
      deps.sessions,
      { tenantId, agentId, sessionId: input.sessionId, ...wiring },
      deps.onSessionError,
    );
    await recordPending(deps, tenantId, agentId, lockedMeta[SCOPE_PENDING_KEY] === true, report);
    return {
      ok: true,
      scoped: report.complete,
      complete: report.complete,
      toolkits,
      connected_accounts: connectedAccounts,
      attached_server: toolkits.length > 0 && !hadServer,
      credential_id: credentialId,
      refreshed_sessions: report.refreshed,
      pending_sessions: report.failed.map((f) => f.session_id),
      session_errors: report.failed,
      listing_failed: report.listing_error !== null,
    };
  });
}

/** Set or clear the durable pending flag when it changes. Best-effort: a
 *  flag left set only means one more (no-op) reconciliation; a flag that
 *  failed to set is backstopped by the per-turn dropped-vault check. */
async function recordPending(
  deps: Pick<ComposioScopeDeps, "agents" | "onSessionError">,
  tenantId: string,
  agentId: string,
  wasPending: boolean,
  report: ScopeRefreshReport,
): Promise<void> {
  if (report.complete === !wasPending) return;
  await deps.agents
    .update({ tenantId, agentId, input: { metadata: { [SCOPE_PENDING_KEY]: report.complete ? null : true } } })
    .catch((err) => deps.onSessionError?.(agentId, err));
}

export type ComposioReconcileDeps = Pick<
  ComposioScopeDeps,
  "agents" | "sessions" | "withVaultLock" | "routerServer" | "isComposioServer" | "onSessionError"
>;

export type ComposioReconcileResult =
  | { status: "unscoped" }
  | { status: "ok"; refreshed_sessions: string[] }
  | { status: "pending"; report: ScopeRefreshReport };

/**
 * Turn-start (and resume) reconciliation for a scoped agent:
 *   - pending agent → carry the stored scope into EVERY open session again
 *     and clear the flag once complete;
 *   - otherwise, when the agent has dropped vaults on record → make sure
 *     THIS session no longer holds one.
 * Throws when `sessionId` itself still can't be reconciled, so the turn is
 * refused rather than served the shared (tenant-wide) router. An unscoped
 * agent costs one agent read and changes nothing.
 */
export async function reconcileComposioScope(
  deps: ComposioReconcileDeps,
  input: { tenantId: string; agentId: string; sessionId?: string },
): Promise<ComposioReconcileResult> {
  const { tenantId, agentId, sessionId } = input;
  const first = await deps.agents.get({ tenantId, agentId });
  const firstMeta = (first?.metadata as Record<string, unknown> | null | undefined) ?? {};
  const routerVaultId = typeof firstMeta.composio_router_vault_id === "string" ? firstMeta.composio_router_vault_id : "";
  if (!first || !routerVaultId) return { status: "unscoped" };
  if (firstMeta[SCOPE_PENDING_KEY] !== true && droppedVaultsOf(firstMeta).length === 0) {
    return { status: "ok", refreshed_sessions: [] };
  }
  // Same lock as scopeAgentComposio: never interleave with a scope change.
  return deps.withVaultLock(tenantId, routerVaultId, async (): Promise<ComposioReconcileResult> => {
    const agent = await deps.agents.get({ tenantId, agentId });
    const meta = (agent?.metadata as Record<string, unknown> | null | undefined) ?? {};
    if (!agent || meta.composio_router_vault_id !== routerVaultId) {
      // Re-scoped to another vault meanwhile: that call reconciled.
      return { status: "ok", refreshed_sessions: [] };
    }
    const wiring: ScopeWiring = {
      server: deps.routerServer,
      isComposioServer: deps.isComposioServer,
      routerVaultId,
      dropVaultIds: droppedVaultsOf(meta),
      toolkits: normalizeToolkitList(meta.composio_toolkits),
    };
    const pending = meta[SCOPE_PENDING_KEY] === true;
    if (pending) {
      const report = await refreshSessionsAfterScope(
        deps.sessions,
        { tenantId, agentId, sessionId, ...wiring },
        deps.onSessionError,
      );
      await recordPending(deps, tenantId, agentId, true, report);
      const own = sessionId ? report.failed.find((f) => f.session_id === sessionId) : undefined;
      if (own) {
        throw new Error(`Composio scope could not be applied to this session yet (${own.error}); retry shortly.`);
      }
      return report.complete
        ? { status: "ok", refreshed_sessions: report.refreshed }
        : { status: "pending", report };
    }
    if (!sessionId || wiring.dropVaultIds.length === 0) return { status: "ok", refreshed_sessions: [] };
    try {
      const outcome = await scopeOneSession(deps.sessions, { tenantId, agentId, sessionId, ...wiring });
      return { status: "ok", refreshed_sessions: outcome === "updated" ? [sessionId] : [] };
    } catch (err) {
      deps.onSessionError?.(sessionId, err);
      // Make the rest of the agent's sessions get another look too.
      await deps.agents
        .update({ tenantId, agentId, input: { metadata: { [SCOPE_PENDING_KEY]: true } } })
        .catch(() => {});
      throw new Error(
        `Composio scope could not be applied to this session yet (${err instanceof Error ? err.message : String(err)}); retry shortly.`,
      );
    }
  });
}
