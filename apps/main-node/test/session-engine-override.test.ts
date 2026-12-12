// G6 per-session engine override + G19 `_oma.sdk_tools` wire + G23 ambient
// session metadata.
//
// `session.metadata.harness` runs one session on another engine. An SDK
// engine needs a bridged agent (or `allowed_harnesses`), the operator flag
// and the allowlist; a model under it must be one of that engine's models;
// a switch on an existing session is idle-only and applies next turn
// (the registry overlays it every turn via applySessionModelOverride).

import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { buildAgentRoutes, buildSessionRoutes } from "@open-managed-agents/http-routes";
import { createInMemorySessionService } from "@open-managed-agents/sessions-store/test-fakes";
import { createInMemoryAgentService } from "@open-managed-agents/agents-store/test-fakes";
import type { AgentConfig } from "@open-managed-agents/shared";
import {
  ambientSessionMetadata,
  applySessionModelOverride,
  checkSessionEngineOverride,
  harnessOverrideAllowed,
  isScheduledTurn,
  readSessionModelOverride,
} from "../src/lib/session-model-override";

const TENANT = "default";
const ON = { OMA_ENABLE_CLAUDE_AGENT_SDK: "1" };

function agent(over: Partial<AgentConfig> = {}): AgentConfig {
  return { id: "agent_1", name: "bot", model: "claude-opus-5-5", system: "", tools: [], ...over } as AgentConfig;
}

describe("harnessOverrideAllowed (agent rule)", () => {
  it("SDK engines only for bridged agents or an explicit list", () => {
    expect(harnessOverrideAllowed(agent(), "claude-agent-sdk")).toBe(false);
    expect(harnessOverrideAllowed(agent({ sdk_tools: "native" }), "claude-agent-sdk")).toBe(false);
    expect(harnessOverrideAllowed(agent({ sdk_tools: "bridged" }), "claude-agent-sdk")).toBe(true);
    expect(harnessOverrideAllowed(agent({ allowed_harnesses: ["claude-agent-sdk"] }), "claude-agent-sdk")).toBe(true);
    expect(harnessOverrideAllowed(agent({ sdk_tools: "bridged", allowed_harnesses: ["default"] }), "claude-agent-sdk")).toBe(false);
  });

  it("non-SDK engines and the agent's own harness are always fine (unless a list says otherwise)", () => {
    expect(harnessOverrideAllowed(agent(), "default")).toBe(true);
    expect(harnessOverrideAllowed(agent({ harness: "claude-agent-sdk" }), "claude-agent-sdk")).toBe(true);
    expect(harnessOverrideAllowed(agent({ harness: "claude-agent-sdk" }), "default")).toBe(true);
    expect(harnessOverrideAllowed(agent({ allowed_harnesses: ["claude-agent-sdk"] }), "pi")).toBe(false);
    expect(harnessOverrideAllowed(agent(), "acp")).toBe(false);
  });
});

describe("checkSessionEngineOverride (API gate)", () => {
  const bridged = agent({ sdk_tools: "bridged" });

  it("no harness → nothing to check", () => {
    expect(checkSessionEngineOverride({ tenantId: TENANT, agent: agent(), metadata: { model: "x" } }, {})).toBeNull();
  });

  it("native agent → refused", () => {
    expect(
      checkSessionEngineOverride({ tenantId: TENANT, agent: agent(), metadata: { harness: "claude-agent-sdk" } }, ON),
    ).toMatch(/sdk_tools "bridged"/);
  });

  it("engine switched off or agent not allowlisted → refused", () => {
    expect(checkSessionEngineOverride({ tenantId: TENANT, agent: bridged, metadata: { harness: "claude-agent-sdk" } }, {})).toMatch(
      /switched off/,
    );
    expect(
      checkSessionEngineOverride(
        { tenantId: TENANT, agent: bridged, metadata: { harness: "claude-agent-sdk" } },
        { ...ON, OMA_CLAUDE_ALLOWED_AGENTS: "default/agent_2" },
      ),
    ).toMatch(/not approved/);
    expect(
      checkSessionEngineOverride(
        { tenantId: TENANT, agent: bridged, metadata: { harness: "claude-agent-sdk" } },
        { ...ON, OMA_CLAUDE_ALLOWED_AGENTS: "default/*" },
      ),
    ).toBeNull();
  });

  it("a model under the engine must be one of its models", () => {
    expect(
      checkSessionEngineOverride(
        { tenantId: TENANT, agent: bridged, metadata: { harness: "claude-agent-sdk", model: "claude-sonnet-4-6" } },
        ON,
      ),
    ).toBeNull();
    expect(
      checkSessionEngineOverride(
        { tenantId: TENANT, agent: bridged, metadata: { harness: "claude-agent-sdk", model: "gpt-6.1-sol" } },
        ON,
      ),
    ).toMatch(/metadata.model must be one of/);
  });

  it("unknown engine names are refused; default is always fine", () => {
    expect(checkSessionEngineOverride({ tenantId: TENANT, agent: bridged, metadata: { harness: "acp" } }, ON)).toMatch(
      /must be one of/,
    );
    expect(checkSessionEngineOverride({ tenantId: TENANT, agent: agent(), metadata: { harness: "default" } }, {})).toBeNull();
  });
});

describe("applySessionModelOverride (turn overlay)", () => {
  const known = async (id: string) => id === "card-model";

  it("runs the session on the override engine for a bridged agent", async () => {
    const out = await applySessionModelOverride(agent({ sdk_tools: "bridged" }), { harness: "claude-agent-sdk" }, known, ON);
    expect(out.harness).toBe("claude-agent-sdk");
  });

  it("ignores an engine the agent no longer allows (snapshot changed under it)", async () => {
    const a = agent({ sdk_tools: "native" });
    expect(await applySessionModelOverride(a, { harness: "claude-agent-sdk" }, known, ON)).toBe(a);
  });

  it("pins a check-in to the default engine even when the agent runs an SDK", async () => {
    const out = await applySessionModelOverride(agent({ harness: "claude-agent-sdk" }), { harness: "default" }, known, ON);
    expect(out.harness).toBe("default");
    const viaEnv = await applySessionModelOverride(agent(), { harness: "default" }, known, {
      OMA_DEFAULT_HARNESS: "claude-agent-sdk",
    });
    expect(viaEnv.harness).toBe("default");
  });

  it("an engine model needs no card; a model outside the list is dropped", async () => {
    const a = agent({ sdk_tools: "bridged" });
    const ok = await applySessionModelOverride(a, { harness: "claude-agent-sdk", model: "claude-sonnet-4-6" }, known, ON);
    expect(ok).toMatchObject({ harness: "claude-agent-sdk", model: "claude-sonnet-4-6" });
    const bad = await applySessionModelOverride(a, { harness: "claude-agent-sdk", model: "card-model" }, known, ON);
    expect(bad).toMatchObject({ harness: "claude-agent-sdk", model: "claude-opus-5-5" });
  });

  it("isScheduledTurn: wakeup turns (sevt_wk_* or metadata.kind wakeup) only", () => {
    expect(isScheduledTurn({ id: "sevt_wk_row_123" })).toBe(true);
    expect(isScheduledTurn({ id: "sevt_x", metadata: { kind: "wakeup" } })).toBe(true);
    expect(isScheduledTurn({ id: "sevt_x", metadata: { kind: "chat" } })).toBe(false);
    expect(isScheduledTurn(undefined)).toBe(false);
  });

  it("no harness: a card-checked model override is unchanged", async () => {
    const a = agent({ harness: "claude-agent-sdk" });
    expect((await applySessionModelOverride(a, { model: "card-model" }, known, ON)).model).toBe("card-model");
    expect((await applySessionModelOverride(a, { model: "no-card-model" }, known, ON)).model).toBe("claude-opus-5-5");
    expect((await applySessionModelOverride(agent(), { model: "claude-sonnet-4-6" }, known, ON)).model).toBe("claude-opus-5-5");
    expect(readSessionModelOverride({ harness: "bogus" })).toEqual({});
  });

  // An agent already on the engine: the API accepts one of the engine's
  // models (no card needed), so the turn must apply it, not keep the agent's.
  it("an agent already on claude-agent-sdk takes that engine's models with no card, named or not", async () => {
    const a = agent({ harness: "claude-agent-sdk", model: "claude-sonnet-4-6", sdk_tools: "bridged" });
    const meta = { harness: "claude-agent-sdk", model: "claude-opus-5-5" };
    expect(checkSessionEngineOverride({ tenantId: TENANT, agent: a, metadata: meta }, ON)).toBeNull();
    expect(await applySessionModelOverride(a, meta, known, ON)).toMatchObject({
      harness: "claude-agent-sdk",
      model: "claude-opus-5-5",
    });
    expect((await applySessionModelOverride(a, { model: "claude-opus-5-5" }, known, ON)).model).toBe("claude-opus-5-5");
    // The engine by the server default (OMA_DEFAULT_HARNESS), the operator's list.
    const viaDefault = await applySessionModelOverride(
      agent({ model: "claude-sonnet-4-6" }),
      { model: "claude-haiku-9" },
      known,
      { ...ON, OMA_DEFAULT_HARNESS: "claude-agent-sdk", OMA_CLAUDE_SDK_MODELS: "claude-haiku-9" },
    );
    expect(viaDefault.model).toBe("claude-haiku-9");
    // Neither on the engine's list nor a card: dropped, the agent's own runs.
    expect((await applySessionModelOverride(a, { model: "gpt-6.1-sol" }, known, ON)).model).toBe("claude-sonnet-4-6");
  });
});

function sessionApp(env: Record<string, string>) {
  const { service: sessions } = createInMemorySessionService();
  const { service: agents } = createInMemoryAgentService();
  const app = new Hono<{ Variables: { tenant_id: string } }>();
  app.use("*", async (c, next) => {
    c.set("tenant_id", TENANT);
    await next();
  });
  app.route(
    "/v1/sessions",
    buildSessionRoutes({
      services: { sessions, agents } as never,
      router: { init: async () => {}, getFullStatus: async () => null, destroy: async () => {} } as never,
      loadEnvironment: async () => ({ id: "env_1", name: "env", config: { type: "cloud" } }) as never,
      checkSessionEngineOverride: async (input) => checkSessionEngineOverride(input, env),
    }),
  );
  const json = (method: string, path: string, body: unknown) =>
    app.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { app, sessions, agents, json };
}

describe("POST /v1/sessions and POST|PATCH /v1/sessions/:id with metadata.harness", () => {
  it("creates a session on the subscription engine for a bridged agent", async () => {
    const { agents, json, sessions } = sessionApp(ON);
    const a = await agents.create({ tenantId: TENANT, input: { name: "b", model: "claude-opus-5-5", sdk_tools: "bridged" } });
    const res = await json("POST", "/v1/sessions", {
      agent: a.id,
      environment_id: "env_1",
      metadata: { harness: "claude-agent-sdk", model: "claude-sonnet-4-6" },
    });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    expect((await sessions.get({ tenantId: TENANT, sessionId: id }))?.metadata).toMatchObject({ harness: "claude-agent-sdk" });
  });

  it("400 for a native agent, an unknown model, or a malformed harness", async () => {
    const { agents, json } = sessionApp(ON);
    const native = await agents.create({ tenantId: TENANT, input: { name: "n", model: "claude-opus-5-5" } });
    const bridged = await agents.create({ tenantId: TENANT, input: { name: "b", model: "claude-opus-5-5", sdk_tools: "bridged" } });
    const post = (agentId: string, metadata: unknown) => json("POST", "/v1/sessions", { agent: agentId, environment_id: "env_1", metadata });
    expect((await post(native.id, { harness: "claude-agent-sdk" })).status).toBe(400);
    expect((await post(bridged.id, { harness: "claude-agent-sdk", model: "gpt-6.1-sol" })).status).toBe(400);
    expect((await post(bridged.id, { harness: "Claude SDK!" })).status).toBe(400);
  });

  it("400 when the engine is switched off on this server", async () => {
    const { agents, json } = sessionApp({});
    const bridged = await agents.create({ tenantId: TENANT, input: { name: "b", model: "claude-opus-5-5", sdk_tools: "bridged" } });
    const res = await json("POST", "/v1/sessions", { agent: bridged.id, environment_id: "env_1", metadata: { harness: "claude-agent-sdk" } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/switched off/);
  });

  it("switching an existing session: idle only, checked against its snapshot, PATCH or POST", async () => {
    const { agents, json, sessions } = sessionApp(ON);
    const bridged = await agents.create({ tenantId: TENANT, input: { name: "b", model: "claude-opus-5-5", sdk_tools: "bridged" } });
    const created = await json("POST", "/v1/sessions", { agent: bridged.id, environment_id: "env_1" });
    const id = ((await created.json()) as { id: string }).id;

    await sessions.update({ tenantId: TENANT, sessionId: id, status: "running" });
    const busy = await json("PATCH", `/v1/sessions/${id}`, { metadata: { harness: "claude-agent-sdk" } });
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { code: string }).code).toBe("session_busy");
    // A title-only or plain-metadata write while busy is unaffected.
    expect((await json("PATCH", `/v1/sessions/${id}`, { title: "t", metadata: { tag: "x" } })).status).toBe(200);

    await sessions.update({ tenantId: TENANT, sessionId: id, status: "idle" });
    const ok = await json("PATCH", `/v1/sessions/${id}`, { metadata: { harness: "claude-agent-sdk" } });
    expect(ok.status).toBe(200);
    expect((await sessions.get({ tenantId: TENANT, sessionId: id }))?.metadata).toMatchObject({ harness: "claude-agent-sdk" });

    // A model change under the override is checked against the engine.
    expect((await json("POST", `/v1/sessions/${id}`, { metadata: { model: "gpt-6.1-sol" } })).status).toBe(400);
    expect((await json("POST", `/v1/sessions/${id}`, { metadata: { model: "claude-sonnet-4-6" } })).status).toBe(200);

    // Clearing the override goes back to the agent's engine.
    expect((await json("PATCH", `/v1/sessions/${id}`, { metadata: { harness: null } })).status).toBe(200);
    expect((await sessions.get({ tenantId: TENANT, sessionId: id }))?.metadata?.harness).toBeUndefined();
  });

  it("engine-owned _oma_* keys: never taken from a caller, and the vendor session is cleared on a switch", async () => {
    const { agents, json, sessions } = sessionApp(ON);
    const bridged = await agents.create({ tenantId: TENANT, input: { name: "b", model: "claude-opus-5-5", sdk_tools: "bridged" } });
    const stolen = { harness: "claude-agent-sdk", session_id: "11111111-2222-3333-4444-555555555555" };
    const created = await json("POST", "/v1/sessions", {
      agent: bridged.id,
      environment_id: "env_1",
      metadata: { harness: "claude-agent-sdk", _oma_vendor_session: stolen, tag: "x" },
    });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;
    const meta = async () => (await sessions.get({ tenantId: TENANT, sessionId: id }))?.metadata ?? {};
    expect(await meta()).not.toHaveProperty("_oma_vendor_session");
    expect(await meta()).toMatchObject({ tag: "x" });

    // The harness wrote its own id (service-level, not the API).
    await sessions.update({ tenantId: TENANT, sessionId: id, metadata: { _oma_vendor_session: stolen } });
    // A caller echoing the whole blob back can't set or change it.
    await json("PATCH", `/v1/sessions/${id}`, { metadata: { _oma_vendor_session: { ...stolen, session_id: "x".repeat(36) } } });
    expect((await meta())._oma_vendor_session).toEqual(stolen);
    // A plain metadata write (no engine change) keeps it.
    await json("PATCH", `/v1/sessions/${id}`, { metadata: { harness: "claude-agent-sdk", tag: "y" } });
    expect((await meta())._oma_vendor_session).toEqual(stolen);
    // An engine switch drops it: the next subscription turn starts fresh from the log.
    expect((await json("PATCH", `/v1/sessions/${id}`, { metadata: { harness: "default" } })).status).toBe(200);
    expect(await meta()).not.toHaveProperty("_oma_vendor_session");
  });

  it("refuses a switch for a session whose snapshot is native", async () => {
    const { agents, json } = sessionApp(ON);
    const native = await agents.create({ tenantId: TENANT, input: { name: "n", model: "claude-opus-5-5" } });
    const created = await json("POST", "/v1/sessions", { agent: native.id, environment_id: "env_1" });
    const id = ((await created.json()) as { id: string }).id;
    expect((await json("PATCH", `/v1/sessions/${id}`, { metadata: { harness: "claude-agent-sdk" } })).status).toBe(400);
  });

  it("without the hook (CF), metadata.harness stays plain metadata", async () => {
    const { service: sessions } = createInMemorySessionService();
    const { service: agents } = createInMemoryAgentService();
    const app = new Hono<{ Variables: { tenant_id: string } }>();
    app.use("*", async (c, next) => {
      c.set("tenant_id", TENANT);
      await next();
    });
    app.route(
      "/v1/sessions",
      buildSessionRoutes({
        services: { sessions, agents } as never,
        router: { init: async () => {}, getFullStatus: async () => null } as never,
        loadEnvironment: async () => ({ id: "env_1", name: "env", config: { type: "cloud" } }) as never,
      }),
    );
    const native = await agents.create({ tenantId: TENANT, input: { name: "n", model: "claude-opus-5-5" } });
    const res = await app.request("/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: native.id, environment_id: "env_1", metadata: { harness: "claude-agent-sdk" } }),
    });
    expect(res.status).toBe(201);
  });
});

describe("G19 wire: _oma.sdk_tools / allowed_harnesses round-trip", () => {
  function agentsApp(onAgentUpdated?: Parameters<typeof buildAgentRoutes>[0]["onAgentUpdated"]) {
    const { service: agents } = createInMemoryAgentService();
    const app = new Hono<{ Variables: { tenant_id: string } }>();
    app.use("*", async (c, next) => {
      c.set("tenant_id", TENANT);
      await next();
    });
    app.route("/v1/agents", buildAgentRoutes({ services: { agents } as never, onAgentUpdated }));
    const json = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    return { agents, json };
  }

  it("create → get → update → clear", async () => {
    const { json } = agentsApp();
    const created = await json("POST", "/v1/agents", {
      name: "bot",
      model: "claude-opus-5-5",
      _oma: { sdk_tools: "bridged", allowed_harnesses: ["default", "claude-agent-sdk"] },
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { id: string; _oma: Record<string, unknown>; sdk_tools?: unknown };
    expect(body._oma).toMatchObject({ sdk_tools: "bridged", allowed_harnesses: ["default", "claude-agent-sdk"] });
    // OMA-only: never at the top level of the AMA shape.
    expect(body.sdk_tools).toBeUndefined();

    const got = (await (await json("GET", `/v1/agents/${body.id}`)).json()) as { _oma: Record<string, unknown> };
    expect(got._oma.sdk_tools).toBe("bridged");

    const updated = await json("POST", `/v1/agents/${body.id}`, { _oma: { sdk_tools: "native" } });
    expect(((await updated.json()) as { _oma: Record<string, unknown> })._oma.sdk_tools).toBe("native");

    const cleared = await json("POST", `/v1/agents/${body.id}`, { _oma: { sdk_tools: null, allowed_harnesses: null } });
    const oma = ((await cleared.json()) as { _oma?: Record<string, unknown> })._oma ?? {};
    expect(oma.sdk_tools).toBeUndefined();
    expect(oma.allowed_harnesses).toBeUndefined();
  });

  it("validates the values", async () => {
    const { json } = agentsApp();
    expect((await json("POST", "/v1/agents", { name: "a", model: "m", _oma: { sdk_tools: "both" } })).status).toBe(400);
    expect((await json("POST", "/v1/agents", { name: "b", model: "m", _oma: { allowed_harnesses: "claude-agent-sdk" } })).status).toBe(400);
  });

  it("an update hands before/after to the host (only when something changed)", async () => {
    const seen: Array<{ before?: string; after?: string }> = [];
    const { json } = agentsApp(async ({ before, after }) => {
      seen.push({ before: before.sdk_tools, after: after.sdk_tools });
    });
    const created = (await (await json("POST", "/v1/agents", { name: "bot", model: "m" })).json()) as { id: string };
    await json("POST", `/v1/agents/${created.id}`, { _oma: { sdk_tools: "bridged" } });
    await json("POST", `/v1/agents/${created.id}`, { _oma: { sdk_tools: "bridged" } });
    expect(seen).toEqual([{ before: undefined, after: "bridged" }]);
  });
});

describe("G23: ambient rules can pin their sessions' engine", () => {
  it("takes harness/model from trigger.config.session_metadata only", () => {
    expect(ambientSessionMetadata({ cron: "* * * * *" })).toEqual({});
    expect(ambientSessionMetadata({ session_metadata: { harness: "default", model: " claude-sonnet-4-6 ", other: 1 } })).toEqual({
      harness: "default",
      model: "claude-sonnet-4-6",
    });
    expect(ambientSessionMetadata({ session_metadata: { harness: "bogus" } })).toEqual({});
    expect(ambientSessionMetadata({ session_metadata: "default" })).toEqual({});
  });
});

describe("G23: the dispatcher passes a rule's session_metadata into sessions.create", () => {
  it("check-in session carries harness, alongside metadata.ambient", async () => {
    const { NodeAmbientDispatcher } = await import("../src/lib/node-ambient-dispatch");
    const { createInMemoryAmbientRuleService } = await import("@open-managed-agents/agents-store/test-fakes");
    const T0 = Date.parse("2026-07-02T09:00:00.000Z");
    const { service: ambientRules } = createInMemoryAmbientRuleService({ clock: { nowMs: () => T0 } });
    const created: Array<{ metadata?: Record<string, unknown> }> = [];
    const dispatcher = new NodeAmbientDispatcher({
      ambientRules,
      agents: { get: async ({ agentId }: { agentId: string }) => ({ id: agentId, name: "a", archived_at: null }) } as never,
      sessions: {
        create: async (input: { metadata?: Record<string, unknown> }) => {
          created.push(input);
          return { session: { id: `sess_${created.length}` }, resources: [] };
        },
      } as never,
      appendUserEvent: async () => {},
      resolveEnvironment: async () => null,
      now: () => T0,
    });
    for (const [name, config] of [
      ["Check-in", { cron: "0 9 * * *", timezone: "UTC", session_metadata: { harness: "default", model: "claude-sonnet-4-6" } }],
      ["Plain", { cron: "0 9 * * *", timezone: "UTC" }],
    ] as const) {
      await ambientRules.create({
        tenantId: TENANT,
        agentId: "agent_1",
        input: { name, trigger: { source: "schedule", config }, wake_mode: "decide", next_wake_at: new Date(T0).toISOString() },
      });
    }
    expect(await dispatcher.dispatchDue()).toBe(2);
    const byHarness = created.map((c) => c.metadata?.harness ?? null).sort();
    expect(byHarness).toEqual(["default", null]);
    const pinned = created.find((c) => c.metadata?.harness === "default")!;
    expect(pinned.metadata).toMatchObject({ harness: "default", model: "claude-sonnet-4-6", ambient: { rule_name: "Check-in" } });
  });
});
