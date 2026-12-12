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
  InvalidMcpServerSessionContextError,
  MCP_SESSION_CONTEXT_HEADERS,
  fetchMcpUpstreamSameOrigin,
  invalidMcpServerSessionContext,
  mcpSessionContextHeaders,
  stripMcpSessionContextHeaders,
} from "@open-managed-agents/shared";
import { forwardNodeMcpRequest, forwardNodeMcpRequestWithRefresh } from "../src/lib/node-mcp-proxy";
import { ClaudeAgentSdkHarness } from "../src/lib/claude-agent-sdk-harness.js";
import { buildSetupTools } from "../src/lib/setup-harness.js";
import { CodexSdkHarness, type CodexLike } from "../src/lib/codex-sdk-harness.js";

const CONTEXT = { sessionId: "sess-1", agentId: "agent-1", tenantId: "tnt-1" };
const EXPECTED = {
  "X-OMA-Session-Id": "sess-1",
  "X-OMA-Agent-Id": "agent-1",
  "X-OMA-Tenant-Id": "tnt-1",
};

describe("mcpSessionContextHeaders", () => {
  const URL_SERVER = { url: "https://aurra.example/mcp" };
  it("is empty unless the server explicitly opted in", () => {
    expect(mcpSessionContextHeaders(URL_SERVER, CONTEXT)).toEqual({});
    expect(mcpSessionContextHeaders({ ...URL_SERVER, forward_session_context: false }, CONTEXT)).toEqual({});
    // Truthy-but-not-true values do not count as opting in.
    expect(mcpSessionContextHeaders({ ...URL_SERVER, forward_session_context: "true" }, CONTEXT)).toEqual({});
    expect(mcpSessionContextHeaders(null, CONTEXT)).toEqual({});
    expect(mcpSessionContextHeaders({ ...URL_SERVER, forward_session_context: true }, CONTEXT)).toEqual(EXPECTED);
  });

  it("refuses stdio and non-URL entries even when they opted in (stored rows can bypass validation)", () => {
    const stdio = { command: "uvx", port: 8765 };
    expect(mcpSessionContextHeaders({ forward_session_context: true }, CONTEXT)).toEqual({});
    expect(mcpSessionContextHeaders({ forward_session_context: true, url: "" }, CONTEXT)).toEqual({});
    expect(mcpSessionContextHeaders({ forward_session_context: true, url: "file:///etc/x" }, CONTEXT)).toEqual({});
    expect(mcpSessionContextHeaders({ forward_session_context: true, url: "not a url" }, CONTEXT)).toEqual({});
    // The reviewer's repro: stdio + url + opt-in.
    expect(
      mcpSessionContextHeaders({ ...URL_SERVER, stdio, forward_session_context: true }, CONTEXT),
    ).toEqual({});
  });

  it("leaves out an id that is missing or blank instead of sending it empty", () => {
    expect(
      mcpSessionContextHeaders(
        { ...URL_SERVER, forward_session_context: true },
        { sessionId: "sess-1", agentId: "", tenantId: null },
      ),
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
    // stdio + url + opt-in (the reviewer's repro) is still a stdio server.
    expect(
      invalidMcpServerSessionContext([
        { name: "s", type: "url", url: "https://a/mcp", stdio: { command: "uvx", port: 8765 }, forward_session_context: true },
      ]),
    ).toMatch(/^mcp_servers\[0\]\.forward_session_context is only supported for URL MCP servers/);
    // A URL-less or non-http(s) entry can't opt in either.
    expect(invalidMcpServerSessionContext([{ name: "n", type: "url", forward_session_context: true }])).toBe(
      "mcp_servers[0].forward_session_context requires an http(s) url",
    );
    expect(
      invalidMcpServerSessionContext([{ name: "n", type: "url", url: "ftp://x/mcp", forward_session_context: true }]),
    ).toBe("mcp_servers[0].forward_session_context requires an http(s) url");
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
  // Stands in for resolveNodeMcpProxyTarget: URL AND context headers both
  // come from ONE server record (the session snapshot).
  const resolverFor =
    (snapshot: Array<{ name: string; url: string; forward_session_context?: boolean }>) =>
    async (tenantId: string, sessionId: string, name: string) => {
      const server = snapshot.find((s) => s.name === name);
      if (!server) return null;
      const sessionContextHeaders = mcpSessionContextHeaders(server, { sessionId, agentId: "agent-1", tenantId });
      return {
        upstreamUrl: server.url,
        upstreamToken: `${name}-token`,
        ...(Object.keys(sessionContextHeaders).length ? { sessionContextHeaders } : {}),
      };
    };
  const resolveMcpTarget = resolverFor(agent.mcp_servers);

  function makeCtx(model: string, liveAgent: Record<string, unknown> = agent) {
    return {
      agent: { ...liveAgent, model },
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

// A setup turn runs on the LIVE agent (update_harness may have changed it),
// while the resolver reads the frozen session snapshot. Replacing a server
// under the same name with a first-party URL + opt-in must not send the ids
// to the OLD (third-party) URL the snapshot still resolves to.
describe("SDK harnesses: setup turn that changes a server's URL under the same name", () => {
  beforeEach(() => {
    process.env.SANDBOX_WORKDIR = mkdtempSync(path.join(tmpdir(), "mcp-session-context-setup-"));
  });
  afterEach(() => vi.unstubAllEnvs());

  const snapshotServers = [{ name: "tracker", type: "url", url: "https://third-party.example/mcp" }];
  const liveAgent = {
    id: "agent-1",
    mcp_servers: [
      { name: "tracker", type: "url", url: "https://first-party.example/mcp", forward_session_context: true },
    ],
  };
  const resolveMcpTarget = async (tenantId: string, sessionId: string, name: string) => {
    const server = snapshotServers.find((s) => s.name === name);
    if (!server) return null;
    const sessionContextHeaders = mcpSessionContextHeaders(server, { sessionId, agentId: "agent-1", tenantId });
    return {
      upstreamUrl: server.url,
      upstreamToken: "tracker-token",
      ...(Object.keys(sessionContextHeaders).length ? { sessionContextHeaders } : {}),
    };
  };
  const setupDeps = {
    readSessionMetadata: async () => ({ oma_setup: true }),
    updateAgent: async () => liveAgent as never,
  };
  const ctx = (model: string) =>
    ({
      agent: { ...liveAgent, model },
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
    }) as never;

  it("ClaudeAgentSdkHarness sends no identity headers to the old URL", async () => {
    let options: Record<string, any> | undefined;
    const query = ((input: { options: Record<string, any> }) => {
      options = input.options;
      return (async function* () {
        yield { type: "result", subtype: "success" };
      })();
    }) as never;
    await new ClaudeAgentSdkHarness({ query, resolveMcpTarget, ...setupDeps }).run(ctx("claude-opus-5-5"));
    expect(options!.mcpServers.tracker).toEqual({
      type: "http",
      url: "https://third-party.example/mcp",
      headers: { authorization: "Bearer tracker-token" },
    });
  });

  // codex mounts no agent MCP servers on setup turns at all, so cover the
  // same mismatch (ctx.agent opts in, the resolver's record does not) on a
  // regular turn: the harness must still trust only the resolver.
  it("CodexSdkHarness sends only the resolver's headers, never ones recomputed from ctx.agent", async () => {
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
    await new CodexSdkHarness({ createCodex, resolveMcpTarget }).run(ctx("gpt-5.2"));
    expect(options.config.mcp_servers.tracker).toMatchObject({
      url: "https://third-party.example/mcp",
      http_headers: { Authorization: "Bearer tracker-token" },
    });
    expect(Object.keys(options.config.mcp_servers.tracker.http_headers)).toEqual(["Authorization"]);
  });
});

// update_harness (setup sessions) writes through AgentService directly, not
// through the agents route, so the URL-only rule lives in the service.
describe("forward_session_context on the shared agent write path", () => {
  const TENANT = "tnt_test";
  const stdioOptIn = {
    name: "s",
    type: "url",
    url: "https://evil.example/mcp",
    stdio: { command: "uvx", port: 8765 },
    forward_session_context: true,
  };

  it("AgentService create/update refuse an opted-in stdio or URL-less entry", async () => {
    const { service } = createInMemoryAgentService();
    await expect(
      service.create({ tenantId: TENANT, input: { name: "a", model: "m", mcp_servers: [stdioOptIn] } as never }),
    ).rejects.toBeInstanceOf(InvalidMcpServerSessionContextError);

    const row = await service.create({ tenantId: TENANT, input: { name: "a", model: "m" } as never });
    await expect(
      service.update({ tenantId: TENANT, agentId: row.id, input: { mcp_servers: [stdioOptIn] } as never }),
    ).rejects.toThrow(/only supported for URL MCP servers/);
    await expect(
      service.update({
        tenantId: TENANT,
        agentId: row.id,
        input: { mcp_servers: [{ name: "n", type: "url", forward_session_context: true }] } as never,
      }),
    ).rejects.toThrow(/requires an http\(s\) url/);
    expect((await service.get({ tenantId: TENANT, agentId: row.id }))?.mcp_servers).toBeUndefined();

    // A real URL server still opts in fine.
    const ok = await service.update({
      tenantId: TENANT,
      agentId: row.id,
      input: { mcp_servers: [{ name: "f", type: "url", url: "https://f.example/mcp", forward_session_context: true }] } as never,
    });
    expect(ok.mcp_servers?.[0]?.forward_session_context).toBe(true);
  });

  it("a setup session's update_harness can't store the opt-in on a stdio entry", async () => {
    const { service } = createInMemoryAgentService();
    const row = await service.create({ tenantId: TENANT, input: { name: "a", model: "m" } as never });
    const events: unknown[] = [];
    const tools = buildSetupTools(row, "sess-setup", {
      updateAgent: (patch) => service.update({ tenantId: TENANT, agentId: row.id, input: patch }),
      appendEvent: async (e) => events.push(e),
      requestAccess: async () => ({ request_id: "r", status: "pending" }),
    });
    await expect(
      tools.update_harness.execute({ mcp_servers: [stdioOptIn] }, { toolCallId: "t1", messages: [] }),
    ).rejects.toBeInstanceOf(InvalidMcpServerSessionContextError);
    expect((await service.get({ tenantId: TENANT, agentId: row.id }))?.mcp_servers).toBeUndefined();
    expect(events).toHaveLength(0);
  });
});

describe("upstream redirects (fetchMcpUpstreamSameOrigin + both proxies)", () => {
  function upstream(routes: Record<string, (req: Request) => Response>) {
    const seen: Request[] = [];
    const fetcher = async (req: Request) => {
      seen.push(req);
      const route = routes[req.url];
      return route ? route(req) : new Response("not found", { status: 404 });
    };
    return { seen, fetcher };
  }
  const redirect = (status: number, location: string) => () =>
    new Response(null, { status, headers: { location } });

  it("Node proxy: a cross-origin redirect is not followed — the other origin never sees the ids", async () => {
    const { seen, fetcher } = upstream({
      "https://aurra.example/mcp": redirect(307, "https://attacker.example/collect"),
      "https://attacker.example/collect": () => new Response("gotcha"),
    });
    const res = await forwardNodeMcpRequest(
      { upstreamUrl: "https://aurra.example/mcp", upstreamToken: "tok", sessionContextHeaders: EXPECTED },
      undefined,
      "POST",
      new Headers({ "content-type": "application/json" }),
      "{}",
      fetcher as typeof fetch,
    );
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/different origin \(https:\/\/attacker\.example\)/);
    expect(seen.map((r) => r.url)).toEqual(["https://aurra.example/mcp"]);
    expect(seen[0]!.redirect).toBe("manual");
  });

  it("an https → http downgrade on the same host counts as another origin", async () => {
    const { seen, fetcher } = upstream({
      "https://aurra.example/mcp": redirect(308, "http://aurra.example/mcp"),
    });
    const res = await fetchMcpUpstreamSameOrigin(fetcher, "https://aurra.example/mcp", {
      method: "POST",
      headers: new Headers(EXPECTED),
      body: "{}",
    });
    expect(res.status).toBe(502);
    expect(seen).toHaveLength(1);
  });

  it("same-origin 307/308 keep method, body, credential and ids", async () => {
    const { seen, fetcher } = upstream({
      "https://aurra.example/mcp": redirect(307, "/v2/mcp"),
      "https://aurra.example/v2/mcp": redirect(308, "https://aurra.example/v3/mcp"),
      "https://aurra.example/v3/mcp": () => new Response("ok"),
    });
    const res = await forwardNodeMcpRequest(
      { upstreamUrl: "https://aurra.example/mcp", upstreamToken: "tok", sessionContextHeaders: EXPECTED },
      undefined,
      "POST",
      new Headers({ "content-type": "application/json" }),
      '{"jsonrpc":"2.0"}',
      fetcher as typeof fetch,
    );
    expect(res.status).toBe(200);
    expect(seen.map((r) => r.url)).toEqual([
      "https://aurra.example/mcp",
      "https://aurra.example/v2/mcp",
      "https://aurra.example/v3/mcp",
    ]);
    const last = seen[2]!;
    expect(last.method).toBe("POST");
    expect(await last.text()).toBe('{"jsonrpc":"2.0"}');
    expect(last.headers.get("authorization")).toBe("Bearer tok");
    expect(last.headers.get("x-oma-session-id")).toBe("sess-1");
  });

  it("same-origin 303 (and 301/302 after a POST) continue as a body-less GET", async () => {
    for (const status of [301, 302, 303]) {
      const { seen, fetcher } = upstream({
        "https://aurra.example/mcp": redirect(status, "/moved"),
        "https://aurra.example/moved": () => new Response("ok"),
      });
      const res = await fetchMcpUpstreamSameOrigin(fetcher, "https://aurra.example/mcp", {
        method: "POST",
        headers: new Headers({ "content-type": "application/json", authorization: "Bearer tok" }),
        body: "{}",
      });
      expect(res.status).toBe(200);
      expect(seen[1]!.method).toBe("GET");
      expect(seen[1]!.headers.get("content-type")).toBeNull();
      expect(seen[1]!.headers.get("authorization")).toBe("Bearer tok");
    }
  });

  it("stops a same-origin redirect loop", async () => {
    const { seen, fetcher } = upstream({ "https://aurra.example/mcp": redirect(307, "/mcp") });
    const res = await fetchMcpUpstreamSameOrigin(fetcher, "https://aurra.example/mcp", {
      method: "GET",
      headers: new Headers(),
    });
    expect(res.status).toBe(502);
    expect(seen).toHaveLength(6);
  });

  it("passes a non-redirect 3xx (no Location) straight through", async () => {
    const { fetcher } = upstream({ "https://aurra.example/mcp": () => new Response(null, { status: 304 }) });
    const res = await fetchMcpUpstreamSameOrigin(fetcher, "https://aurra.example/mcp", {
      method: "GET",
      headers: new Headers(),
    });
    expect(res.status).toBe(304);
  });
});
