// G22: refreshOpenSessionSnapshots carries agent changes into OPEN
// sessions. Skills are unioned, `_oma` keys merged per key, the prompt
// swapped only where the snapshot still starts with its base (enrichments
// such as the Slack signal protocol stay), the pinned policy is never
// touched, closed sessions are left alone and one failing session does not
// stop the rest. Also covers the agent-update hook policy and
// POST /v1/agents/:id/refresh-sessions.

import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { buildAgentRoutes } from "@open-managed-agents/http-routes";
import { createInMemorySessionService } from "@open-managed-agents/sessions-store/test-fakes";
import { createInMemoryAgentService } from "@open-managed-agents/agents-store/test-fakes";
import type { AgentConfig } from "@open-managed-agents/shared";
import {
  autoRefreshKeys,
  refreshAgentSnapshot,
  refreshOpenSessionSnapshots,
  systemByVersion,
} from "../src/lib/session-refresh";

const TENANT = "default";
const SLACK = "\n\n## Slack signal protocol\nReply with the slack tools.";

function cfg(over: Partial<AgentConfig> = {}): AgentConfig {
  return { id: "agent_1", name: "bot", model: "m", system: "persona v1", tools: [], version: 1, ...over } as AgentConfig;
}

describe("refreshAgentSnapshot", () => {
  it("unions skills, taking the agent's version for refs both have", () => {
    const snap = cfg({ skills: [{ skill_id: "s1", type: "custom", version: "1" }, { skill_id: "local", type: "custom" }] });
    const live = cfg({ skills: [{ skill_id: "s1", type: "custom", version: "2" }, { skill_id: "s2", type: "custom" }] });
    const out = refreshAgentSnapshot(snap, live, { fields: ["skills"] }).snapshot!;
    expect(out.skills).toEqual([
      { skill_id: "s1", type: "custom", version: "2" },
      { skill_id: "local", type: "custom" },
      { skill_id: "s2", type: "custom" },
    ]);
    const detached = refreshAgentSnapshot(snap, live, { fields: ["skills"], detachSkills: ["local"] }).snapshot!;
    expect(detached.skills!.map((s) => s.skill_id)).toEqual(["s1", "s2"]);
  });

  it("merges _oma keys per key and removes keys the agent dropped", () => {
    const snap = cfg({ harness: "default", reasoning_level: "high" });
    const live = cfg({ sdk_tools: "bridged", reasoning_level: "high" });
    const out = refreshAgentSnapshot(snap, live, { fields: ["oma"] }).snapshot!;
    expect(out.sdk_tools).toBe("bridged");
    expect("harness" in out).toBe(false);
    // Only the asked keys.
    const only = refreshAgentSnapshot(snap, live, { fields: ["oma"], omaKeys: ["sdk_tools"] }).snapshot!;
    expect(only.harness).toBe("default");
    expect(only.sdk_tools).toBe("bridged");
  });

  it("swaps only the persona prefix of the prompt and keeps enrichments", () => {
    const snap = cfg({ system: "persona v1" + SLACK, version: 1 });
    const live = cfg({ system: "persona v2", version: 3 });
    const base = systemByVersion(live, [{ version: 1, snapshot: cfg({ system: "persona v1" }) }]);
    const out = refreshAgentSnapshot(snap, live, { fields: ["system"], baseSystem: base });
    expect(out.snapshot!.system).toBe("persona v2" + SLACK);
    expect(out.snapshot!.version).toBe(3);
    expect(out.systemSkipped).toBe(false);
  });

  it("leaves a prompt that does not start with its base alone", () => {
    const snap = cfg({ system: "something else entirely", version: 1 });
    const live = cfg({ system: "persona v2", version: 2 });
    const out = refreshAgentSnapshot(snap, live, {
      fields: ["system"],
      baseSystem: systemByVersion(live, [{ version: 1, snapshot: cfg({ system: "persona v1" }) }]),
    });
    expect(out.snapshot).toBeNull();
    expect(out.systemSkipped).toBe(true);
  });

  it("never touches the pinned policy, servers or metadata; null when nothing changes", () => {
    const policy = { grant_id: "g", grant_version: 1, rules: [] } as never;
    const snap = cfg({ effective_policy: policy, mcp_servers: [{ name: "x", type: "url", url: "https://x" }], metadata: { a: 1 } });
    const live = cfg({ sdk_tools: "bridged", mcp_servers: [], metadata: { b: 2 } });
    const out = refreshAgentSnapshot(snap, live, { fields: ["oma", "skills"] }).snapshot!;
    expect(out.effective_policy).toBe(policy);
    expect(out.mcp_servers).toEqual(snap.mcp_servers);
    expect(out.metadata).toEqual({ a: 1 });
    expect(refreshAgentSnapshot(out, live, { fields: ["oma", "skills"] }).snapshot).toBeNull();
  });
});

describe("refreshOpenSessionSnapshots", () => {
  async function seed() {
    const { service: sessions } = createInMemorySessionService();
    const make = async (agentSnapshot: AgentConfig, agentId = "agent_1") =>
      (await sessions.create({ tenantId: TENANT, agentId, environmentId: "env_1", agentSnapshot })).session;
    return { sessions, make };
  }

  it("refreshes every open session of the agent and skips closed and foreign ones", async () => {
    const { sessions, make } = await seed();
    const open1 = await make(cfg({ system: "persona v1" + SLACK }));
    const open2 = await make(cfg());
    const closed = await make(cfg());
    await sessions.archive({ tenantId: TENANT, sessionId: closed.id });
    const other = await make(cfg({ id: "agent_2" }), "agent_2");

    const live = cfg({ sdk_tools: "bridged", system: "persona v2", version: 2 });
    const report = await refreshOpenSessionSnapshots(sessions, {
      tenantId: TENANT,
      agentId: "agent_1",
      live,
      fields: ["oma", "system"],
      baseSystem: systemByVersion(live, [{ version: 1, snapshot: cfg() }]),
    });
    expect(report.complete).toBe(true);
    expect(report.refreshed.sort()).toEqual([open1.id, open2.id].sort());
    const s1 = await sessions.get({ tenantId: TENANT, sessionId: open1.id });
    expect(s1?.agent_snapshot).toMatchObject({ sdk_tools: "bridged", system: "persona v2" + SLACK });
    expect((await sessions.get({ tenantId: TENANT, sessionId: closed.id }))?.agent_snapshot?.sdk_tools).toBeUndefined();
    expect((await sessions.get({ tenantId: TENANT, sessionId: other.id }))?.agent_snapshot?.sdk_tools).toBeUndefined();
  });

  it("one failing session does not stop the others", async () => {
    const { sessions, make } = await seed();
    const a = await make(cfg());
    const b = await make(cfg());
    const flaky = {
      listPage: sessions.listPage.bind(sessions),
      mergeOpenConfig: async (opts: Parameters<typeof sessions.mergeOpenConfig>[0]) => {
        if (opts.sessionId === a.id) throw new Error("db hiccup");
        return sessions.mergeOpenConfig(opts);
      },
    };
    const errors: string[] = [];
    const report = await refreshOpenSessionSnapshots(
      flaky as never,
      { tenantId: TENANT, agentId: "agent_1", live: cfg({ sdk_tools: "bridged" }), fields: ["oma"] },
      (sid) => errors.push(sid),
    );
    expect(report.refreshed).toEqual([b.id]);
    expect(report.failed).toEqual([{ session_id: a.id, error: "db hiccup" }]);
    expect(report.complete).toBe(false);
    expect(errors).toEqual([a.id]);
  });
});

describe("autoRefreshKeys (agent update → open sessions)", () => {
  it("engine keys only; harness only for bridged agents", () => {
    expect(autoRefreshKeys(cfg(), cfg({ sdk_tools: "bridged" }))).toEqual(["sdk_tools"]);
    expect(autoRefreshKeys(cfg(), cfg({ allowed_harnesses: ["default"] }))).toEqual(["allowed_harnesses"]);
    expect(autoRefreshKeys(cfg({ sdk_tools: "bridged" }), cfg({ sdk_tools: "bridged", harness: "claude-agent-sdk" }))).toEqual([
      "harness",
    ]);
    // A console agent switching engines keeps today's behaviour.
    expect(autoRefreshKeys(cfg(), cfg({ harness: "claude-agent-sdk" }))).toEqual([]);
    expect(autoRefreshKeys(cfg(), cfg({ system: "new" }))).toEqual([]);
  });
});

describe("POST /v1/agents/:id/refresh-sessions", () => {
  it("is 404 without the host hook and forwards the parsed body with it", async () => {
    const { service: agents } = createInMemoryAgentService();
    const a = await agents.create({ tenantId: TENANT, input: { name: "bot", model: "m" } });
    const calls: unknown[] = [];
    const mk = (withHook: boolean) => {
      const app = new Hono<{ Variables: { tenant_id: string } }>();
      app.use("*", async (c, next) => {
        c.set("tenant_id", TENANT);
        await next();
      });
      app.route(
        "/v1/agents",
        buildAgentRoutes({
          services: { agents } as never,
          ...(withHook
            ? {
                refreshOpenSessions: async (input) => {
                  calls.push({ fields: input.fields, omaKeys: input.omaKeys, agent: input.agent.id });
                  return input.fields?.includes("nope") ? { error: "bad field" } : { refreshed: ["sess_1"] };
                },
              }
            : {}),
        }),
      );
      return app;
    };
    const post = (app: Hono<never>, id: string, body?: unknown) =>
      app.request(`/v1/agents/${id}/refresh-sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    expect((await post(mk(false) as never, a.id)).status).toBe(404);
    const app = mk(true) as never;
    const ok = await post(app, a.id, { fields: ["oma"], oma_keys: ["sdk_tools"] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ refreshed: ["sess_1"] });
    expect(calls).toEqual([{ fields: ["oma"], omaKeys: ["sdk_tools"], agent: a.id }]);
    expect((await post(app, a.id)).status).toBe(200);
    expect((await post(app, a.id, { fields: ["nope"] })).status).toBe(400);
    expect((await post(app, a.id, { fields: "oma" })).status).toBe(400);
    expect((await post(app, "agent_missing", {})).status).toBe(404);
  });
});
