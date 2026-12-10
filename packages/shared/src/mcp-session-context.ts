// Opt-in session context for upstream MCP servers.
//
// A URL MCP server declared with `forward_session_context: true` receives the
// calling session's identity on every request, so a first-party MCP server
// (one the tenant runs for its own agents) can key state per session/agent
// without the model having to pass ids as tool arguments:
//
//   X-OMA-Session-Id   the OMA session making the call
//   X-OMA-Agent-Id     the agent that session runs
//   X-OMA-Tenant-Id    the tenant that owns both
//
// Off by default: third-party servers never see platform ids unless the
// agent author asked for it. The values are identifiers, not credentials.
// Every path that talks to an agent's MCP servers applies the same rule
// through mcpSessionContextHeaders (the Node and CF MCP proxies, and the
// claude-agent-sdk / codex-sdk harnesses that connect to upstreams directly),
// and the proxies drop any inbound copies first so the values always come
// from the platform's own session record.

export const MCP_SESSION_CONTEXT_HEADERS = {
  sessionId: "X-OMA-Session-Id",
  agentId: "X-OMA-Agent-Id",
  tenantId: "X-OMA-Tenant-Id",
} as const;

export interface McpSessionContext {
  sessionId?: string | null;
  agentId?: string | null;
  tenantId?: string | null;
}

/** The fields of an `mcp_servers` entry this module reads. */
export interface McpSessionContextServer {
  forward_session_context?: unknown;
  url?: unknown;
  stdio?: unknown;
}

/** An http(s) URL, the only kind of server that may receive the context. */
function isHttpUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * True only for an explicit `forward_session_context: true` on a URL server:
 * an http(s) `url` and no `stdio` block. The write path refuses anything else
 * (invalidMcpServerSessionContext), but a stored row can predate or bypass
 * that check, so the runtime refuses it again here (defence in depth).
 */
export function forwardsMcpSessionContext(server: McpSessionContextServer | null | undefined): boolean {
  if (server?.forward_session_context !== true) return false;
  if (server.stdio !== undefined && server.stdio !== null) return false;
  return isHttpUrl(server.url);
}

/**
 * The context headers to send upstream for `server`: empty unless the server
 * opted in; an id that is missing or blank is left out rather than sent empty.
 */
export function mcpSessionContextHeaders(
  server: McpSessionContextServer | null | undefined,
  context: McpSessionContext,
): Record<string, string> {
  if (!forwardsMcpSessionContext(server)) return {};
  const out: Record<string, string> = {};
  for (const key of ["sessionId", "agentId", "tenantId"] as const) {
    const value = context[key];
    if (typeof value === "string" && value.trim()) out[MCP_SESSION_CONTEXT_HEADERS[key]] = value;
  }
  return out;
}

/** Remove any caller-supplied copies of the context headers (case-insensitive). */
export function stripMcpSessionContextHeaders(headers: Headers): void {
  for (const name of Object.values(MCP_SESSION_CONTEXT_HEADERS)) headers.delete(name);
}

/**
 * Validate the `forward_session_context` field on an agent's `mcp_servers`.
 * Returns an error message, or null when every entry is acceptable. Only the
 * field this module owns is checked; the rest of the entry is left alone.
 */
export function invalidMcpServerSessionContext(servers: unknown): string | null {
  if (servers === undefined || servers === null || !Array.isArray(servers)) return null;
  for (let i = 0; i < servers.length; i++) {
    const server = servers[i] as McpSessionContextServer | null;
    if (!server || typeof server !== "object") continue;
    const value = server.forward_session_context;
    if (value === undefined || value === null) continue;
    if (typeof value !== "boolean") {
      return `mcp_servers[${i}].forward_session_context must be a boolean`;
    }
    if (!value) continue;
    if (server.stdio !== undefined && server.stdio !== null) {
      return `mcp_servers[${i}].forward_session_context is only supported for URL MCP servers (not stdio)`;
    }
    if (!isHttpUrl(server.url)) {
      return `mcp_servers[${i}].forward_session_context requires an http(s) url`;
    }
  }
  return null;
}

/** Thrown by the agent write path (AgentService create/update) when an
 *  `mcp_servers` entry fails invalidMcpServerSessionContext — covers every
 *  writer, including the setup sessions' update_harness tool, which does not
 *  go through the HTTP route's validation. */
export class InvalidMcpServerSessionContextError extends Error {
  readonly code = "invalid_mcp_server_session_context";
}

/** invalidMcpServerSessionContext, as a throw. */
export function assertValidMcpServerSessionContext(servers: unknown): void {
  const error = invalidMcpServerSessionContext(servers);
  if (error) throw new InvalidMcpServerSessionContextError(error);
}

// ─── Upstream redirects ──────────────────────────────────────────────────
//
// The proxies attach the upstream credential AND (when opted in) the session
// context headers. fetch's default `redirect: "follow"` would carry the
// context headers — and the request body, plus any non-`authorization`
// credential header such as Composio's `x-api-key` — to whatever origin a
// Location names. So upstream requests use `redirect: "manual"`: same-origin
// redirects are followed here (bounded, with fetch's method/body rules), and
// a redirect to any other origin is refused with a 502 instead of followed.

export const MCP_UPSTREAM_MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Request-body headers dropped when a redirect turns the request into a GET. */
const REQUEST_BODY_HEADERS = ["content-type", "content-length", "content-encoding", "content-language", "content-location"];

function upstreamRedirectRefusal(message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 502,
    headers: { "content-type": "application/json" },
  });
}

/** A body that can be sent again on a 307/308 (not a one-shot stream). */
function isReplayableBody(body: unknown): boolean {
  return (
    body === null ||
    body === undefined ||
    typeof body === "string" ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    (typeof Blob !== "undefined" && body instanceof Blob) ||
    body instanceof URLSearchParams
  );
}

/**
 * Send an upstream MCP request without letting a redirect take it (and its
 * headers) to another origin. Same-origin redirects are followed up to
 * `maxRedirects` hops: 303 — and 301/302 for a POST — continue as a body-less
 * GET, 307/308 keep the method and body. A cross-origin redirect (including
 * an https → http downgrade), an unreplayable body on 307/308, or too many
 * hops returns a 502 and the redirect is not followed.
 */
export async function fetchMcpUpstreamSameOrigin(
  fetcher: (request: Request) => Promise<Response>,
  url: string,
  init: { method: string; headers: Headers; body?: BodyInit | null },
  maxRedirects: number = MCP_UPSTREAM_MAX_REDIRECTS,
): Promise<Response> {
  const origin = new URL(url).origin;
  let currentUrl = url;
  let method = init.method;
  let headers = init.headers;
  let body = ["GET", "HEAD"].includes(method) ? undefined : (init.body ?? undefined);
  for (let hop = 0; ; hop++) {
    const response = await fetcher(
      new Request(currentUrl, { method, headers, body, redirect: "manual" }),
    );
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location) return response;

    let next: URL;
    try {
      next = new URL(location, currentUrl);
    } catch {
      return response;
    }
    const discard = async () => {
      try {
        await response.body?.cancel();
      } catch {
        /* already consumed */
      }
    };
    if (next.origin !== origin) {
      await discard();
      return upstreamRedirectRefusal(
        `MCP upstream redirected to a different origin (${next.origin}); not followed`,
      );
    }
    if (hop >= maxRedirects) {
      await discard();
      return upstreamRedirectRefusal("MCP upstream redirected too many times");
    }
    const toGet =
      response.status === 303
        ? method !== "HEAD"
        : (response.status === 301 || response.status === 302) && method === "POST";
    if (toGet) {
      method = "GET";
      body = undefined;
      headers = new Headers(headers);
      for (const name of REQUEST_BODY_HEADERS) headers.delete(name);
    } else if (!isReplayableBody(body)) {
      await discard();
      return upstreamRedirectRefusal("MCP upstream redirected a request whose body cannot be replayed");
    }
    await discard();
    currentUrl = next.toString();
  }
}
