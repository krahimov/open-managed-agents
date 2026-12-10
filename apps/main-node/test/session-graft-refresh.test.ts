// Composio graft → open sessions (Aurra QA F02): after a toolkit is grafted
// onto the agent, the session that asked for access (and the agent's other
// open sessions) must get the tool-router server + vault too, not only the
// sessions created afterwards.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OmaDb } from "@open-managed-agents/db-schema";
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

  it("two concurrent grafts adding different vaults / toolkits both land", async () => {
    const { db, cleanup } = await bootstrapTestDb();
    try {
      const sessions = createSqliteSessionService({ db });
      const s = (await sessions.create({
        tenantId: TENANT,
        agentId: "agt_race",
        environmentId: "env_local",
        vaultIds: ["vlt_bot"],
        agentSnapshot: { id: "agt_race", mcp_servers: [], metadata: {} } as unknown as AgentConfig,
      })).session;
      const graft = (vaultId: string, toolkits: string[]) =>
        refreshSessionsAfterGraft(sessions, {
          tenantId: TENANT,
          agentId: "agt_race",
          sessionId: s.id,
          ...wiring,
          vaultId,
          toolkits,
        });
      // Interleaved on purpose: both read the row before either writes.
      const [a, b] = await Promise.all([graft("vlt_gmail", ["gmail"]), graft("vlt_slack", ["slack"])]);
      expect(a).toEqual([s.id]);
      expect(b).toEqual([s.id]);
      const row = (await sessions.get({ tenantId: TENANT, sessionId: s.id }))!;
      expect([...row.vault_ids!].sort()).toEqual(["vlt_bot", "vlt_gmail", "vlt_slack"]);
      const meta = row.agent_snapshot!.metadata as { composio_toolkits: string[]; default_vault_ids: string[] };
      expect([...meta.composio_toolkits].sort()).toEqual(["gmail", "slack"]);
      expect([...meta.default_vault_ids].sort()).toEqual(["vlt_gmail", "vlt_slack"]);
      expect(row.agent_snapshot!.mcp_servers).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it("a write between read and swap is merged, not overwritten (compare-and-swap retry)", async () => {
    const { db, drz, cleanup } = await bootstrapTestDb();
    try {
      const sessions = createSqliteSessionService({ db });
      const s = (await sessions.create({
        tenantId: TENANT,
        agentId: "agt_cas",
        environmentId: "env_local",
        vaultIds: ["vlt_bot"],
        agentSnapshot: { id: "agt_cas", mcp_servers: [], metadata: {} } as unknown as AgentConfig,
      })).session;
      let calls = 0;
      const result = await sessions.mergeOpenConfig({
        tenantId: TENANT,
        sessionId: s.id,
        merge: (row) => {
          calls++;
          // Another writer lands after this read, before the swap.
          if (calls === 1) {
            drz.$client
              .prepare(`UPDATE sessions SET vault_ids = ? WHERE id = ?`)
              .run(JSON.stringify(["vlt_bot", "vlt_other"]), s.id);
          }
          return { vaultIds: [...(row.vault_ids ?? []), "vlt_apps"] };
        },
      });
      expect(calls).toBe(2);
      expect(result.outcome).toBe("updated");
      const row = (await sessions.get({ tenantId: TENANT, sessionId: s.id }))!;
      expect(row.vault_ids).toEqual(["vlt_bot", "vlt_other", "vlt_apps"]);
    } finally {
      cleanup();
    }
  });

  it("a session terminated between read and swap is left alone", async () => {
    const { db, drz, cleanup } = await bootstrapTestDb();
    try {
      const sessions = createSqliteSessionService({ db });
      const s = (await sessions.create({
        tenantId: TENANT,
        agentId: "agt_close",
        environmentId: "env_local",
        vaultIds: ["vlt_bot"],
        agentSnapshot: { id: "agt_close", mcp_servers: [], metadata: {} } as unknown as AgentConfig,
      })).session;
      const result = await sessions.mergeOpenConfig({
        tenantId: TENANT,
        sessionId: s.id,
        merge: (row) => {
          drz.$client.prepare(`UPDATE sessions SET terminated_at = ? WHERE id = ?`).run(Date.now(), s.id);
          return { vaultIds: [...(row.vault_ids ?? []), "vlt_apps"] };
        },
      });
      expect(result.outcome).toBe("closed");
      expect((await sessions.get({ tenantId: TENANT, sessionId: s.id }))!.vault_ids).toEqual(["vlt_bot"]);
    } finally {
      cleanup();
    }
  });

  it("walks every page: an older open session behind 200+ newer ones is refreshed", async () => {
    const { db, drz, cleanup } = await bootstrapTestDb();
    try {
      const sessions = createSqliteSessionService({ db });
      const AGENT = "agt_many";
      const mk = async (title: string, createdAt: number) => {
        const s = (await sessions.create({
          tenantId: TENANT,
          agentId: AGENT,
          environmentId: "env_local",
          title,
          vaultIds: ["vlt_bot"],
          agentSnapshot: { id: AGENT, mcp_servers: [], metadata: {} } as unknown as AgentConfig,
        })).session;
        // Deterministic created_at order (the list is newest first).
        drz.$client.prepare(`UPDATE sessions SET created_at = ? WHERE id = ?`).run(createdAt, s.id);
        return s;
      };
      const oldest = await mk("oldest open", 1_000);
      const newerOpen = [];
      for (let i = 0; i < 230; i++) newerOpen.push(await mk(`open ${i}`, 10_000 + i));
      const newerTerminated = [];
      for (let i = 0; i < 60; i++) {
        const t = await mk(`terminated ${i}`, 50_000 + i);
        await sessions.update({ tenantId: TENANT, sessionId: t.id, status: "terminated" });
        newerTerminated.push(t);
      }
      const requesting = newerOpen[newerOpen.length - 1]!;

      const changed = await refreshSessionsAfterGraft(sessions, {
        tenantId: TENANT,
        agentId: AGENT,
        sessionId: requesting.id,
        ...wiring,
      });
      expect(changed).toHaveLength(231);
      expect(changed).toContain(oldest.id);
      expect((await sessions.get({ tenantId: TENANT, sessionId: oldest.id }))!.vault_ids).toEqual(["vlt_bot", "vlt_apps"]);
      for (const t of newerTerminated) expect(changed).not.toContain(t.id);

      // Terminated sessions are filtered in the query, not after the page.
      const firstPage = await sessions.listPage({
        tenantId: TENANT,
        agentId: AGENT,
        excludeTerminated: true,
        limit: 200,
      });
      expect(firstPage.items).toHaveLength(200);
      expect(firstPage.items.every((r) => r.status !== "terminated")).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("one failing session does not stop the rest", async () => {
    const row = (id: string) => ({
      id,
      agent_id: "agt_1",
      vault_ids: [],
      agent_snapshot: { id: "agt_1", mcp_servers: [] } as unknown as AgentConfig,
    });
    const errors: string[] = [];
    const changed = await refreshSessionsAfterGraft(
      {
        listPage: async () => ({ items: [row("s1"), row("s2")] }),
        mergeOpenConfig: async ({ sessionId, merge }) => {
          if (sessionId === "s1") throw new Error("db busy");
          return { outcome: merge(row(sessionId)) ? "updated" : "unchanged" };
        },
      },
      { tenantId: "t", agentId: "agt_1", sessionId: "s1", ...wiring },
      (sid) => errors.push(sid),
    );
    expect(changed).toEqual(["s2"]);
    expect(errors).toEqual(["s1"]);
  });

  it("a failing list still refreshes the requesting session", async () => {
    const errors: string[] = [];
    const changed = await refreshSessionsAfterGraft(
      {
        listPage: async () => {
          throw new Error("list down");
        },
        mergeOpenConfig: async () => ({ outcome: "updated" }),
      },
      { tenantId: "t", agentId: "agt_1", sessionId: "s1", ...wiring },
      (sid) => errors.push(sid),
    );
    expect(changed).toEqual(["s1"]);
    expect(errors).toEqual(["s1"]);
  });
});

// Same convention as sandbox-sweeper.test.ts: skipped unless PG_TEST_URL
// points at a throwaway Postgres. The compare-and-swap is a conditional
// UPDATE … RETURNING on the TEXT columns, so it must hold on postgres-js too.
const PG_URL = process.env.PG_TEST_URL ?? "";
const pgEnabled = PG_URL.startsWith("postgres://") || PG_URL.startsWith("postgresql://");

(pgEnabled ? describe : describe.skip)("refreshSessionsAfterGraft — postgres", () => {
  const tenant = `graft-${Date.now()}`;
  let client: { end: () => Promise<void>; unsafe: (q: string, args?: unknown[]) => Promise<unknown> };
  let db: OmaDb;

  beforeAll(async () => {
    const { drizzle } = await import("drizzle-orm/postgres-js");
    const postgres = ((await import("postgres" as string)) as { default: (dsn: string, opts?: unknown) => unknown }).default;
    client = postgres(PG_URL, {
      max: 4,
      onnotice: () => {},
      types: { bigint: { to: 20, from: [20], serialize: (x: number) => String(x), parse: (x: string) => Number(x) } },
    }) as typeof client;
    db = drizzle(client as never) as unknown as OmaDb;
    await client.unsafe(`CREATE TABLE IF NOT EXISTS "sessions" ("id" text PRIMARY KEY NOT NULL, "tenant_id" text NOT NULL, "agent_id" text, "environment_id" text, "status" text NOT NULL, "title" text, "vault_ids" text, "agent_snapshot" text, "environment_snapshot" text, "metadata" text, "turn_id" text, "turn_started_at" bigint, "created_at" bigint NOT NULL, "updated_at" bigint, "archived_at" bigint, "terminated_at" bigint)`);
    await client.unsafe(`CREATE TABLE IF NOT EXISTS "session_resources" ("id" text PRIMARY KEY NOT NULL, "session_id" text NOT NULL, "type" text NOT NULL, "config" text NOT NULL, "created_at" bigint NOT NULL)`);
  });

  afterAll(async () => {
    if (!client) return;
    await client.unsafe(`DELETE FROM sessions WHERE tenant_id = $1`, [tenant]);
    await client.end();
  });

  it("ten concurrent grafts on one session all land", async () => {
    const sessions = createSqliteSessionService({ db });
    const s = (await sessions.create({
      tenantId: tenant,
      agentId: "agt_pg",
      environmentId: "env_local",
      vaultIds: ["vlt_bot"],
      agentSnapshot: { id: "agt_pg", mcp_servers: [], metadata: {} } as unknown as AgentConfig,
    })).session;
    const n = 10;
    const errors: string[] = [];
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        refreshSessionsAfterGraft(sessions, {
          tenantId: tenant,
          agentId: "agt_pg",
          sessionId: s.id,
          ...wiring,
          vaultId: `vlt_${i}`,
          toolkits: [`kit_${i}`],
        }, (_sid, err) => errors.push(String(err))),
      ),
    );
    expect(errors).toEqual([]);
    for (const r of results) expect(r).toEqual([s.id]);
    const row = (await sessions.get({ tenantId: tenant, sessionId: s.id }))!;
    expect(row.vault_ids).toHaveLength(n + 1);
    const meta = row.agent_snapshot!.metadata as { composio_toolkits: string[] };
    expect(new Set(meta.composio_toolkits)).toEqual(new Set(Array.from({ length: n }, (_, i) => `kit_${i}`)));
  });

  it("walks every page past the newest 200", async () => {
    const sessions = createSqliteSessionService({ db });
    const ids: string[] = [];
    for (let i = 0; i < 205; i++) {
      const s = (await sessions.create({
        tenantId: tenant,
        agentId: "agt_pg_many",
        environmentId: "env_local",
        vaultIds: [],
        agentSnapshot: { id: "agt_pg_many", mcp_servers: [], metadata: {} } as unknown as AgentConfig,
      })).session;
      await client.unsafe(`UPDATE sessions SET created_at = $1 WHERE id = $2`, [1_000 + i, s.id]);
      ids.push(s.id);
    }
    const changed = await refreshSessionsAfterGraft(sessions, {
      tenantId: tenant,
      agentId: "agt_pg_many",
      sessionId: ids[ids.length - 1]!,
      ...wiring,
    });
    expect(changed).toHaveLength(205);
    expect(changed).toContain(ids[0]);
  });
});
