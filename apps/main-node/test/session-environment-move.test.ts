// POST /v1/sessions/:id {environment_id}: an idle session moves to another
// environment (e.g. an existing chat adopting its agent's new computer). The
// row's environment and snapshot change, the realized sandbox is released
// (streams stay open), and busy / closed sessions or unknown environments
// are refused.
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { buildSessionRoutes } from "@open-managed-agents/http-routes";
import { createInMemorySessionService } from "@open-managed-agents/sessions-store/test-fakes";
import type { EnvironmentConfig } from "@open-managed-agents/shared";

const TENANT = "tnt_env_move";

const ENVS: Record<string, EnvironmentConfig> = {
  env_plain: { id: "env_plain", name: "plain", config: { type: "cloud", sandbox: { provider: "subprocess" } } } as never,
  env_computer: {
    id: "env_computer",
    name: "computer",
    config: { type: "cloud", sandbox: { provider: "daytona", scope: "agent", browser: true } },
  } as never,
};

function setup() {
  const { service: sessions } = createInMemorySessionService();
  const released: string[] = [];
  const destroyed: string[] = [];
  const router = {
    init: async () => {},
    getFullStatus: async () => null,
    releaseSandbox: async (id: string) => { released.push(id); },
    destroy: async (id: string) => { destroyed.push(id); },
  };
  const app = new Hono<{ Variables: { tenant_id: string } }>();
  app.use("*", async (c, next) => {
    c.set("tenant_id", TENANT);
    await next();
  });
  app.route(
    "/v1/sessions",
    buildSessionRoutes({
      services: { sessions } as never,
      router: router as never,
      loadEnvironment: async ({ environmentId }) => ENVS[environmentId] ?? null,
    }),
  );
  const newSession = async () =>
    (await sessions.create({ tenantId: TENANT, agentId: "agent_1", environmentId: "env_plain", environmentSnapshot: ENVS.env_plain })).session;
  const move = (id: string, body: unknown) =>
    app.request(`/v1/sessions/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { app, sessions, released, destroyed, newSession, move };
}

describe("POST /v1/sessions/:id with environment_id", () => {
  it("moves an idle session and releases its sandbox without closing streams", async () => {
    const { sessions, released, destroyed, newSession, move } = setup();
    const s = await newSession();
    const res = await move(s.id, { environment_id: "env_computer" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { environment_id: string }).environment_id).toBe("env_computer");
    const row = await sessions.get({ tenantId: TENANT, sessionId: s.id });
    expect(row?.environment_id).toBe("env_computer");
    expect((row?.environment_snapshot as { config: { sandbox: { scope: string } } }).config.sandbox.scope).toBe("agent");
    expect(released).toEqual([s.id]);
    expect(destroyed).toEqual([]);
  });

  it("is a no-op for the environment the session already has", async () => {
    const { released, newSession, move } = setup();
    const s = await newSession();
    const res = await move(s.id, { environment_id: "env_plain", title: "renamed" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { title: string }).title).toBe("renamed");
    expect(released).toEqual([]);
  });

  it("refuses a running session with 409 session_busy", async () => {
    const { sessions, released, newSession, move } = setup();
    const s = await newSession();
    await sessions.update({ tenantId: TENANT, sessionId: s.id, status: "running" });
    const res = await move(s.id, { environment_id: "env_computer" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("session_busy");
    expect((await sessions.get({ tenantId: TENANT, sessionId: s.id }))?.environment_id).toBe("env_plain");
    expect(released).toEqual([]);
  });

  it("refuses a terminated session", async () => {
    const { sessions, newSession, move } = setup();
    const s = await newSession();
    await sessions.update({ tenantId: TENANT, sessionId: s.id, status: "terminated" });
    expect((await move(s.id, { environment_id: "env_computer" })).status).toBe(409);
  });

  it("404s for an unknown environment or session, 400s for a bad id", async () => {
    const { newSession, move } = setup();
    const s = await newSession();
    expect((await move(s.id, { environment_id: "env_missing" })).status).toBe(404);
    expect((await move("sess_missing", { environment_id: "env_computer" })).status).toBe(404);
    expect((await move(s.id, { environment_id: "" })).status).toBe(400);
    expect((await move(s.id, { environment_id: 42 })).status).toBe(400);
  });

  it("still updates title and metadata without environment_id", async () => {
    const { released, newSession, move } = setup();
    const s = await newSession();
    const res = await move(s.id, { metadata: { a: 1 } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { metadata: Record<string, unknown> }).metadata).toMatchObject({ a: 1 });
    expect(released).toEqual([]);
  });
});
