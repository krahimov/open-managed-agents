// Composio graft → open sessions (Aurra QA F02): after a toolkit is grafted
// onto the agent, the session that asked for access (and the agent's other
// open sessions) must get the tool-router server + vault too, not only the
// sessions created afterwards.

import { describe, expect, it } from "vitest";
import type { AgentConfig } from "@open-managed-agents/shared";
import { createSqliteAgentService } from "@open-managed-agents/agents-store";
import { createSqliteSessionService } from "@open-managed-agents/sessions-store";
import { graftAgentSnapshot, refreshSessionsAfterGraft } from "../src/lib/session-graft-refresh";
import { bootstrapTestDb } from "./_helpers/bootstrap-test-db";

const TENANT = "tn_graft_refresh";
const ROUTER = "https://app.composio.dev/tool_router/v3/session/mcp";
const wiring = {
  server: { name: "composio", type: "url" as const, url: ROUTER },
  isComposioServer: (s: { url?: string }) => typeof s?.url === "string" && s.url.includes("composio.dev/tool_router"),
  vaultId: "vlt_apps",
  toolkits: ["gmail", "googlecalendar"],
};

describe("graftAgentSnapshot", () => {
  const base = {
    id: "agt_1",
    name: "QA Ops",
    model: "m",
    system: "slack prompt only this session has",
    mcp_servers: [{ name: "aurra", type: "url", url: "http://127.0.0.1:8790/mcp" }],
    metadata: { default_vault_ids: ["vlt_bot"], aurra: { bot_id: "b1" } },
  } as unknown as AgentConfig;

  it("adds the router, the vault and the toolkits, keeping per-session fields", () => {
    const next = graftAgentSnapshot(base, wiring)!;
    expect(next.system).toBe(base.system);
    expect(next.mcp_servers).toEqual([...base.mcp_servers!, wiring.server]);
    expect(next.metadata).toEqual({
      default_vault_ids: ["vlt_bot", "vlt_apps"],
      aurra: { bot_id: "b1" },
      composio_toolkits: ["gmail", "googlecalendar"],
    });
    expect(base.mcp_servers).toHaveLength(1); // input untouched
  });

  it("keeps an existing router (any Composio URL) and returns null when nothing changes", () => {
    const withRouter = {
      ...base,
      mcp_servers: [...base.mcp_servers!, { name: "composio", type: "url", url: "https://backend.composio.dev/tool_router/trs_x/mcp" }],
      metadata: { default_vault_ids: ["vlt_bot", "vlt_apps"], composio_toolkits: ["gmail", "googlecalendar"] },
    } as unknown as AgentConfig;
    expect(graftAgentSnapshot(withRouter, wiring)).toBeNull();
    const more = graftAgentSnapshot(withRouter, { ...wiring, toolkits: ["gmail", "googlecalendar", "slack"] })!;
    expect(more.mcp_servers).toHaveLength(2);
    expect((more.metadata as { composio_toolkits: string[] }).composio_toolkits).toEqual(["gmail", "googlecalendar", "slack"]);
  });
});

describe("refreshSessionsAfterGraft (SQLite sessions)", () => {
  it("refreshes the requesting session and the agent's other open sessions only", async () => {
    const { db, sql, cleanup } = await bootstrapTestDb();
    try {
      await sql
        .prepare(`INSERT INTO "tenant" (id, name, "createdAt", "updatedAt") VALUES (?, ?, ?, ?)`)
        .bind(TENANT, "Graft", Date.now(), Date.now())
        .run();
      const agents = createSqliteAgentService({ db });
      const sessions = createSqliteSessionService({ db });
      const mk = (name: string) =>
        agents.create({
          tenantId: TENANT,
          input: {
            name,
            model: "claude-haiku-4-5-20251001",
            mcp_servers: [{ name: "aurra", type: "url", url: "http://127.0.0.1:8790/mcp" }],
            metadata: { default_vault_ids: ["vlt_bot"] },
          } as never,
        });
      const agent = await mk("QA Ops");
      const other = await mk("Other bot");
      const open = async (a: AgentConfig, title: string) =>
        (await sessions.create({
          tenantId: TENANT,
          agentId: a.id,
          environmentId: "env_local",
          title,
          vaultIds: ["vlt_bot"],
          agentSnapshot: { ...a, system: `${title} enrichment` },
        })).session;

      const main = await open(agent, "main chat");
      const task = await open(agent, "task");
      const done = await open(agent, "finished task");
      await sessions.update({ tenantId: TENANT, sessionId: done.id, status: "terminated" });
      const archived = await open(agent, "archived");
      await sessions.archive({ tenantId: TENANT, sessionId: archived.id });
      const foreign = await open(other, "other bot chat");

      const changed = await refreshSessionsAfterGraft(sessions, {
        tenantId: TENANT,
        agentId: agent.id,
        sessionId: main.id,
        ...wiring,
      });
      expect(changed.sort()).toEqual([main.id, task.id].sort());

      for (const s of [main, task]) {
        const row = (await sessions.get({ tenantId: TENANT, sessionId: s.id }))!;
        expect(row.vault_ids).toEqual(["vlt_bot", "vlt_apps"]);
        expect(row.agent_snapshot?.mcp_servers?.map((m) => m.name)).toEqual(["aurra", "composio"]);
        expect(row.agent_snapshot?.system).toBe(`${s.title} enrichment`);
        expect((row.agent_snapshot?.metadata as { composio_toolkits?: string[] }).composio_toolkits).toEqual([
          "gmail",
          "googlecalendar",
        ]);
      }
      for (const s of [done, archived, foreign]) {
        const row = (await sessions.get({ tenantId: TENANT, sessionId: s.id }))!;
        expect(row.vault_ids).toEqual(["vlt_bot"]);
        expect(row.agent_snapshot?.mcp_servers?.map((m) => m.name)).toEqual(["aurra"]);
      }

      // Idempotent: a second graft (next toolkit already present) changes nothing.
      expect(
        await refreshSessionsAfterGraft(sessions, { tenantId: TENANT, agentId: agent.id, sessionId: main.id, ...wiring }),
      ).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("one failing session does not stop the rest", async () => {
    const row = (id: string) => ({
      id,
      agent_id: "agt_1",
      status: "idle",
      vault_ids: [],
      agent_snapshot: { id: "agt_1", mcp_servers: [] } as unknown as AgentConfig,
      archived_at: null,
    });
    const errors: string[] = [];
    const changed = await refreshSessionsAfterGraft(
      {
        get: async () => row("s1"),
        list: async () => [row("s1"), row("s2")],
        update: async ({ sessionId }) => {
          if (sessionId === "s1") throw new Error("db busy");
        },
      },
      { tenantId: "t", agentId: "agt_1", sessionId: "s1", ...wiring },
      (sid) => errors.push(sid),
    );
    expect(changed).toEqual(["s2"]);
    expect(errors).toEqual(["s1"]);
  });
});
