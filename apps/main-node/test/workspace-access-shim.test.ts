// GET /v1/workspace/access (read-only shim) and GET /v1/server_features.
//
// The console gates approvals and the access-policy editor on
// authorization.role, so the shim must answer for every caller, nest the
// role under `authorization`, map main's "member" to "admin", and never
// answer `authorization: null`.

import { beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { BetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import {
  buildWorkspaceAccessRoutes,
  consoleRoleFor,
  resolveWorkspaceAccess,
} from "../src/lib/workspace-access-routes";
import { SERVER_FEATURES, serverFeaturesBody } from "../src/lib/server-features";

type Caller = { auth_type?: "session" | "api_key" | "disabled"; user_id?: string; tenant_id: string };

let app: Hono;

beforeAll(() => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE membership (user_id TEXT NOT NULL, tenant_id TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  const insert = db.prepare(`INSERT INTO membership VALUES (?, ?, ?, 0)`);
  insert.run("usr_owner", "ten_a", "owner");
  insert.run("usr_member", "ten_a", "member");
  insert.run("usr_member", "ten_b", "owner");
  const sql = new BetterSqlite3SqlClient(db);

  // Same lookup index.ts wires, behind a stand-in for authMw that sets the
  // variables the real middleware sets.
  app = new Hono();
  const v1 = new Hono<{ Variables: { tenant_id: string; user_id?: string; auth_type?: string } }>();
  v1.use("*", async (c, next) => {
    const caller = JSON.parse(c.req.header("x-caller") ?? "null") as Caller | null;
    if (!caller) return c.json({ error: "Unauthorized" }, 401);
    c.set("tenant_id", caller.tenant_id);
    if (caller.user_id) c.set("user_id", caller.user_id);
    if (caller.auth_type) c.set("auth_type", caller.auth_type);
    await next();
  });
  v1.get("/server_features", (c) => c.json(serverFeaturesBody()));
  v1.route("/workspace", buildWorkspaceAccessRoutes({
    membershipRole: async (userId, tenantId) =>
      (await sql
        .prepare(`SELECT role FROM membership WHERE user_id = ? AND tenant_id = ? LIMIT 1`)
        .bind(userId, tenantId)
        .first<{ role: string }>())?.role ?? null,
  }));
  app.route("/v1", v1);
  app.notFound((c) => c.json({ error: "not found" }, 404));
});

async function access(caller: Caller | null) {
  const res = await app.request("/v1/workspace/access", {
    headers: caller ? { "x-caller": JSON.stringify(caller) } : {},
  });
  return { status: res.status, body: await res.json() };
}

describe("GET /v1/workspace/access", () => {
  it("reports an owner as owner", async () => {
    expect(await access({ auth_type: "session", user_id: "usr_owner", tenant_id: "ten_a" })).toEqual({
      status: 200,
      body: { authorization: { role: "owner", kind: "session" }, budgets_supported: false },
    });
  });

  it("reports a plain member as admin, since this server enforces no roles", async () => {
    const { body } = await access({ auth_type: "session", user_id: "usr_member", tenant_id: "ten_a" });
    expect(body).toEqual({ authorization: { role: "admin", kind: "session" }, budgets_supported: false });
  });

  it("answers for the active workspace, not the user's first one", async () => {
    const { body } = await access({ auth_type: "session", user_id: "usr_member", tenant_id: "ten_b" });
    expect(body.authorization.role).toBe("owner");
  });

  it("never answers null: auth-disabled and API-key callers are owners", async () => {
    expect((await access({ auth_type: "disabled", user_id: "default", tenant_id: "default" })).body).toEqual({
      authorization: { role: "owner", kind: "development" },
      budgets_supported: false,
    });
    expect((await access({ auth_type: "api_key", user_id: "usr_member", tenant_id: "ten_a" })).body).toEqual({
      authorization: { role: "owner", kind: "api_key" },
      budgets_supported: false,
    });
    expect((await access({ auth_type: "api_key", tenant_id: "ten_a" })).body.authorization).toEqual({
      role: "owner",
      kind: "api_key",
    });
  });

  it("falls back to admin when the membership row is missing or the lookup fails", async () => {
    expect((await access({ auth_type: "session", user_id: "usr_ghost", tenant_id: "ten_a" })).body.authorization).toEqual({
      role: "admin",
      kind: "session",
    });
    const failed = await resolveWorkspaceAccess(
      { authType: "session", userId: "usr_owner", tenantId: "ten_a" },
      { membershipRole: async () => { throw new Error("db down"); } },
    );
    expect(failed).toEqual({ authorization: { role: "admin", kind: "session" }, budgets_supported: false });
  });

  it("stays behind authentication", async () => {
    expect((await access(null)).status).toBe(401);
  });

  it("is read-only: the rest of /v1/workspace is not served", async () => {
    const caller = { "x-caller": JSON.stringify({ auth_type: "session", user_id: "usr_owner", tenant_id: "ten_a" }) };
    for (const [method, path] of [
      ["GET", "/v1/workspace/members"],
      ["PUT", "/v1/workspace/members/usr_member"],
      ["GET", "/v1/workspace/audit"],
      ["GET", "/v1/workspace/budgets"],
      ["POST", "/v1/workspace/access"],
    ] as const) {
      const res = await app.request(path, { method, headers: caller });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it("maps membership roles", () => {
    expect(consoleRoleFor("owner")).toBe("owner");
    expect(consoleRoleFor("member")).toBe("admin");
    expect(consoleRoleFor(null)).toBe("admin");
    expect(consoleRoleFor("something-new")).toBe("admin");
  });
});

describe("GET /v1/server_features", () => {
  it("lists exactly what this release backs", async () => {
    const res = await app.request("/v1/server_features", {
      headers: { "x-caller": JSON.stringify({ auth_type: "disabled", tenant_id: "default" }) },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      features: ["workspace_access", "usage", "ambient_run_now"],
      // Only the sources Node dispatches; the console hides the rest.
      ambient_trigger_sources: ["schedule", "webhook"],
      // No host engine is on unless the operator opted in.
      engines: [],
      engine_agents: {},
      environment_support: { limited_networking: "web_fetch", packages: false },
    });
  });

  it("only names keys the console knows", () => {
    const known = [
      "operations", "workspace_access", "usage", "missions", "workspace_admin", "budgets", "scoped_keys",
      "simulations", "draft_scenarios", "comparisons", "memory_writes", "skill_versions", "runtimes", "cap_cli",
      "ambient_run_now",
    ];
    for (const key of SERVER_FEATURES) expect(known).toContain(key);
  });

  it("says what an environment's limited network and packages amount to here", () => {
    expect(serverFeaturesBody({}).environment_support).toEqual({ limited_networking: "web_fetch", packages: false });
    // Both are needed before an adapter points a sandbox at oma-vault.
    expect(serverFeaturesBody({ OMA_VAULT_PROXY_URL: "http://v:1" }).environment_support.limited_networking).toBe("web_fetch");
    expect(
      serverFeaturesBody({ OMA_VAULT_PROXY_URL: "http://v:1", OMA_VAULT_CA_CERT: "/ca.crt" }).environment_support.limited_networking,
    ).toBe("proxy");
  });

  it("names the host engines the operator switched on, and always answers the field", () => {
    expect(serverFeaturesBody({}).engines).toEqual([]);
    // Prod 2026-11: Codex on, Claude Agent SDK off.
    expect(serverFeaturesBody({ OMA_ENABLE_CODEX_SDK: "1" }).engines).toEqual(["codex-sdk"]);
    // Only the exact opt-in the harness router checks.
    expect(serverFeaturesBody({ OMA_ENABLE_CLAUDE_AGENT_SDK: "true" }).engines).toEqual([]);
    expect(serverFeaturesBody({ OMA_ENABLE_CLAUDE_AGENT_SDK: "1", OMA_ENABLE_CODEX_SDK: "1" }).engines).toEqual([
      "claude-agent-sdk",
      "codex-sdk",
    ]);
  });

  it("offers Codex to new agents of explicitly listed workspaces only", () => {
    const env = { OMA_ENABLE_CODEX_SDK: "1", OMA_CODEX_ALLOWED_WORKSPACES: "w1, w2 " };
    expect(serverFeaturesBody(env, "w2").engines).toEqual(["codex-sdk"]);
    expect(serverFeaturesBody(env, "w22").engines).toEqual([]);
    expect(serverFeaturesBody(env).engines).toEqual([]);
    expect(serverFeaturesBody({ ...env, OMA_ENABLE_CODEX_SDK: "0" }, "w1").engines).toEqual([]);
    expect(serverFeaturesBody({ ...env, OMA_CODEX_ALLOWED_AGENTS: "w3/a" }, "w3").engine_agents).toEqual({ "codex-sdk": ["a"] });
  });

  it("a restricted engine: new agents only where a workspace was approved whole, existing ones by id", () => {
    const env = {
      OMA_ENABLE_CLAUDE_AGENT_SDK: "1",
      OMA_CLAUDE_ALLOWED_AGENTS: "tnt-ops/*, tnt-one/ agent-7 , tnt-half/, tnt-one/agent-7",
      OMA_ENABLE_CODEX_SDK: "1",
      OMA_CODEX_ALLOWED_AGENTS: "tnt-ops/agent-1, tnt-b/agent-2, tnt-star/*",
    };
    const of = (tenant?: string) => {
      const body = serverFeaturesBody(env, tenant);
      return { engines: body.engines, engine_agents: body.engine_agents };
    };
    // Approved whole for Claude; one agent approved for Codex (exact pairs only).
    expect(of("tnt-ops")).toEqual({ engines: ["claude-agent-sdk"], engine_agents: { "codex-sdk": ["agent-1"] } });
    // One agent approved: a new agent could not run, so the engine is not offered for one.
    expect(of("tnt-one")).toEqual({ engines: [], engine_agents: { "claude-agent-sdk": ["agent-7"] } });
    expect(of("tnt-b")).toEqual({ engines: [], engine_agents: { "codex-sdk": ["agent-2"] } });
    // What a harness would refuse is not offered: `tenant/` approves no
    // agent, and `tenant/*` means nothing to Codex.
    expect(of("tnt-half")).toEqual({ engines: [], engine_agents: {} });
    expect(of("tnt-star")).toEqual({ engines: [], engine_agents: {} });
    // Another workspace, a prefix of an id, no caller.
    expect(of("tnt-customer")).toEqual({ engines: [], engine_agents: {} });
    expect(of("tnt")).toEqual({ engines: [], engine_agents: {} });
    expect(of()).toEqual({ engines: [], engine_agents: {} });
    expect(
      serverFeaturesBody({ OMA_ENABLE_CLAUDE_AGENT_SDK: "1", OMA_CLAUDE_ALLOWED_AGENTS: "" }, "tnt-ops").engines,
    ).toEqual([]);
  });
});
