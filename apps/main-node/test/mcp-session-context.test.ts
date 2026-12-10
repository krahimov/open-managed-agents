// Opt-in MCP session context: a URL MCP server declared with
// `forward_session_context: true` receives X-OMA-Session-Id / X-OMA-Agent-Id /
// X-OMA-Tenant-Id on every upstream request — through the Node MCP proxy
// (DefaultHarness), and on the direct upstream configs the claude-agent-sdk
// and codex-sdk harnesses hand their children. Servers that did not opt in
// never see platform ids, and caller-supplied copies are never forwarded.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { buildAgentRoutes } from "@open-managed-agents/http-routes";
import { createInMemoryAgentService } from "@open-managed-agents/agents-store/test-fakes";
import {
  MCP_SESSION_CONTEXT_HEADERS,
  invalidMcpServerSessionContext,
  mcpSessionContextHeaders,
  stripMcpSessionContextHeaders,
} from "@open-managed-agents/shared";
import { forwardNodeMcpRequest, forwardNodeMcpRequestWithRefresh } from "../src/lib/node-mcp-proxy";
import { ClaudeAgentSdkHarness } from "../src/lib/claude-agent-sdk-harness.js";
import { CodexSdkHarness, type CodexLike } from "../src/lib/codex-sdk-harness.js";

const CONTEXT = { sessionId: "sess-1", agentId: "agent-1", tenantId: "tnt-1" };
const EXPECTED = {
  "X-OMA-Session-Id": "sess-1",
  "X-OMA-Agent-Id": "agent-1",
  "X-OMA-Tenant-Id": "tnt-1",
};

describe("mcpSessionContextHeaders", () => {
  it("is empty unless the server explicitly opted in", () => {
    expect(mcpSessionContextHeaders({}, CONTEXT)).toEqual({});
    expect(mcpSessionContextHeaders({ forward_session_context: false }, CONTEXT)).toEqual({});
    // Truthy-but-not-true values do not count as opting in.
    expect(mcpSessionContextHeaders({ forward_session_context: "true" }, CONTEXT)).toEqual({});
    expect(mcpSessionContextHeaders(null, CONTEXT)).toEqual({});
    expect(mcpSessionContextHeaders({ forward_session_context: true }, CONTEXT)).toEqual(EXPECTED);
  });

  it("leaves out an id that is missing or blank instead of sending it empty", () => {
    expect(
      mcpSessionContextHeaders({ forward_session_context: true }, { sessionId: "sess-1", agentId: "", tenantId: null }),
    ).toEqual({ "X-OMA-Session-Id": "sess-1" });
  });

  it("strips caller copies regardless of case", () => {
    const h = new Headers({ "x-oma-session-id": "spoof", "X-OMA-AGENT-ID": "spoof", "x-oma-tenant-id": "spoof", accept: "a" });
    stripMcpSessionContextHeaders(h);
    expect([...h.keys()]).toEqual(["accept"]);
    expect(Object.values(MCP_SESSION_CONTEXT_HEADERS)).toHaveLength(3);
  });
});

describe("invalidMcpServerSessionContext", () => {
  it("accepts absent, null and boolean values", () => {
    expect(invalidMcpServerSessionContext(undefined)).toBeNull();
    expect(invalidMcpServerSessionContext(null)).toBeNull();
    expect(
      invalidMcpServerSessionContext([
        { name: "a", type: "url", url: "https://a.example/mcp" },
        { name: "b", type: "url", url: "https://b.example/mcp", forward_session_context: true },
        { name: "c", type: "url", url: "https://c.example/mcp", forward_session_context: false },
        { name: "d", type: "url", url: "https://d.example/mcp", forward_session_context: null },
      ]),
    ).toBeNull();
  });

  it("rejects non-boolean values and stdio servers that opt in", () => {
    expect(
      invalidMcpServerSessionContext([{ name: "a", type: "url", url: "https://a/mcp", forward_session_context: "yes" }]),
    ).toBe("mcp_servers[0].forward_session_context must be a boolean");
    expect(
      invalidMcpServerSessionContext([
        { name: "ok", type: "url", url: "https://a/mcp" },
        { name: "s", type: "url", stdio: { command: "uvx", port: 8765 }, forward_session_context: true },
      ]),
    ).toMatch(/^mcp_servers\[1\]\.forward_session_context is only supported for URL MCP servers/);
    // Opting out on a stdio server is harmless.
    expect(
      invalidMcpServerSessionContext([
        { name: "s", type: "url", stdio: { command: "uvx", port: 8765 }, forward_session_context: false },
      ]),
    ).toBeNull();
  });
});

describe("forward_session_context on the agents API", () => {
  const TENANT = "tnt_test";
  function app() {
    const { service } = createInMemoryAgentService();
    const a = new Hono<{ Variables: { tenant_id: string } }>();
    a.use("*", async (c, next) => {
      c.set("tenant_id", TENANT);
      await next();
    });
    a.route("/v1/agents", buildAgentRoutes({ services: { agents: service } as never }));
    const json = (method: string, p: string, body: unknown) =>
      a.request(p, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { json, service };
  }
  type AgentBody = { id: string; mcp_servers: Array<Record<string, unknown>> };
  const server = { name: "aurra", type: "url", url: "https://aurra.example/mcp", forward_session_context: true };

  it("round-trips on create and update and is stored on the agent", async () => {
    const { json, service } = app();
    const created = (await (await json("POST", "/v1/agents", { name: "a", model: "m", mcp_servers: [server] })).json()) as AgentBody;
    expect(created.mcp_servers[0]).toMatchObject({ name: "aurra", forward_session_context: true });
    expect((await service.get({ tenantId: TENANT, agentId: created.id }))?.mcp_servers?.[0]?.forward_session_context).toBe(true);

    const res = await json("PUT", `/v1/agents/${created.id}`, {
      mcp_servers: [{ ...server, forward_session_context: false }],
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as AgentBody).mcp_servers[0].forward_session_context).toBe(false);
  });

  it("rejects a non-boolean value on create and update", async () => {
    const { json } = app();
    const bad = await json("POST", "/v1/agents", {
      name: "b",
      model: "m",
      mcp_servers: [{ ...server, forward_session_context: "yes" }],
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("mcp_servers[0].forward_session_context must be a boolean");

    const created = (await (await json("POST", "/v1/agents", { name: "c", model: "m" })).json()) as AgentBody;
    const badUpdate = await json("PUT", `/v1/agents/${created.id}`, {
      mcp_servers: [{ ...server, forward_session_context: 1 }],
    });
    expect(badUpdate.status).toBe(400);
  });
});

describe("Node MCP proxy forwarding", () => {
  function capture() {
    const seen: Request[] = [];
    const fetcher: typeof fetch = async (input) => {
      seen.push(input instanceof Request ? input : new Request(input));
      return new Response("ok");
    };
    return { seen, fetcher };
  }
  const inbound = () =>
    new Headers({
      "content-type": "application/json",
      // A caller may never choose these values.
      "x-oma-session-id": "spoofed",
      "x-oma-agent-id": "spoofed",
      "x-oma-tenant-id": "spoofed",
    });

  it("sends the resolved session context when the target carries it", async () => {
    const { seen, fetcher } = capture();
    await forwardNodeMcpRequest(
      { upstreamUrl: "https://aurra.example/mcp", upstreamToken: "tok", sessionContextHeaders: EXPECTED },
      undefined,
      "POST",
      inbound(),
      "{}",
      fetcher,
    );
    const h = seen[0]!.headers;
    expect(h.get("x-oma-session-id")).toBe("sess-1");
    expect(h.get("x-oma-agent-id")).toBe("agent-1");
    expect(h.get("x-oma-tenant-id")).toBe("tnt-1");
    expect(h.get("authorization")).toBe("Bearer tok");
  });

  it("drops caller copies and sends nothing when the server did not opt in", async () => {
    const { seen, fetcher } = capture();
    await forwardNodeMcpRequest(
      { upstreamUrl: "https://third-party.example/mcp", upstreamToken: "tok" },
      undefined,
      "POST",
      inbound(),
      "{}",
      fetcher,
    );
    const h = seen[0]!.headers;
    expect(h.get("x-oma-session-id")).toBeNull();
    expect(h.get("x-oma-agent-id")).toBeNull();
    expect(h.get("x-oma-tenant-id")).toBeNull();
    expect(h.get("content-type")).toBe("application/json");
  });

  it("keeps the context on the retry after an OAuth refresh", async () => {
    const seen: Request[] = [];
    let calls = 0;
    const fetcher: typeof fetch = async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      if (req.url === "https://auth.example/token") {
        return Response.json({ access_token: "fresh", refresh_token: "r2" });
      }
      seen.push(req);
      calls++;
      return new Response(calls === 1 ? "expired" : "ok", { status: calls === 1 ? 401 : 200 });
    };
    const res = await forwardNodeMcpRequestWithRefresh(
      {
        upstreamUrl: "https://aurra.example/mcp",
        upstreamToken: "stale",
        sessionContextHeaders: EXPECTED,
        refresh: { refreshToken: "r1", tokenEndpoint: "https://auth.example/token", persist: async () => {} },
      },
      undefined,
      "POST",
      inbound(),
      "{}",
      fetcher,
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.headers.get("authorization")).toBe("Bearer fresh");
    expect(seen[1]!.headers.get("x-oma-session-id")).toBe("sess-1");
  });
});

describe("SDK harnesses: direct upstream MCP configs", () => {
  beforeEach(() => {
    process.env.SANDBOX_WORKDIR = mkdtempSync(path.join(tmpdir(), "mcp-session-context-"));
  });
  afterEach(() => vi.unstubAllEnvs());

  const agent = {
    id: "agent-1",
    mcp_servers: [
      { name: "aurra", type: "url", url: "https://aurra.example/mcp", forward_session_context: true },
      { name: "linear", type: "url", url: "https://mcp.linear.app/mcp" },
    ],
  };
  const resolveMcpTarget = async (_t: string, _s: string, name: string) =>
    name === "aurra"
      ? { upstreamUrl: "https://aurra.example/mcp", upstreamToken: "aurra-token" }
      : { upstreamUrl: "https://mcp.linear.app/mcp", upstreamToken: "linear-token" };

  function makeCtx(model: string) {
    return {
      agent: { ...agent, model },
      session_id: "sess-1",
      tenant_id: "tnt-1",
      tools: {},
      systemPrompt: "test",
      userMessage: { content: [{ type: "text", text: "hello" }] },
      runtime: {
        broadcast: () => {},
        broadcastStreamStart: async () => {},
        broadcastChunk: async () => {},
        broadcastStreamEnd: async () => {},
        abortSignal: undefined,
        sandbox: null,
      },
    } as never;
  }

  it("ClaudeAgentSdkHarness adds the context headers only to the opted-in server", async () => {
    let options: Record<string, any> | undefined;
    const query = ((input: { options: Record<string, any> }) => {
      options = input.options;
      return (async function* () {
        yield { type: "result", subtype: "success" };
      })();
    }) as never;
    await new ClaudeAgentSdkHarness({ query, resolveMcpTarget }).run(makeCtx("claude-opus-5-5"));
    expect(options!.mcpServers.aurra).toEqual({
      type: "http",
      url: "https://aurra.example/mcp",
      headers: { ...EXPECTED, authorization: "Bearer aurra-token" },
    });
    expect(options!.mcpServers.linear).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: { authorization: "Bearer linear-token" },
    });
  });

  it("CodexSdkHarness adds the context headers only to the opted-in server", async () => {
    vi.stubEnv("OMA_CODEX_HOME", path.join(process.env.SANDBOX_WORKDIR!, "codex-auth"));
    vi.stubEnv("OMA_CODEX_AUTH_JSON", "");
    let options: any;
    const thread = {
      async runStreamed() {
        return { events: (async function* () {})() };
      },
    };
    const createCodex = (o: unknown): CodexLike => {
      options = o;
      return { startThread: () => thread, resumeThread: () => thread } as never;
    };
    await new CodexSdkHarness({ createCodex, resolveMcpTarget }).run(makeCtx("gpt-5.2"));
    const servers = options.config.mcp_servers;
    expect(servers.aurra).toMatchObject({
      url: "https://aurra.example/mcp",
      http_headers: { ...EXPECTED, Authorization: "Bearer aurra-token" },
    });
    expect(servers.linear.http_headers).toEqual({ Authorization: "Bearer linear-token" });
  });
});
