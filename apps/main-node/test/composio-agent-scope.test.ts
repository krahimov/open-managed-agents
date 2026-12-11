// Per-agent Composio scope (Aurra): a bot gets EXACTLY the apps added to it.
// Before, adding one app grafted the shared "Connected Apps" router onto the
// agent, which also carried every other app of the tenant (Gmail, Calendar,
// Notion — a real Google account included).

import { describe, expect, it, vi } from "vitest";
import type { AgentConfig } from "@open-managed-agents/shared";
import { createSqliteAgentService } from "@open-managed-agents/agents-store";
import { createSqliteSessionService } from "@open-managed-agents/sessions-store";
import { createSqliteVaultService } from "@open-managed-agents/vaults-store";
import { createSqliteCredentialService } from "@open-managed-agents/credentials-store";
import { reconcileComposioScope, scopeAgentComposio, type ComposioScopeDeps } from "../src/lib/composio-agent-scope";
import { scopeAgentSnapshot } from "../src/lib/session-graft-refresh";
import { bootstrapTestDb } from "./_helpers/bootstrap-test-db";

const TENANT = "tn_scope";
const GENERIC = "https://app.composio.dev/tool_router/v3/session/mcp";
const AURRA = { name: "aurra", type: "url" as const, url: "http://127.0.0.1:8790/mcp/bots/b1" };
const isComposio = (s: { url?: string }) => typeof s?.url === "string" && s.url.includes("composio.dev/tool_router");

const ACCOUNTS = [
  { id: "ca_gmail_real", status: "ACTIVE", toolkit: { slug: "gmail" }, created_at: "2026-11-01T00:00:00Z" },
  { id: "ca_cal", status: "ACTIVE", toolkit: { slug: "googlecalendar" }, created_at: "2026-11-01T00:00:00Z" },
  { id: "ca_notion", status: "ACTIVE", toolkit: { slug: "notion" }, created_at: "2026-11-01T00:00:00Z" },
  { id: "ca_slack_old", status: "ACTIVE", toolkit: { slug: "slack" }, created_at: "2026-11-01T00:00:00Z" },
  { id: "ca_slack_new", status: "ACTIVE", toolkit: { slug: "slack" }, created_at: "2026-12-01T00:00:00Z" },
];

async function rig() {
  const { db, sql, cleanup } = await bootstrapTestDb();
  await sql
    .prepare(`INSERT INTO "tenant" (id, name, "createdAt", "updatedAt") VALUES (?, ?, ?, ?)`)
    .bind(TENANT, "Scope", Date.now(), Date.now())
    .run();
  const agents = createSqliteAgentService({ db });
  const sessions = createSqliteSessionService({ db });
  const vaults = createSqliteVaultService({ db });
  const credentials = createSqliteCredentialService({ db });
  const shared = await vaults.create({ tenantId: TENANT, name: "Connected Apps" });
  const botVault = await vaults.create({ tenantId: TENANT, name: "Aurra · Scout" });
  const otherVault = await vaults.create({ tenantId: TENANT, name: "Aurra · Other" });
  // The shared router, as the legacy graft left it: every app of the tenant.
  await credentials.create({
    tenantId: TENANT,
    vaultId: shared.id,
    displayName: "Composio Tool Router (shared)",
    auth: {
      type: "composio_mcp",
      mcp_server_url: "https://backend.composio.dev/tool_router/trs_shared/mcp",
      api_key: "ck_test",
      composio_user_id: `oma:${TENANT}:${shared.id}`,
      composio_session_id: "trs_shared",
      composio_toolkits: ["gmail", "googlecalendar", "notion", "slack"],
      composio_connected_accounts: { gmail: "ca_gmail_real", googlecalendar: "ca_cal", notion: "ca_notion", slack: "ca_slack_old" },
    } as never,
  });

  const provisioned: Array<{ userId: string; enabled: string[]; preferred: Record<string, unknown> }> = [];
  let n = 0;
  const deps: ComposioScopeDeps = {
    agents: agents as never,
    sessions: sessions as never,
    credentials: credentials as never,
    withVaultLock: (_t, _v, fn) => fn(),
    markReplaced: () => {},
    composioKey: async () => ({ apiKey: "ck_test", source: "tenant" }),
    routerServer: { name: "composio", type: "url", url: GENERIC },
    isComposioServer: isComposio,
    listAccounts: (async () => ACCOUNTS) as never,
    provision: (async (_deps: unknown, input: { userId: string; enabled: string[]; preferredAccounts: Record<string, string> }) => {
      provisioned.push({ userId: input.userId, enabled: input.enabled, preferred: input.preferredAccounts });
      n++;
      return {
        session: { session_id: `trs_agent_${n}`, mcp: { url: `https://backend.composio.dev/tool_router/trs_agent_${n}/mcp` } },
        connectedAccounts: input.preferredAccounts,
        authConfigs: {},
        verified: true,
      };
    }) as never,
  };

  // An agent grafted the legacy way: shared vault linked, shared toolkit list.
  const agent = await agents.create({
    tenantId: TENANT,
    input: {
      name: "Scout",
      model: "claude-haiku-4-5-20251001",
      mcp_servers: [AURRA, { name: "composio", type: "url", url: GENERIC }],
      metadata: {
        default_vault_ids: [botVault.id, shared.id],
        composio_toolkits: ["gmail", "googlecalendar", "notion", "slack"],
        aurra: { bot_id: "b1" },
      },
    } as never,
  });
  const open = async (title: string) =>
    (await sessions.create({
      tenantId: TENANT,
      agentId: agent.id,
      environmentId: "env_local",
      title,
      vaultIds: [botVault.id, shared.id],
      agentSnapshot: { ...(agent as AgentConfig), system: `${title} enrichment` },
    })).session;
  const routers = async (vaultId: string) =>
    (await credentials.list({ tenantId: TENANT, vaultId })).filter(
      (c) => !(c as { archived_at?: unknown }).archived_at && (c.auth as { type?: string }).type === "composio_mcp",
    );
  return { cleanup, agents, sessions, credentials, deps, agent, shared, botVault, otherVault, open, routers, provisioned };
}

describe("scopeAgentComposio", () => {
  it("gives the agent its own router for exactly its apps and unlinks the shared vault everywhere", async () => {
    const r = await rig();
    try {
      const main = await r.open("main chat");
      const task = await r.open("task");
      const res = await scopeAgentComposio(r.deps, {
        tenantId: TENANT,
        agentId: r.agent.id,
        sessionId: main.id,
        sourceVaultId: r.shared.id,
        routerVaultId: r.botVault.id,
        toolkits: [],
        grantedToolkit: "Slack",
      });
      expect(res).toMatchObject({ ok: true, scoped: true, toolkits: ["slack"], connected_accounts: { slack: "ca_slack_new" } });
      // accounts come from the shared vault's Composio user; the router enables ONLY slack
      expect(r.provisioned).toEqual([
        { userId: `oma:${TENANT}:${r.shared.id}`, enabled: ["slack"], preferred: { slack: "ca_slack_new" } },
      ]);
      const own = await r.routers(r.botVault.id);
      expect(own).toHaveLength(1);
      expect((own[0]!.auth as { composio_toolkits: string[] }).composio_toolkits).toEqual(["slack"]);
      // the shared router is untouched (other bots migrate on their own)
      expect(await r.routers(r.shared.id)).toHaveLength(1);

      const agent = (await r.agents.get({ tenantId: TENANT, agentId: r.agent.id }))!;
      expect(agent.metadata).toMatchObject({
        default_vault_ids: [r.botVault.id],
        composio_toolkits: ["slack"],
        composio_router_vault_id: r.botVault.id,
        aurra: { bot_id: "b1" },
      });
      expect(agent.mcp_servers?.map((s) => s.name)).toEqual(["aurra", "composio"]);

      expect([...(res.ok ? res.refreshed_sessions : [])].sort()).toEqual([main.id, task.id].sort());
      for (const s of [main, task]) {
        const row = (await r.sessions.get({ tenantId: TENANT, sessionId: s.id }))!;
        expect(row.vault_ids).toEqual([r.botVault.id]);
        expect(row.agent_snapshot?.system).toBe(`${s.title} enrichment`);
        expect((row.agent_snapshot?.metadata as { composio_toolkits: string[] }).composio_toolkits).toEqual(["slack"]);
        expect(row.agent_snapshot?.mcp_servers?.filter(isComposio)).toHaveLength(1);
      }
    } finally {
      r.cleanup();
    }
  });

  it("migrates to the current set keeping the shared router's accounts, then a new app rotates to a new router", async () => {
    const r = await rig();
    try {
      const first = await scopeAgentComposio(r.deps, {
        tenantId: TENANT,
        agentId: r.agent.id,
        sourceVaultId: r.shared.id,
        routerVaultId: r.botVault.id,
        toolkits: ["gmail", "notion"],
      });
      expect(first).toMatchObject({ ok: true, toolkits: ["gmail", "notion"], connected_accounts: { gmail: "ca_gmail_real", notion: "ca_notion" } });
      const second = await scopeAgentComposio(r.deps, {
        tenantId: TENANT,
        agentId: r.agent.id,
        sourceVaultId: r.shared.id,
        routerVaultId: r.botVault.id,
        toolkits: ["gmail", "notion"],
        grantedToolkit: "slack",
      });
      expect(second).toMatchObject({ ok: true, toolkits: ["gmail", "notion", "slack"] });
      expect(r.provisioned.map((p) => p.enabled)).toEqual([["gmail", "notion"], ["gmail", "notion", "slack"]]);
      const own = await r.routers(r.botVault.id);
      expect(own).toHaveLength(1); // the first router was archived by the rotation
      expect((own[0]!.auth as { composio_session_id: string }).composio_session_id).toBe("trs_agent_2");
    } finally {
      r.cleanup();
    }
  });

  it("an empty set removes Composio from the agent and its sessions", async () => {
    const r = await rig();
    try {
      const main = await r.open("main chat");
      await scopeAgentComposio(r.deps, { tenantId: TENANT, agentId: r.agent.id, sourceVaultId: r.shared.id, routerVaultId: r.botVault.id, toolkits: ["notion"] });
      const res = await scopeAgentComposio(r.deps, { tenantId: TENANT, agentId: r.agent.id, sourceVaultId: r.shared.id, routerVaultId: r.botVault.id, toolkits: [] });
      expect(res).toMatchObject({ ok: true, toolkits: [], credential_id: null });
      expect(await r.routers(r.botVault.id)).toHaveLength(0);
      const agent = (await r.agents.get({ tenantId: TENANT, agentId: r.agent.id }))!;
      expect(agent.mcp_servers?.map((s) => s.name)).toEqual(["aurra"]);
      expect((agent.metadata as Record<string, unknown>).composio_toolkits).toBeUndefined();
      const row = (await r.sessions.get({ tenantId: TENANT, sessionId: main.id }))!;
      expect(row.agent_snapshot?.mcp_servers?.map((s) => s.name)).toEqual(["aurra"]);
      expect(row.vault_ids).toEqual([r.botVault.id]);
    } finally {
      r.cleanup();
    }
  });

  it("refuses a router vault the agent does not own, the shared vault itself, and a grant without an account", async () => {
    const r = await rig();
    try {
      const base = { tenantId: TENANT, agentId: r.agent.id, sourceVaultId: r.shared.id, toolkits: ["gmail"] };
      expect(await scopeAgentComposio(r.deps, { ...base, routerVaultId: r.otherVault.id })).toMatchObject({ ok: false, status: 403 });
      expect(await scopeAgentComposio(r.deps, { ...base, routerVaultId: r.shared.id })).toMatchObject({ ok: false, status: 400 });
      expect(await scopeAgentComposio(r.deps, { ...base, routerVaultId: r.botVault.id, grantedToolkit: "linear" })).toMatchObject({ ok: false, status: 409 });
      expect(r.provisioned).toEqual([]);
      expect(await r.routers(r.otherVault.id)).toHaveLength(0);
      const agent = (await r.agents.get({ tenantId: TENANT, agentId: r.agent.id }))!;
      expect((agent.metadata as { default_vault_ids: string[] }).default_vault_ids).toContain(r.shared.id); // unchanged
    } finally {
      r.cleanup();
    }
  });
});

describe("scope reconciliation (pending sessions)", () => {
  const scopeInput = (r: Awaited<ReturnType<typeof rig>>, sessionId?: string) => ({
    tenantId: TENANT,
    agentId: r.agent.id,
    sessionId,
    sourceVaultId: r.shared.id,
    routerVaultId: r.botVault.id,
    toolkits: ["slack"],
  });
  const meta = async (r: Awaited<ReturnType<typeof rig>>) =>
    ((await r.agents.get({ tenantId: TENANT, agentId: r.agent.id }))!.metadata ?? {}) as Record<string, unknown>;
  const vaultsOf = async (r: Awaited<ReturnType<typeof rig>>, sessionId: string) =>
    (await r.sessions.get({ tenantId: TENANT, sessionId }))!.vault_ids;

  it("an enumeration failure is not reported as scoped: pending flag set, the next scope call reconciles", async () => {
    const r = await rig();
    try {
      const main = await r.open("main chat");
      const task = await r.open("task");
      const listPage = vi.spyOn(r.sessions, "listPage").mockRejectedValueOnce(new Error("db timeout"));
      const res = await scopeAgentComposio(r.deps, scopeInput(r, main.id));
      expect(res).toMatchObject({ ok: true, scoped: false, complete: false, listing_failed: true, pending_sessions: [] });
      // The requesting session was still fixed; the unlisted one keeps the shared vault…
      expect(await vaultsOf(r, main.id)).toEqual([r.botVault.id]);
      expect(await vaultsOf(r, task.id)).toEqual([r.botVault.id, r.shared.id]);
      // …and that is recorded durably on the agent.
      expect(await meta(r)).toMatchObject({ composio_scope_pending: true, composio_scope_dropped_vault_ids: [r.shared.id] });

      const again = await scopeAgentComposio(r.deps, scopeInput(r));
      expect(again).toMatchObject({ ok: true, scoped: true, complete: true, listing_failed: false });
      expect(await vaultsOf(r, task.id)).toEqual([r.botVault.id]);
      expect((await meta(r)).composio_scope_pending).toBeUndefined();
      expect(listPage).toHaveBeenCalledTimes(2);
    } finally {
      r.cleanup();
    }
  });

  it("a failed session update is reported per session; turn start reconciles every open session and clears the flag", async () => {
    const r = await rig();
    try {
      const main = await r.open("main chat");
      const task = await r.open("task");
      const real = r.sessions.mergeOpenConfig.bind(r.sessions);
      const merge = vi.spyOn(r.sessions, "mergeOpenConfig").mockImplementation(async (opts) => {
        if (opts.sessionId === task.id) throw new Error("write conflict storm");
        return real(opts);
      });
      const res = await scopeAgentComposio(r.deps, scopeInput(r, main.id));
      expect(res).toMatchObject({
        ok: true,
        scoped: false,
        complete: false,
        listing_failed: false,
        pending_sessions: [task.id],
        session_errors: [{ session_id: task.id, error: "write conflict storm" }],
      });
      expect((await meta(r)).composio_scope_pending).toBe(true);
      expect(await vaultsOf(r, task.id)).toEqual([r.botVault.id, r.shared.id]);

      // Still broken: a turn of that session is refused, not served the shared router.
      await expect(
        reconcileComposioScope(r.deps, { tenantId: TENANT, agentId: r.agent.id, sessionId: task.id }),
      ).rejects.toThrow(/could not be applied to this session/);
      // Another session's turn starts fine (its own row is reconciled) and the flag stays.
      expect(await reconcileComposioScope(r.deps, { tenantId: TENANT, agentId: r.agent.id, sessionId: main.id }))
        .toMatchObject({ status: "pending" });
      expect((await meta(r)).composio_scope_pending).toBe(true);

      merge.mockRestore();
      const ok = await reconcileComposioScope(r.deps, { tenantId: TENANT, agentId: r.agent.id, sessionId: task.id });
      expect(ok).toEqual({ status: "ok", refreshed_sessions: [task.id] });
      expect(await vaultsOf(r, task.id)).toEqual([r.botVault.id]);
      const row = (await r.sessions.get({ tenantId: TENANT, sessionId: task.id }))!;
      expect((row.agent_snapshot?.metadata as { composio_toolkits: string[] }).composio_toolkits).toEqual(["slack"]);
      expect((await meta(r)).composio_scope_pending).toBeUndefined();
    } finally {
      r.cleanup();
    }
  });

  it("turn start drops a dropped vault that came back to a session, even with no flag set", async () => {
    const r = await rig();
    try {
      const main = await r.open("main chat");
      await scopeAgentComposio(r.deps, scopeInput(r, main.id));
      // Something re-attached the shared vault to the session only.
      await r.sessions.mergeOpenConfig({
        tenantId: TENANT,
        sessionId: main.id,
        merge: (row) => ({ vaultIds: [...(row.vault_ids ?? []), r.shared.id] }),
      });
      expect(await reconcileComposioScope(r.deps, { tenantId: TENANT, agentId: r.agent.id, sessionId: main.id }))
        .toEqual({ status: "ok", refreshed_sessions: [main.id] });
      expect(await vaultsOf(r, main.id)).toEqual([r.botVault.id]);
      // Idempotent.
      expect(await reconcileComposioScope(r.deps, { tenantId: TENANT, agentId: r.agent.id, sessionId: main.id }))
        .toEqual({ status: "ok", refreshed_sessions: [] });
    } finally {
      r.cleanup();
    }
  });

  it("an unscoped agent is untouched (one read, no writes)", async () => {
    const r = await rig();
    try {
      const main = await r.open("main chat");
      const update = vi.spyOn(r.agents, "update");
      const merge = vi.spyOn(r.sessions, "mergeOpenConfig");
      expect(await reconcileComposioScope(r.deps, { tenantId: TENANT, agentId: r.agent.id, sessionId: main.id }))
        .toEqual({ status: "unscoped" });
      expect(update).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();
      expect(await vaultsOf(r, main.id)).toEqual([r.botVault.id, r.shared.id]);
    } finally {
      r.cleanup();
    }
  });

  it("a later plain graft that re-links the shared vault on the agent is respected", async () => {
    const r = await rig();
    try {
      const main = await r.open("main chat");
      await scopeAgentComposio(r.deps, scopeInput(r, main.id));
      await r.agents.update({
        tenantId: TENANT,
        agentId: r.agent.id,
        input: { metadata: { default_vault_ids: [r.botVault.id, r.shared.id] } },
      });
      await r.sessions.mergeOpenConfig({
        tenantId: TENANT,
        sessionId: main.id,
        merge: (row) => ({ vaultIds: [...(row.vault_ids ?? []), r.shared.id] }),
      });
      expect(await reconcileComposioScope(r.deps, { tenantId: TENANT, agentId: r.agent.id, sessionId: main.id }))
        .toEqual({ status: "ok", refreshed_sessions: [] });
      expect(await vaultsOf(r, main.id)).toEqual([r.botVault.id, r.shared.id]);
    } finally {
      r.cleanup();
    }
  });
});

describe("scopeAgentSnapshot", () => {
  const wiring = {
    server: { name: "composio", type: "url" as const, url: GENERIC },
    isComposioServer: isComposio,
    routerVaultId: "vlt_bot",
    dropVaultIds: ["vlt_apps"],
    toolkits: ["slack"],
  };
  it("replaces a pinned shared router with one generic server under the same name, and is idempotent", () => {
    const snap = {
      id: "agt",
      mcp_servers: [AURRA, { name: "composio_x", type: "url", url: "https://backend.composio.dev/tool_router/trs_shared/mcp" }],
      metadata: { default_vault_ids: ["vlt_bot", "vlt_apps"], composio_toolkits: ["gmail", "slack"] },
    } as unknown as AgentConfig;
    const next = scopeAgentSnapshot(snap, wiring)!;
    expect(next.mcp_servers).toEqual([AURRA, { name: "composio_x", type: "url", url: GENERIC }]);
    expect(next.metadata).toEqual({ default_vault_ids: ["vlt_bot"], composio_toolkits: ["slack"], composio_router_vault_id: "vlt_bot" });
    expect(scopeAgentSnapshot(next, wiring)).toBeNull();
  });
});
