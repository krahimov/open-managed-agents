import { describe, expect, it } from "vitest";
import {
  buildNodeMcpForwardUrl,
  forwardNodeMcpRequest,
  forwardNodeMcpRequestWithRefresh,
  nodeMcpProxyRefresh,
  verifyMcpCredential,
} from "../src/lib/node-mcp-proxy";
import { createInMemoryCredentialService } from "@open-managed-agents/credentials-store/test-fakes";

/** A stored OAuth login and the refresh the proxy builds from it. */
async function storedLogin(fetcher: typeof fetch, auth: Record<string, string> = {}) {
  const { service } = createInMemoryCredentialService();
  const at = { tenantId: "t1", vaultId: "vlt-1" };
  const created = await service.create({
    ...at,
    displayName: "sentry",
    auth: {
      type: "mcp_oauth",
      mcp_server_url: "https://mcp.sentry.dev/mcp",
      access_token: "stale",
      refresh_token: "rt-1",
      token_endpoint: "https://mcp.sentry.dev/oauth/token",
      client_id: "client-1",
      ...auth,
    },
  });
  const ref = { ...at, credentialId: created.id };
  return {
    service,
    ref,
    refresh: nodeMcpProxyRefresh(service, ref, created.auth, fetcher)!,
    stored: async () => (await service.get(ref))!.auth,
  };
}

describe("node MCP proxy", () => {
  it("preserves query strings on exact MCP endpoint requests", () => {
    expect(
      buildNodeMcpForwardUrl(
        {
          upstreamUrl: "https://backend.composio.dev/tool_router/trs_123/mcp",
          declaredServerUrl: "https://backend.composio.dev/tool_router/trs_123/mcp",
        },
        "https://backend.composio.dev/tool_router/trs_123/mcp?cursor=abc",
      ),
    ).toBe("https://backend.composio.dev/tool_router/trs_123/mcp?cursor=abc");
  });

  it("preserves subpaths when a credential rewrites generic Composio to a session URL", () => {
    expect(
      buildNodeMcpForwardUrl(
        {
          upstreamUrl: "https://backend.composio.dev/tool_router/trs_123/mcp",
          declaredServerUrl: "https://backend.composio.dev/tool_router/v3/session/mcp",
        },
        "https://backend.composio.dev/tool_router/v3/session/mcp/messages?cursor=abc",
      ),
    ).toBe("https://backend.composio.dev/tool_router/trs_123/mcp/messages?cursor=abc");
  });

  it("strips caller auth headers and injects the vault auth header", async () => {
    let forwarded: Request | null = null;
    const fetcher: typeof fetch = async (request) => {
      forwarded = request instanceof Request ? request : new Request(request);
      return new Response("ok");
    };

    await forwardNodeMcpRequest(
      {
        upstreamUrl: "https://backend.composio.dev/tool_router/trs_123/mcp",
        upstreamToken: "cmp_project_key",
        upstreamAuthHeader: { name: "x-api-key", value: "cmp_project_key" },
        declaredServerUrl: "https://backend.composio.dev/tool_router/trs_123/mcp",
      },
      "https://backend.composio.dev/tool_router/trs_123/mcp?cursor=abc",
      "POST",
      new Headers({
        authorization: "Bearer placeholder",
        "x-api-key": "placeholder",
        "content-type": "application/json",
      }),
      JSON.stringify({ jsonrpc: "2.0" }),
      fetcher,
    );

    expect(forwarded?.url).toBe("https://backend.composio.dev/tool_router/trs_123/mcp?cursor=abc");
    expect(forwarded?.headers.get("authorization")).toBeNull();
    expect(forwarded?.headers.get("x-api-key")).toBe("cmp_project_key");
    expect(forwarded?.headers.get("content-type")).toBe("application/json");
  });

  describe("token refresh", () => {
    const target = {
      upstreamUrl: "https://mcp.sentry.dev/mcp",
      upstreamToken: "stale",
    };
    const fakeFetch = (
      log: Array<{ url: string; auth: string | null; body?: string }>,
      upstream: (auth: string | null) => Response,
    ): typeof fetch =>
      (async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const auth = req.headers.get("authorization");
        const body = req.method === "POST" ? await req.text() : undefined;
        log.push({ url: req.url, auth, body });
        if (req.url.endsWith("/oauth/token")) {
          return Response.json({ access_token: "fresh", refresh_token: "rt-2", expires_in: 3600 });
        }
        return upstream(auth);
      }) as typeof fetch;

    it("refreshes on 401 and retries once with the same body, persisting rotated tokens", async () => {
      const log: Array<{ url: string; auth: string | null; body?: string }> = [];
      const fetcher = fakeFetch(log, (auth) =>
        auth === "Bearer fresh" ? new Response("ok") : new Response("nope", { status: 401 }),
      );
      const login = await storedLogin(fetcher);
      const res = await forwardNodeMcpRequestWithRefresh(
        { ...target, refresh: login.refresh },
        undefined,
        "POST",
        new Headers({ "content-type": "application/json" }),
        '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
        fetcher,
      );
      expect(res.status).toBe(200);
      expect(log.map((l) => l.auth)).toEqual(["Bearer stale", null, "Bearer fresh"]);
      expect(log[1].url).toBe("https://mcp.sentry.dev/oauth/token");
      expect(log[1].body).toContain("grant_type=refresh_token");
      expect(log[1].body).toContain("refresh_token=rt-1");
      expect(log[1].body).toContain("client_id=client-1");
      expect(log[1].body).not.toContain("client_secret");
      expect(log[2].body).toBe('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
      const stored = await login.stored();
      expect(stored).toMatchObject({ access_token: "fresh", refresh_token: "rt-2", client_id: "client-1" });
      expect(Date.parse(stored.expires_at!)).toBeGreaterThan(Date.now() + 3_500_000);
    });

    it("refreshes pre-emptively when the stored expiry is within the skew window", async () => {
      const log: Array<{ url: string; auth: string | null }> = [];
      const fetcher = fakeFetch(log, (auth) =>
        auth === "Bearer fresh" ? new Response("ok") : new Response("nope", { status: 401 }),
      );
      const now = 1_000_000;
      const login = await storedLogin(fetcher, { expires_at: new Date(now + 30_000).toISOString() });
      const res = await forwardNodeMcpRequestWithRefresh(
        { ...target, refresh: login.refresh },
        undefined,
        "POST",
        new Headers(),
        "{}",
        fetcher,
        () => now,
      );
      expect(res.status).toBe(200);
      // token endpoint first, then exactly one upstream call with the new token
      expect(log.map((l) => l.auth)).toEqual([null, "Bearer fresh"]);
    });

    it("surfaces the upstream 401 when the refresh itself fails", async () => {
      const log: Array<{ url: string; auth: string | null }> = [];
      const fetcher: typeof fetch = (async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        log.push({ url: req.url, auth: req.headers.get("authorization") });
        if (req.url.endsWith("/oauth/token")) return new Response("bad", { status: 400 });
        return new Response("unauthorized", { status: 401 });
      }) as typeof fetch;
      const res = await forwardNodeMcpRequestWithRefresh(
        { ...target, refresh: (await storedLogin(fetcher)).refresh },
        undefined,
        "POST",
        new Headers(),
        "{}",
        fetcher,
      );
      expect(res.status).toBe(401);
      expect(log.map((l) => l.auth)).toEqual(["Bearer stale", null, "Bearer stale"]);
    });

    it("two calls that hit the same expired login spend its single-use refresh token once", async () => {
      let spent = 0;
      const fetcher: typeof fetch = (async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        await new Promise((r) => setTimeout(r, 5));
        if (req.url.endsWith("/oauth/token")) {
          const body = await req.text();
          if (!body.includes("refresh_token=rt-1") || spent++ > 0) return new Response("invalid_grant", { status: 400 });
          return Response.json({ access_token: "fresh", refresh_token: "rt-2", expires_in: 3600 });
        }
        return new Response("", { status: req.headers.get("authorization") === "Bearer fresh" ? 200 : 401 });
      }) as typeof fetch;
      const login = await storedLogin(fetcher);
      const call = () =>
        forwardNodeMcpRequestWithRefresh({ ...target, refresh: login.refresh }, undefined, "POST", new Headers(), "{}", fetcher);
      const both = await Promise.all([call(), call()]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      // A call that read the row before the renewal arrives after it is done.
      expect((await call()).status).toBe(200);
      expect(spent).toBe(1);
      expect(await login.stored()).toMatchObject({ access_token: "fresh", refresh_token: "rt-2" });
    });

    it("a refresh that finishes after the user reconnected does not overwrite the new login", async () => {
      let login!: Awaited<ReturnType<typeof storedLogin>>;
      const seen: Array<string | null> = [];
      const fetcher: typeof fetch = (async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (req.url.endsWith("/oauth/token")) {
          await login.service.update({
            ...login.ref,
            auth: { type: "mcp_oauth", access_token: "other-account", refresh_token: "rt-other" },
          });
          return Response.json({ access_token: "old-account", refresh_token: "rt-old", expires_in: 3600 });
        }
        seen.push(req.headers.get("authorization"));
        return new Response("", { status: seen.length === 1 ? 401 : 200 });
      }) as typeof fetch;
      login = await storedLogin(fetcher);
      await forwardNodeMcpRequestWithRefresh({ ...target, refresh: login.refresh }, undefined, "POST", new Headers(), "{}", fetcher);
      expect(seen).toEqual(["Bearer stale", "Bearer other-account"]);
      expect(await login.stored()).toMatchObject({ access_token: "other-account", refresh_token: "rt-other" });
    });

    it("passes through untouched when the credential has no refresh metadata", async () => {
      const log: string[] = [];
      const fetcher: typeof fetch = (async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        log.push(req.url);
        return new Response("unauthorized", { status: 401 });
      }) as typeof fetch;
      const res = await forwardNodeMcpRequestWithRefresh(target, undefined, "POST", new Headers(), "{}", fetcher);
      expect(res.status).toBe(401);
      expect(log).toEqual(["https://mcp.sentry.dev/mcp"]);
    });
  });

  describe("verifyMcpCredential", () => {
    const url = "https://mcp.linear.app/mcp";
    const mk = (upstream: (auth: string | null) => Response, tokenOk = true) => {
      const log: Array<string | null> = [];
      const fetcher: typeof fetch = (async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (req.url.endsWith("/oauth/token")) {
          log.push("refresh");
          return tokenOk
            ? Response.json({ access_token: "fresh", refresh_token: "rt2", expires_in: 3600 })
            : new Response("bad", { status: 400 });
        }
        const auth = req.headers.get("authorization");
        log.push(auth);
        return upstream(auth);
      }) as typeof fetch;
      return { fetcher, log };
    };
    it("ok when the stored token is accepted (any non-auth status counts)", async () => {
      const a = mk(() => new Response("{}", { status: 200 }));
      expect(await verifyMcpCredential({ url, token: "t" }, a.fetcher)).toBe("ok");
      const b = mk(() => new Response("bad request", { status: 400 }));
      expect(await verifyMcpCredential({ url, token: "t" }, b.fetcher)).toBe("ok");
    });

    it("refreshes an expired token, persists it and re-probes", async () => {
      const { fetcher, log } = mk((auth) =>
        auth === "Bearer fresh" ? new Response("{}") : new Response("nope", { status: 401 }),
      );
      const login = await storedLogin(fetcher);
      expect(await verifyMcpCredential({ url, token: "stale", refresh: login.refresh }, fetcher)).toBe(
        "refreshed",
      );
      expect(log).toEqual(["Bearer stale", "refresh", "Bearer fresh"]);
      expect(await login.stored()).toMatchObject({ access_token: "fresh", refresh_token: "rt2" });
    });

    it("invalid when rejected and no refresh is possible, or refresh fails", async () => {
      const a = mk(() => new Response("nope", { status: 401 }));
      expect(await verifyMcpCredential({ url, token: "stale" }, a.fetcher)).toBe("invalid");
      const b = mk(() => new Response("nope", { status: 401 }), false);
      expect(await verifyMcpCredential({ url, token: "stale", refresh: (await storedLogin(b.fetcher)).refresh }, b.fetcher)).toBe("invalid");
    });

    it("unreachable on network failure", async () => {
      const fetcher: typeof fetch = (async () => {
        throw new Error("ECONNRESET");
      }) as typeof fetch;
      expect(await verifyMcpCredential({ url, token: "t" }, fetcher)).toBe("unreachable");
    });
  });
});
