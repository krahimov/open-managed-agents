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
import { refreshSessionsAfterScope, scopeAgentConfig, type GraftSessionsPort } from "./session-graft-refresh.js";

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
      scoped: true;
      toolkits: string[];
      connected_accounts: Record<string, string>;
      attached_server: boolean;
      credential_id: string | null;
      refreshed_sessions: string[];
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

    const wiring = {
      server: deps.routerServer,
      isComposioServer: deps.isComposioServer,
      routerVaultId,
      dropVaultIds: [sourceVaultId],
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
        },
      },
    });
    const refreshed = await refreshSessionsAfterScope(
      deps.sessions,
      { tenantId, agentId, sessionId: input.sessionId, ...wiring },
      deps.onSessionError,
    );
    return {
      ok: true,
      scoped: true,
      toolkits,
      connected_accounts: connectedAccounts,
      attached_server: toolkits.length > 0 && !hadServer,
      credential_id: credentialId,
      refreshed_sessions: refreshed,
    };
  });
}
