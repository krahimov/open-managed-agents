// What a new session is built from: the agent version and environment the
// caller named, never a silent substitute.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { buildMemoryRoutes, buildSessionRoutes } from "@open-managed-agents/http-routes";
import { loadSessionEnvironment } from "../src/lib/session-environment";
import { publicUrlAllowed } from "../src/lib/webhooks";
import { buildMemoryRig, TENANT, type MemoryRig } from "./_helpers/memory-rig";

let rig: MemoryRig;
let app: Hono<{ Variables: { tenant_id: string } }>;
const outputs = new Map<string, string>();

beforeEach(async () => {
  rig = await buildMemoryRig();
  outputs.clear();
  app = new Hono<{ Variables: { tenant_id: string } }>();
  app.use("*", async (c, next) => {
    c.set("tenant_id", TENANT);
    await next();
  });
  const services = {
    agents: rig.agents, sessions: rig.sessions, memory: rig.memoryService,
    credentials: { listByVaults: async () => [] },
  } as never;
  app.route("/v1/memory_stores", buildMemoryRoutes({ services }));
  app.route("/v1/sessions", buildSessionRoutes({
    services,
    router: { init: async () => {}, getFullStatus: async () => null } as never,
    loadEnvironment: ({ environmentId }) => loadSessionEnvironment(async () => null, environmentId),
    outputs: {
      list: async () => [],
      read: async (_t: string, _s: string, name: string) => {
        const text = outputs.get(name);
        return text === undefined ? null : { body: new Response(text).body, size: text.length, contentType: "text/plain" };
      },
    } as never,
  }));
});
afterEach(() => rig.cleanup());

const create = (body: Record<string, unknown>) =>
  app.request("/v1/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ environment_id: "env_local_runtime", ...body }),
  });

describe("agent version pinning", () => {
  async function twoVersions() {
    const agent = await rig.createAgent("Pinned", { system: "FIRST" });
    await rig.agents.update({ tenantId: TENANT, agentId: agent.id, input: { system: "SECOND" } } as never);
    return agent.id;
  }
  const agentOf = async (res: Response) =>
    ((await res.json()) as { agent: { id: string; version: number; system: string } }).agent;

  it("runs the pinned version, not the latest", async () => {
    const id = await twoVersions();
    const res = await create({ agent: { type: "agent", id, version: 1 } });
    expect(res.status).toBe(201);
    expect(await agentOf(res)).toMatchObject({ id, version: 1, system: "FIRST" });
  });

  it("runs the latest when no version, or the current one, is named", async () => {
    const id = await twoVersions();
    for (const agent of [id, { id }, { id, version: 2 }, { id, version: null }]) {
      expect(await agentOf(await create({ agent }))).toMatchObject({ version: 2, system: "SECOND" });
    }
  });

  it("refuses a version that does not exist or is not a version", async () => {
    const id = await twoVersions();
    expect((await create({ agent: { id, version: 99 } })).status).toBe(404);
    for (const version of [0, -1, 1.5, "1"]) {
      expect((await create({ agent: { id, version } })).status).toBe(400);
    }
  });
});

describe("environment", () => {
  it("refuses an unknown environment and keeps the synthetic local ones", async () => {
    const agent = await rig.createAgent();
    expect((await create({ agent: agent.id, environment_id: "env-deleted" })).status).toBe(404);
    for (const id of ["env_local_runtime", "env-local-runtime"]) {
      expect((await create({ agent: agent.id, environment_id: id })).status).toBe(201);
    }
  });

  it("prefers the stored environment", async () => {
    const stored = { id: "env-1", runtime: "cloud" } as never;
    expect(await loadSessionEnvironment(async () => stored, "env-1")).toBe(stored);
  });
});

it("downloads an output whose name is not ASCII", async () => {
  const agent = await rig.createAgent();
  const { id } = (await (await create({ agent: agent.id })).json()) as { id: string };
  for (const name of ["résumé.txt", "re\u0301sume\u0301.txt", "отчёт.pdf", 'a "quoted" name.txt']) {
    outputs.set(name, "hello");
    const res = await app.request(`/v1/sessions/${id}/outputs/${encodeURIComponent(name)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`filename*=UTF-8''${encodeURIComponent(name)}`);
  }
});

it("answers 404 for memories of an unknown store", async () => {
  expect((await app.request("/v1/memory_stores/nope/memories")).status).toBe(404);
  expect((await app.request("/v1/memory_stores/nope/memories/m")).status).toBe(404);
  const write = await app.request("/v1/memory_stores/nope/memories", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "/a.md", content: "x" }),
  });
  expect(write.status).toBe(404);
});

it("webhook and skill URLs never reach reserved addresses", async () => {
  const at = (address: string) => publicUrlAllowed("https://hook.test/", async () => [{ address }]);
  for (const ip of ["127.0.0.1", "169.254.169.254", "100.100.100.200", "198.18.0.1", "::", "::1", "::ffff:7f00:1", "64:ff9b::a9fe:a9fe", "fd12::1"]) {
    expect(await at(ip), ip).toBe(false);
  }
  expect(await at("93.184.216.34")).toBe(true);
});
