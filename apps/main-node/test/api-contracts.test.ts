// Contracts of the Node API that broke silently: accepted input that was
// dropped, detail fields that were always empty, and updates that raced.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  buildAgentRoutes,
  buildEvalRoutes,
  buildSessionRoutes,
} from "@open-managed-agents/http-routes";
import { createSqliteFileService } from "@open-managed-agents/files-store";
import { createSqliteEnvironmentService } from "@open-managed-agents/environments-store";
import { SqlKvStore } from "@open-managed-agents/kv-store/adapters/sql";
import { SqlEventLog, ensureSchema } from "@open-managed-agents/event-log/sql";
import type { SessionEvent } from "@open-managed-agents/shared";
import { InProcessEventStreamHub } from "../src/lib/event-stream-hub";
import { NodeSessionRouter } from "../src/lib/node-session-router";
import { NodeUsageTracker } from "../src/lib/node-usage-tracker";
import { hasRunningSession } from "../src/lib/running-sessions";
import { bootstrapTestDb } from "./_helpers/bootstrap-test-db";
import { buildMemoryRig, TENANT, type MemoryRig } from "./_helpers/memory-rig";

let rig: MemoryRig;
let db: Awaited<ReturnType<typeof bootstrapTestDb>>;
let app: Hono<{ Variables: { tenant_id: string } }>;
const cloneSessionFile = vi.fn();
const destroy = vi.fn(async () => {});
const init = vi.fn(async () => {});

beforeEach(async () => {
  rig = await buildMemoryRig();
  db = await bootstrapTestDb();
  vi.clearAllMocks();
  app = new Hono<{ Variables: { tenant_id: string } }>();
  app.use("*", async (c, next) => {
    c.set("tenant_id", TENANT);
    await next();
  });
  const services = {
    agents: rig.agents,
    sessions: rig.sessions,
    credentials: { listByVaults: async () => [] },
    files: { get: async ({ fileId }: { fileId: string }) => (fileId === "file-gone" ? null : { id: fileId }) },
  } as never;
  app.route("/v1/agents", buildAgentRoutes({ services } as never));
  app.route("/v1/sessions", buildSessionRoutes({
    services,
    router: { init, destroy, getFullStatus: async () => null } as never,
    loadEnvironment: async () => ({ id: "env-1" }) as never,
    lifecycle: { cloneSessionFile } as never,
  }));
  app.route("/v1/evals", buildEvalRoutes({
    evals: {} as never,
    agents: rig.agents as never,
    kv: new SqlKvStore({ db: db.db as never, tenantId: "default" }),
  }));
});
afterEach(async () => {
  await rig.cleanup();
  await db.cleanup();
});

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const create = (body: Record<string, unknown>) =>
  send("POST", "/v1/sessions", { environment_id: "env-1", ...body });
const sessionCount = async () => (await rig.sessions.listPage({ tenantId: TENANT, limit: 50 })).items.length;

describe("session creation", () => {
  it("refuses a missing file instead of starting without it", async () => {
    const agent = await rig.createAgent();
    const res = await create({ agent: agent.id, resources: [{ type: "file", file_id: "file-gone" }] });
    expect(res.status).toBe(404);
    expect(await sessionCount()).toBe(0);
  });

  it("undoes the session when a file's bytes are gone", async () => {
    const agent = await rig.createAgent();
    cloneSessionFile.mockResolvedValue(null);
    const res = await create({ agent: agent.id, resources: [{ type: "file", file_id: "file-empty" }] });
    expect(res.status).toBe(404);
    expect(await sessionCount()).toBe(0);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("adds the agent's default vaults unless told not to", async () => {
    const agent = await rig.createAgent("Vaults", { metadata: { default_vault_ids: ["v1", "v2"] } });
    const vaults = async (body: Record<string, unknown>) =>
      ((await (await create({ agent: agent.id, ...body })).json()) as { vault_ids: string[] }).vault_ids;
    expect(await vaults({ vault_ids: ["v3"] })).toEqual(["v1", "v2", "v3"]);
    expect(await vaults({ vault_ids: ["v2"], include_default_vaults: false })).toEqual(["v2"]);
    expect(await vaults({ include_default_vaults: false })).toEqual([]);
  });

  it("answers 400 for malformed fields", async () => {
    const agent = await rig.createAgent();
    for (const bad of [
      { resources: {} }, { resources: [null] }, { vault_ids: "vlt-1" }, { vault_ids: [1] },
      { metadata: [] }, { title: 5 },
    ]) {
      expect((await create({ agent: agent.id, ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    const { id } = (await (await create({ agent: agent.id, resources: null })).json()) as { id: string };
    for (const events of [[null], ["user.message"], [[]]]) {
      expect((await send("POST", `/v1/sessions/${id}/events`, { events })).status).toBe(400);
    }
  });

  it("lists the attached resources in the session detail", async () => {
    const agent = await rig.createAgent();
    cloneSessionFile.mockResolvedValue({ fileId: "file-copy" });
    const { id } = (await (await create({
      agent: agent.id, resources: [{ type: "file", file_id: "file-1", mount_path: "/a.txt" }],
    })).json()) as { id: string };
    const detail = (await (await send("GET", `/v1/sessions/${id}`)).json()) as { resources: unknown[] };
    expect(detail.resources).toMatchObject([{ type: "file", file_id: "file-copy" }]);
  });
});

describe("session status", () => {
  async function status(events: Array<Record<string, unknown>>, recorded = false) {
    await ensureSchema(db.sql, "sqlite");
    const tracker = new NodeUsageTracker({ sql: db.sql, dialect: "sqlite" });
    await tracker.ensureSchema();
    if (recorded) {
      await tracker.record({
        tenantId: TENANT, sessionId: "s1", agentId: "a", harness: "codex-sdk", model: "gpt-6",
        usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 7 },
      } as never);
    }
    const newEventLog = (id: string) =>
      new SqlEventLog(db.sql, id, (e) => { e.id ??= `ev-${Math.random()}`; });
    for (const e of events) await newEventLog("s1").appendAsync(e as unknown as SessionEvent);
    const sql = { prepare: () => ({ bind: () => ({ first: async () => ({ status: "idle" }) }) }) };
    return new NodeSessionRouter({
      sql: sql as never, hub: new InProcessEventStreamHub(), registry: {} as never, newEventLog,
      recordedUsage: (id) => tracker.sessionTotals(id),
    }).getFullStatus("s1");
  }

  it("adds up model calls and lists final verdicts", async () => {
    const live = await status([
      { type: "span.model_request_end", model_usage: { input_tokens: 120, output_tokens: 40 } },
      { type: "span.model_request_end", model_usage: { input_tokens: 30, output_tokens: 2 } },
      { type: "span.outcome_evaluation_end", outcome_id: "o", iteration: 0, result: "needs_revision", usage: { input_tokens: 9, output_tokens: 9 } },
      { type: "span.outcome_evaluation_end", outcome_id: "o", iteration: 1, result: "satisfied" },
    ], true);
    expect(live?.usage).toEqual({ input_tokens: 150, output_tokens: 42 });
    expect(live?.outcome_evaluations).toMatchObject([{ outcome_id: "o", iteration: 1, result: "satisfied" }]);
  });

  it("falls back to the usage ledger for harnesses that emit no model spans", async () => {
    expect((await status([], true))?.usage).toEqual({ input_tokens: 15, output_tokens: 7 });
    db = await bootstrapTestDb();
    expect((await status([]))?.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
  });
});

it("blocks deletes only while a session is running", async () => {
  const insert = (id: string, status: string, archived: number | null) =>
    db.sql.prepare(
      `INSERT INTO sessions (id, tenant_id, agent_id, environment_id, status, created_at, archived_at)
       VALUES (?, ?, 'a1', 'e1', ?, 1, ?)`,
    ).bind(id, TENANT, status, archived).run();
  await insert("idle", "idle", null);
  await insert("archived", "running", 5);
  expect(await hasRunningSession(db.sql, TENANT, { agentId: "a1" })).toBe(false);
  await insert("busy", "running", null);
  expect(await hasRunningSession(db.sql, TENANT, { agentId: "a1" })).toBe(true);
  expect(await hasRunningSession(db.sql, TENANT, { environmentId: "e1" })).toBe(true);
  expect(await hasRunningSession(db.sql, "other", { agentId: "a1" })).toBe(false);
});

it("answers 409, not 500, when two edits start from the same agent version", async () => {
  const agent = await rig.createAgent("Raced", { system: "one" });
  const edit = (body: Record<string, unknown>) => send("PUT", `/v1/agents/${agent.id}`, body);
  const pinned = await Promise.all([
    edit({ version: 1, system: "left" }),
    edit({ version: 1, system: "right" }),
  ]);
  expect(pinned.map((r) => r.status).sort()).toEqual([200, 409]);
  // Without a version both edits apply, one after the other.
  const free = await Promise.all([edit({ system: "third" }), edit({ description: "both" })]);
  expect(free.map((r) => r.status)).toEqual([200, 200]);
  expect(await rig.agents.get({ tenantId: TENANT, agentId: agent.id }))
    .toMatchObject({ version: 4, system: "third", description: "both" });
});

it("keeps every task when a suite is appended to at once", async () => {
  const task = (id: string) => ({ id, messages: ["go"] });
  const { id } = (await (await send("POST", "/v1/evals/suites", { name: "S", tasks: [task("t0")] })).json()) as { id: string };
  const ids = ["t1", "t2", "t3", "t4"];
  const replies = await Promise.all(ids.map((t) => send("POST", `/v1/evals/suites/${id}`, { append_task: task(t) })));
  expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  const suite = (await (await send("GET", `/v1/evals/suites/${id}`)).json()) as { tasks: Array<{ id: string }> };
  expect(suite.tasks.map((t) => t.id).sort()).toEqual(["t0", ...ids]);
});

it("pages files by age, including files created in the same millisecond", async () => {
  const files = createSqliteFileService({ db: db.db });
  const clock = vi.spyOn(Date, "now");
  // Ids deliberately do not sort by age.
  for (const [id, at] of [["m", 100], ["a", 200], ["z", 200], ["c", 300]] as const) {
    clock.mockReturnValue(at);
    await files.create({ id, tenantId: TENANT, filename: id, mediaType: "text/plain", sizeBytes: 1, r2Key: id });
  }
  clock.mockRestore();
  const seen: string[] = [];
  let beforeId: string | undefined;
  for (;;) {
    const page = await files.listPage({ tenantId: TENANT, limit: 1, beforeId });
    seen.push(...page.items.map((f) => f.id));
    if (!page.hasMore) break;
    beforeId = seen[seen.length - 1];
  }
  expect(seen).toEqual(["c", "z", "a", "m"]);
  await expect(files.listPage({ tenantId: TENANT, limit: 1, beforeId: "nope" }))
    .rejects.toMatchObject({ code: "file_cursor_not_found" });
});

it("searches names literally and without regard to case", async () => {
  const envs = createSqliteEnvironmentService({ db: db.db });
  for (const name of ["My_Env", "MyXEnv"]) {
    await envs.create({ tenantId: TENANT, name, config: { type: "cloud" } } as never);
  }
  const page = await envs.listPage({ tenantId: TENANT, q: "my_env" });
  expect(page.items.map((e) => e.name)).toEqual(["My_Env"]);
});
