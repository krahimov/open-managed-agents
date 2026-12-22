// An MCP server without a name or a usable address saved fine and then
// failed in the first session (setup even asked for a key for "not-a-url").
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { buildAgentRoutes } from "@open-managed-agents/http-routes";
import { createInMemoryAgentService } from "@open-managed-agents/agents-store/test-fakes";

const TENANT = "tnt_mcp";
const good = { name: "github", type: "url", url: "https://mcp.example.com/mcp" };
const odd = { name: "Bad Name", type: "url", url: "not-a-url" };

let agents: ReturnType<typeof createInMemoryAgentService>["service"];
let send: (path: string, body: unknown) => Promise<Response>;

beforeEach(() => {
  agents = createInMemoryAgentService().service;
  const app = new Hono<{ Variables: { tenant_id: string } }>();
  app.use("*", async (c, next) => {
    c.set("tenant_id", TENANT);
    await next();
  });
  app.route("/v1/agents", buildAgentRoutes({ services: { agents } as never }));
  send = async (path, body) =>
    app.request(`/v1/agents${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
});

describe("mcp_servers on agent create and update", () => {
  it.each([
    [odd],
    [{ ...good, url: undefined }],
    [{ ...good, url: "ftp://mcp.example.com" }],
    [{ ...good, url: "/mcp" }],
    [{ ...good, name: " " }],
    [null],
  ])("refuses %j", async (server) => {
    expect((await send("", { name: "a", model: "m", mcp_servers: [good, server] })).status).toBe(400);
  });

  it("accepts http and https addresses, and stdio servers without one", async () => {
    const mcp_servers = [
      good,
      { name: "local", type: "http", url: "http://127.0.0.1:8080/mcp" },
      { name: "spawned", type: "url", stdio: { command: "uvx", port: 9000 } },
      { name: "bare", type: "stdio" },
    ];
    expect((await send("", { name: "a", model: "m", mcp_servers })).status).toBe(201);
  });

  it("an agent that already holds an odd server stays editable, but takes no new one", async () => {
    const agent = await agents.create({ tenantId: TENANT, input: { name: "a", model: "m", mcp_servers: [odd] } });
    // The console sends the whole list back with any edit.
    expect((await send(`/${agent.id}`, { name: "b", mcp_servers: [odd, good] })).status).toBe(200);
    expect((await send(`/${agent.id}`, { mcp_servers: [{ ...odd, url: "still-not" }] })).status).toBe(400);
    expect((await send(`/${agent.id}`, { mcp_servers: null })).status).toBe(200);
  });
});
