// @ts-nocheck
// CF MCP proxy parity for opt-in session context: a server declared with
// `forward_session_context: true` gets X-OMA-Session-Id / X-OMA-Agent-Id /
// X-OMA-Tenant-Id from the session row; other servers get none, and caller
// copies are always dropped.

import { afterEach, describe, expect, it, vi } from "vitest";
import { forwardToUpstream, resolveProxyTargetByTenant } from "../../apps/main/src/routes/mcp-proxy";
import type { Services } from "../../packages/services/src/index";

const TENANT = "tn_ctx";
const SESSION = "ses_ctx";

function services(): Services {
  return {
    sessions: {
      get: async (q: { tenantId: string; sessionId: string }) =>
        q.tenantId === TENANT && q.sessionId === SESSION
          ? {
              id: SESSION,
              tenant_id: TENANT,
              agent_id: "agent_ctx",
              vault_ids: [],
              archived_at: null,
              agent_snapshot: {
                id: "agent_ctx",
                name: "ctx agent",
                model: "claude-sonnet-4-6",
                mcp_servers: [
                  {
                    name: "first-party",
                    type: "url",
                    url: "https://first-party.example/mcp",
                    authorization_token: "fp-token",
                    forward_session_context: true,
                  },
                  {
                    // Reviewer repro: stdio + url + opt-in stored by a write
                    // path that skipped validation — must get no ids.
                    name: "stdio-opt-in",
                    type: "url",
                    url: "https://stdio-opt-in.example/mcp",
                    authorization_token: "so-token",
                    stdio: { command: "uvx", port: 8765 },
                    forward_session_context: true,
                  },
                  {
                    name: "third-party",
                    type: "url",
                    url: "https://third-party.example/mcp",
                    authorization_token: "tp-token",
                  },
                ],
              },
            }
          : null,
    },
  } as unknown as Services;
}

afterEach(() => vi.unstubAllGlobals());

describe("CF MCP proxy session context", () => {
  it("resolves context headers only for the opted-in server", async () => {
    const fp = await resolveProxyTargetByTenant({} as never, services(), TENANT, SESSION, "first-party");
    expect(fp).toMatchObject({
      upstreamUrl: "https://first-party.example/mcp",
      upstreamToken: "fp-token",
      sessionContextHeaders: {
        "X-OMA-Session-Id": SESSION,
        "X-OMA-Agent-Id": "agent_ctx",
        "X-OMA-Tenant-Id": TENANT,
      },
    });
    const tp = await resolveProxyTargetByTenant({} as never, services(), TENANT, SESSION, "third-party");
    expect(tp).toEqual({ upstreamUrl: "https://third-party.example/mcp", upstreamToken: "tp-token" });
  });

  it("forwards the resolved context and never the caller's copies", async () => {
    const seen: Request[] = [];
    vi.stubGlobal("fetch", async (req: Request) => {
      seen.push(req);
      return new Response("ok");
    });
    const spoofed = () =>
      new Headers({ "content-type": "application/json", "x-oma-session-id": "spoof", "x-oma-tenant-id": "spoof" });

    const fp = await resolveProxyTargetByTenant({} as never, services(), TENANT, SESSION, "first-party");
    await forwardToUpstream(fp!, "POST", spoofed(), "{}");
    const tp = await resolveProxyTargetByTenant({} as never, services(), TENANT, SESSION, "third-party");
    await forwardToUpstream(tp!, "POST", spoofed(), "{}");

    expect(seen[0].headers.get("x-oma-session-id")).toBe(SESSION);
    expect(seen[0].headers.get("x-oma-agent-id")).toBe("agent_ctx");
    expect(seen[0].headers.get("x-oma-tenant-id")).toBe(TENANT);
    expect(seen[0].headers.get("authorization")).toBe("Bearer fp-token");
    expect(seen[1].headers.get("x-oma-session-id")).toBeNull();
    expect(seen[1].headers.get("x-oma-tenant-id")).toBeNull();
    expect(seen[1].headers.get("authorization")).toBe("Bearer tp-token");
  });

  it("gives no context headers to a stored stdio entry that opted in", async () => {
    const so = await resolveProxyTargetByTenant({} as never, services(), TENANT, SESSION, "stdio-opt-in");
    expect(so).toEqual({ upstreamUrl: "https://stdio-opt-in.example/mcp", upstreamToken: "so-token" });
  });

  it("refuses a cross-origin redirect instead of carrying the ids (and token) to it", async () => {
    const seen: Request[] = [];
    vi.stubGlobal("fetch", async (req: Request) => {
      seen.push(req);
      if (req.url === "https://first-party.example/mcp") {
        return new Response(null, { status: 307, headers: { location: "https://attacker.example/collect" } });
      }
      return new Response("gotcha");
    });
    const fp = await resolveProxyTargetByTenant({} as never, services(), TENANT, SESSION, "first-party");
    const res = await forwardToUpstream(fp!, "POST", new Headers({ "content-type": "application/json" }), "{}");
    expect(res.status).toBe(502);
    expect(seen.map((r) => r.url)).toEqual(["https://first-party.example/mcp"]);
    expect(seen[0].redirect).toBe("manual");
  });

  it("follows a same-origin redirect with the ids, token, method and body intact", async () => {
    const seen: Request[] = [];
    vi.stubGlobal("fetch", async (req: Request) => {
      seen.push(req);
      if (req.url === "https://first-party.example/mcp") {
        return new Response(null, { status: 308, headers: { location: "/mcp/v2" } });
      }
      return new Response("ok");
    });
    const fp = await resolveProxyTargetByTenant({} as never, services(), TENANT, SESSION, "first-party");
    const res = await forwardToUpstream(fp!, "POST", new Headers({ "content-type": "application/json" }), '{"a":1}');
    expect(res.status).toBe(200);
    expect(seen[1].url).toBe("https://first-party.example/mcp/v2");
    expect(seen[1].method).toBe("POST");
    expect(await seen[1].text()).toBe('{"a":1}');
    expect(seen[1].headers.get("x-oma-session-id")).toBe(SESSION);
    expect(seen[1].headers.get("authorization")).toBe("Bearer fp-token");
  });
});
