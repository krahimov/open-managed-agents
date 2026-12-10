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
});
