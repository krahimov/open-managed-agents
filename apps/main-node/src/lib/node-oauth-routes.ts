import { Hono } from "hono";
import type { CredentialAuth } from "@open-managed-agents/shared";
import { renewMcpOAuthLogin } from "@open-managed-agents/vault-forward";
import {
  bindOAuthInitiator,
  gateOAuthStart,
  inlineScriptJson,
  isLoopbackRedirect,
  mintOAuthStartToken,
  verifyOAuthInitiator,
  OAUTH_STATE_TTL_SECONDS,
  type OAuthInitiator,
  type RouteServices,
} from "@open-managed-agents/http-routes";

interface OAuthState {
  completion_key?: string;
  tenant_id: string;
  /** Absent when the flow saves into a new vault (`new_vault_name`). */
  vault_id?: string;
  /** Switch account: save this login in a new vault of this name, created
   *  only once sign-in succeeds, so the login other agents share is kept and
   *  an abandoned popup leaves nothing behind. */
  new_vault_name?: string;
  credential_id?: string;
  mcp_server_url: string;
  code_verifier: string;
  client_id: string;
  client_secret?: string;
  token_endpoint: string;
  authorization_server: string;
  redirect_uri: string;
  resource_uri: string;
  /** KV key of the cached dynamic client registration this flow used —
   *  deleted when token exchange reports invalid_client. */
  dcr_cache_key?: string;
  /** Session + access-request the connect card is completing on behalf of.
   *  When present the callback records the grant server-side (durable
   *  system.access_granted + the "[access granted]" nudge) instead of
   *  relying on the popup → card → POST /events browser handoff. */
  session_id?: string;
  request_id?: string;
  /** Service slug from the access request (card-side name, e.g. "github"),
   *  used for the grant text instead of the host-derived server name. */
  service?: string;
  /** The console's own id for this popup, echoed in every message the popup
   *  posts so that only the control that opened it reacts. */
  flow_id?: string;
  /** Who started the flow — the callback refuses anyone else (see
   *  packages/http-routes/src/oauth-initiator.ts). */
  initiator?: OAuthInitiator;
}

interface ProtectedResourceMeta {
  resource: string;
  authorization_servers: string[];
  scopes_supported?: string[];
}

interface AuthServerMeta {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
}

export interface GrantNotification {
  tenantId: string;
  sessionId: string;
  requestId?: string;
  service: string;
  vaultId: string;
  mcpServerUrl: string;
}

/** What a connect flow needs from the operator/tenant BEFORE it can start:
 *  providers without Dynamic Client Registration (Slack, GitHub, …) require
 *  an OAuth app registered once per deployment. Surfaced on the access
 *  request event and on the popup error so the console can walk the user
 *  through it instead of showing a dead-end error. */
export interface OAuthAppRequirement {
  required: boolean;
  /** An app is available (tenant-stored, env preset, or DCR). */
  configured: boolean;
  source?: "tenant" | "env";
  label: string;
  issuer: string;
  callback_uri: string;
  env: { client_id: string; client_secret: string };
  docs_url?: string;
  setup_steps: string[];
  /** Provider app manifest (Slack) pre-filled with the callback URL. */
  manifest?: Record<string, unknown>;
  /** Server-side hint, never put on events: the issuer offers no Dynamic
   *  Client Registration and has no preset, so /authorize has no client to
   *  use and an OAuth popup can only fail ("OAuth client unavailable").
   *  Access requests fall back to collecting an API key instead. */
  no_client_registration?: boolean;
}

export interface NodeOAuthRoutesDeps {
  /** Internal completion receipt for a scoped Telegram connection. Never accepted from query input. */
  completionKey?: string;
  services: RouteServices;
  env?: Record<string, string | undefined>;
  /** Lets a popup start in the workspace the console had selected. */
  hasMembership?: (userId: string, tenantId: string) => Promise<boolean>;
  /** Called after a credential is persisted for a flow that carried a
   *  session_id: records the grant on the session and wakes the agent.
   *  Failures are swallowed — the credential is already stored. */
  onGranted?: (grant: GrantNotification) => Promise<void>;
}

type NodeOAuthVars = {
  Variables: { tenant_id: string; user_id?: string; auth_type?: string };
};

export function buildNodeOAuthRoutes(deps: NodeOAuthRoutesDeps): Hono<NodeOAuthVars> {
  const app = new Hono<NodeOAuthVars>();

  // One-time start token for the console's popup (see gateOAuthStart).
  app.post("/start-token", async (c) => {
    const r = await mintOAuthStartToken(c, {
      authType: c.get("auth_type"),
      tenantId: c.get("tenant_id"),
      userId: c.get("user_id"),
      kv: deps.services.kv,
    });
    if (!r.ok) return c.json({ error: r.message }, r.status);
    return c.json({ token: r.token, expires_in: r.expires_in }, 200, { "Cache-Control": "no-store" });
  });

  app.get("/authorize", async (c) => {
    const mcpServerUrl = c.req.query("mcp_server_url");
    const vaultId = c.req.query("vault_id");
    const credentialId = c.req.query("credential_id");
    const clientRedirectUri = c.req.query("redirect_uri");
    const sessionIdParam = c.req.query("session_id")?.trim() || undefined;
    const requestIdParam = c.req.query("request_id")?.trim() || undefined;
    const serviceParam = c.req.query("service")?.trim().toLowerCase() || undefined;
    const newVaultName = c.req.query("new_vault_name")?.trim().slice(0, 120) || undefined;
    const flowId = c.req.query("flow")?.slice(0, 64) || undefined;
    const closeHtml = (title: string, body: string, extra: Record<string, unknown> = {}) =>
      closePage(title, body, { ...extra, flow_id: flowId, request_id: requestIdParam });

    if (!mcpServerUrl || (!vaultId && !newVaultName)) {
      return c.json({ error: "mcp_server_url and vault_id are required" }, 400);
    }
    let startTarget = mcpServerUrl;
    try {
      startTarget = new URL(mcpServerUrl).host;
    } catch {}
    const gate = await gateOAuthStart(c, {
      authType: c.get("auth_type"),
      tenantId: c.get("tenant_id"),
      userId: c.get("user_id"),
      kv: deps.services.kv,
      target: startTarget,
      hasMembership: deps.hasMembership,
    });
    if (gate.kind === "refuse") return c.html(closeHtml("Connection not started", htmlEscape(gate.reason)), 403);
    if (gate.kind === "confirm") return c.html(gate.html, 200, gate.headers);

    let parsedMcpUrl: URL;
    try {
      parsedMcpUrl = new URL(mcpServerUrl);
    } catch {
      return c.json({ error: "mcp_server_url must be an absolute URL" }, 400);
    }
    if (parsedMcpUrl.protocol !== "https:" && parsedMcpUrl.hostname !== "localhost") {
      return c.json({ error: "mcp_server_url must use https, except localhost during development" }, 400);
    }

    const tenantId = gate.tenantId;
    if (vaultId) {
      const vault = await deps.services.vaults.get({ tenantId, vaultId });
      if (!vault) {
        return c.html(closeHtml("Vault not found", "It may have been deleted, or it belongs to another workspace."), 404);
      }
    }

    const baseUrl = getBaseUrl(c.req.url);
    const callbackUri = `${baseUrl}/v1/oauth/callback`;
    let meta: Awaited<ReturnType<typeof discoverOAuthMeta>>;
    try {
      meta = await discoverOAuthMeta(mcpServerUrl);
    } catch (err) {
      // Discovery failing usually means the server doesn't speak OAuth at
      // all (API-key MCPs like Retell) or the host is a dead third-party
      // bridge — point the user at the working path instead of a bare 502.
      return c.html(
        closeHtml(
          "OAuth discovery failed",
          `${htmlEscape((err as Error).message)}<br><br>` +
            `This usually means the server does not use OAuth. If it authenticates ` +
            `with an API key, add it as a credential instead: Console → Credential ` +
            `Vaults → Add credential (bearer) with this server's URL. Also double-check ` +
            `you're using the vendor's official MCP endpoint, not a third-party mirror.`,
        ),
        502,
      );
    }

    const callerClientId = c.req.query("client_id");
    const callerClientSecret = c.req.query("client_secret");
    let clientId: string | null = callerClientId || null;
    let clientSecret: string | undefined = callerClientSecret || undefined;

    // One dynamically-registered client per (issuer, callback), cached — a
    // fresh registration on every attempt spams the provider's client store
    // and aggravates proxy-state failures on retries (mcp.linear.app's
    // "Invalid flow state"). Invalidated on invalid_client at token exchange.
    const dcrCacheKey = `oauth_dcr:${meta.authServer.issuer}|${callbackUri}`;
    if (!clientId && meta.authServer.registration_endpoint) {
      const cached = await deps.services.kv.get(dcrCacheKey).catch(() => null);
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as { client_id: string; client_secret?: string };
          clientId = parsed.client_id;
          clientSecret = parsed.client_secret;
        } catch {
          // fall through to fresh registration
        }
      }
      if (!clientId) {
        const reg = await dynamicClientRegistration(
          meta.authServer.registration_endpoint,
          callbackUri,
        );
        if (reg) {
          clientId = reg.client_id;
          clientSecret = reg.client_secret;
          await deps.services.kv
            .put(dcrCacheKey, JSON.stringify({ client_id: reg.client_id, client_secret: reg.client_secret }), {
              expirationTtl: 60 * 60 * 24 * 30,
            })
            .catch(() => {});
        }
      }
    }

    if (!clientId) {
      const preset = presetForIssuer(meta.authServer.issuer);
      if (preset) {
        // Managed-first: a tenant-registered app (console) wins over the
        // operator's env preset (self-host fallback).
        const stored = await loadTenantOAuthApp(deps, tenantId, meta.authServer.issuer);
        const presetClientId = stored?.client_id ?? envValue(deps.env, preset.clientIdEnv);
        const presetClientSecret =
          stored?.client_secret ?? envValue(deps.env, preset.clientSecretEnv);
        if (presetClientId && presetClientSecret) {
          clientId = presetClientId;
          clientSecret = presetClientSecret;
        } else {
          const requirement = requirementFor(preset, meta.authServer.issuer, callbackUri, {
            configured: false,
          });
          return c.html(
            closeHtml(
              `${preset.label} needs a one-time app setup`,
              htmlEscape(
                `${preset.label}'s MCP server doesn't support automatic client registration. Create a ${preset.label} OAuth app with callback ${callbackUri} and enter its Client ID and Client Secret in the connect card (or set ${preset.clientIdEnv} / ${preset.clientSecretEnv} on the server).`,
              ),
              { code: "oauth_app_required", provider: requirement },
            ),
            501,
          );
        }
      }
    }

    if (!clientId) {
      return c.html(
        closeHtml(
          "OAuth client unavailable",
          htmlEscape(
            `MCP server ${mcpServerUrl} does not support Dynamic Client Registration and no preset client_id is configured for issuer ${meta.authServer.issuer}.`,
          ),
        ),
        501,
      );
    }

    const codeVerifier = randomString(64);
    const codeChallenge = await sha256Base64url(codeVerifier);
    const state = randomString(32);
    const oauthState: OAuthState = {
      completion_key: deps.completionKey,
      tenant_id: tenantId,
      vault_id: vaultId,
      new_vault_name: vaultId ? undefined : newVaultName,
      credential_id: credentialId,
      mcp_server_url: mcpServerUrl,
      code_verifier: codeVerifier,
      client_id: clientId,
      client_secret: clientSecret,
      token_endpoint: meta.authServer.token_endpoint,
      authorization_server: meta.authServer.issuer,
      redirect_uri: clientRedirectUri || `${baseUrl}/`,
      resource_uri: meta.resource.resource,
      dcr_cache_key: dcrCacheKey,
      session_id: sessionIdParam,
      request_id: requestIdParam,
      service: serviceParam,
      flow_id: flowId,
      initiator: await bindOAuthInitiator(c, {
        state,
        tenantId,
        userId: c.get("user_id"),
        authType: c.get("auth_type"),
        baseUrl,
      }),
    };

    await deps.services.kv.put(`oauth_state:${state}`, JSON.stringify(oauthState), {
      expirationTtl: OAUTH_STATE_TTL_SECONDS,
    });

    const authUrl = new URL(meta.authServer.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", callbackUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", meta.resource.resource);
    const requestedScope = c.req.query("scope");
    if (requestedScope) {
      authUrl.searchParams.set("scope", requestedScope);
    } else if (meta.resource.scopes_supported?.length) {
      authUrl.searchParams.set("scope", meta.resource.scopes_supported.join(" "));
    }
    // Switching account is pointless if the provider silently reuses the
    // browser's current login. Providers without this parameter ignore it.
    if (oauthState.new_vault_name) authUrl.searchParams.set("prompt", "select_account");

    return c.redirect(authUrl.toString());
  });

  app.get("/callback", async (c) => {
    const code = c.req.query("code");
    const state = c.req.query("state");
    const error = c.req.query("error");

    const stateKey = `oauth_state:${state}`;
    const stateData = state ? await deps.services.kv.get(stateKey) : null;
    const stored = stateData ? (JSON.parse(stateData) as OAuthState) : null;
    const closeHtml = (title: string, body: string, extra: Record<string, unknown> = {}) =>
      closePage(title, body, { ...extra, flow_id: stored?.flow_id, request_id: stored?.request_id });

    if (error) {
      const desc = c.req.query("error_description") || error;
      return c.html(closeHtml("Authorization failed", htmlEscape(desc)), 400);
    }
    if (!code || !state) {
      return c.json({ error: "code and state are required" }, 400);
    }
    if (!stored) {
      return c.html(
        closeHtml("This sign-in link is no longer valid", "It expired or was already used. Start the connection again."),
        400,
      );
    }
    // Single use: claim the state before any check or token exchange, so a
    // replayed (or raced) callback finds nothing.
    await deps.services.kv.delete(stateKey);
    const oauthState = stored;
    const bound = await verifyOAuthInitiator(c, {
      state,
      initiator: oauthState.initiator,
      callerTenantId: c.get("tenant_id"),
      callerUserId: c.get("user_id"),
    });
    if (!bound.ok) return c.html(closeHtml("Sign-in could not be completed", htmlEscape(bound.reason)), 403);

    const baseUrl = getBaseUrl(c.req.url);
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${baseUrl}/v1/oauth/callback`,
      client_id: oauthState.client_id,
      code_verifier: oauthState.code_verifier,
      resource: oauthState.resource_uri,
    });
    if (oauthState.client_secret) tokenBody.set("client_secret", oauthState.client_secret);

    const tokenRes = await fetch(oauthState.token_endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: tokenBody.toString(),
    });

    if (!tokenRes.ok) {
      const errBody = await tokenRes.text().catch(() => "");
      // A dead cached registration surfaces as invalid_client — drop it so
      // the next attempt re-registers instead of failing forever.
      if (oauthState.dcr_cache_key && /invalid_client/i.test(errBody)) {
        await deps.services.kv.delete(oauthState.dcr_cache_key).catch(() => {});
      }
      return c.html(closeHtml("Token exchange failed", htmlEscape(errBody || String(tokenRes.status))), 502);
    }

    const tokens = await readTokenResponse(tokenRes);
    if (!tokens.access_token) {
      return c.html(closeHtml("Token exchange failed", "Provider did not return an access token."), 502);
    }

    const expiresAt = tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
      : undefined;
    const mcpHost = new URL(oauthState.mcp_server_url).hostname;
    const serverName = mcpHost.replace(/^mcp\./, "").replace(/\.(com|app|dev|io)$/, "");
    const credAuth: CredentialAuth = {
      type: "mcp_oauth",
      mcp_server_url: oauthState.mcp_server_url,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      token_endpoint: oauthState.token_endpoint,
      client_id: oauthState.client_id,
      client_secret: oauthState.client_secret,
      expires_at: expiresAt,
      authorization_server: oauthState.authorization_server,
    };

    let targetVaultId = oauthState.vault_id ?? "";
    try {
      if (!targetVaultId) {
        const created = await deps.services.vaults.create({
          tenantId: oauthState.tenant_id,
          name: oauthState.new_vault_name ?? `${serverName} login`,
        });
        targetVaultId = created.id;
      }
      let credentialId = oauthState.credential_id;
      if (!credentialId) {
        // Reconnects are the common case: an earlier attempt (or the agent
        // form) may already hold a credential for this server in this vault,
        // and create() enforces one per mcp_server_url — failing here would
        // discard a successful token exchange. Find-and-update instead.
        const groups = await deps.services.credentials
          .listByVaults({
            tenantId: oauthState.tenant_id,
            vaultIds: [targetVaultId],
          })
          .catch(() => []);
        const existing = groups
          .flatMap((g) => g.credentials)
          .find(
            (cred) =>
              (cred as { archived_at?: string | null }).archived_at == null &&
              (cred as { auth?: { mcp_server_url?: string } }).auth?.mcp_server_url ===
                oauthState.mcp_server_url,
          );
        if (existing) credentialId = (existing as { id: string }).id;
      }
      if (credentialId) {
        await deps.services.credentials.update({
          tenantId: oauthState.tenant_id,
          vaultId: targetVaultId,
          credentialId,
          auth: credAuth,
        });
      } else {
        await deps.services.credentials.create({
          tenantId: oauthState.tenant_id,
          vaultId: targetVaultId,
          displayName: `${serverName} (OAuth)`,
          auth: credAuth,
        });
      }
    } catch (err) {
      return c.html(
        closeHtml(
          "Could not store the credential",
          htmlEscape(err instanceof Error ? err.message : "credential persistence failed"),
        ),
        500,
      );
    }

    if (oauthState.completion_key) await deps.services.kv.put(oauthState.completion_key, "complete", { expirationTtl: 900 });
    const probeResult = await probeMcpServer(oauthState.mcp_server_url, tokens.access_token);

    // Record the grant server-side. Until now the ONLY thing telling the
    // agent "access granted" was the console card, which had to be mounted,
    // in its `connecting` state and listening on the BroadcastChannel at the
    // exact moment this page loaded — a reload, navigation or re-render in
    // between silently dropped the grant (seen live 2026-09-02: Sentry
    // credential stored, agent still told "Sentry needs authorization").
    const grantService = oauthState.service ?? serverName;
    let grantRecorded = false;
    if (oauthState.session_id && deps.onGranted) {
      try {
        await deps.onGranted({
          tenantId: oauthState.tenant_id,
          sessionId: oauthState.session_id,
          requestId: oauthState.request_id,
          service: grantService,
          vaultId: targetVaultId,
          mcpServerUrl: oauthState.mcp_server_url,
        });
        grantRecorded = true;
      } catch {
        // The card falls back to posting the nudge itself.
      }
    }

    const redirectUrl = new URL(oauthState.redirect_uri);
    redirectUrl.searchParams.set("oauth", "success");
    redirectUrl.searchParams.set("service", serverName);
    redirectUrl.searchParams.set("probe_ok", probeResult.ok ? "1" : "0");
    if (probeResult.message) redirectUrl.searchParams.set("probe_message", probeResult.message);

    return c.html(`
      <html><body>
      <p>Connected to ${htmlEscape(serverName)}. Closing...</p>
      <script>
        (function(){
          var msg = ${inlineScriptJson({
            type: "oauth_complete",
            service: grantService,
            server_name: serverName,
            vault_id: targetVaultId,
            flow_id: oauthState.flow_id ?? null,
            request_id: oauthState.request_id ?? null,
            session_id: oauthState.session_id ?? null,
            // true → the server already appended the grant + nudge; the
            // card must NOT post a second "[access granted]" message.
            grant_recorded: grantRecorded,
            probe_ok: probeResult.ok,
            probe_message: probeResult.message ?? null,
          })};
          var openerNotified = false;
          var broadcast = false;
          try {
            if (window.opener && !window.opener.closed) {
              window.opener.postMessage(msg, "*");
              openerNotified = true;
            }
          } catch (e) {}
          try {
            var bc = new BroadcastChannel("openma-oauth");
            bc.postMessage(msg);
            bc.close();
            broadcast = true;
          } catch (e) {}
          // A console popup (it has an opener) closes, even when the console
          // itself runs on localhost. oma connect's OS-opened tab has none, and
          // only a hit on its localhost /callback ends the CLI's wait.
          if (openerNotified || (broadcast && !${inlineScriptJson(isLoopbackRedirect(oauthState.redirect_uri))})) window.close();
          else window.location.href = ${inlineScriptJson(redirectUrl.toString())};
        })();
      </script>
      </body></html>
    `);
  });

  // What does connecting this MCP server need from the user? Lets the
  // console show the one-time app setup BEFORE the popup dead-ends.
  app.get("/apps/requirement", async (c) => {
    const mcpServerUrl = c.req.query("mcp_server_url");
    if (!mcpServerUrl) return c.json({ error: "mcp_server_url is required" }, 400);
    const requirement = await describeOAuthAppRequirement({
      deps,
      tenantId: c.get("tenant_id"),
      mcpServerUrl,
      baseUrl: getBaseUrl(c.req.url),
    });
    return c.json(requirement ?? { required: false, configured: true });
  });

  // Tenant-registered OAuth app for a provider issuer (client_id + secret),
  // stored once and reused by every connect flow in this tenant.
  app.put("/apps", async (c) => {
    const body = await c.req
      .json<{ mcp_server_url?: string; issuer?: string; client_id?: string; client_secret?: string }>()
      .catch(() => ({}) as { mcp_server_url?: string; issuer?: string; client_id?: string; client_secret?: string });
    const clientId = body.client_id?.trim();
    const clientSecret = body.client_secret?.trim();
    if (!clientId || !clientSecret) {
      return c.json({ error: "client_id and client_secret are required" }, 400);
    }
    let issuer = body.issuer?.trim();
    if (!issuer && body.mcp_server_url) {
      try {
        issuer = (await discoverOAuthMeta(body.mcp_server_url)).authServer.issuer;
      } catch (err) {
        return c.json({ error: `OAuth discovery failed: ${(err as Error).message}` }, 502);
      }
    }
    if (!issuer) return c.json({ error: "issuer or mcp_server_url is required" }, 400);
    const preset = presetForIssuer(issuer);
    await deps.services.kv.put(
      tenantOAuthAppKey(c.get("tenant_id"), issuer),
      JSON.stringify({ client_id: clientId, client_secret: clientSecret, saved_at: Date.now() }),
    );
    return c.json({ ok: true, issuer, label: preset?.label ?? issuer, configured: true });
  });

  app.delete("/apps", async (c) => {
    const issuer = c.req.query("issuer")?.trim();
    if (!issuer) return c.json({ error: "issuer is required" }, 400);
    await deps.services.kv.delete(tenantOAuthAppKey(c.get("tenant_id"), issuer));
    return c.json({ ok: true });
  });

  app.post("/refresh", async (c) => {
    const body = await c.req.json<{ vault_id?: string; credential_id?: string }>();
    if (!body.vault_id || !body.credential_id) {
      return c.json({ error: "vault_id and credential_id are required" }, 400);
    }
    const tenantId = c.get("tenant_id");
    const cred = await deps.services.credentials.get({
      tenantId,
      vaultId: body.vault_id,
      credentialId: body.credential_id,
    });
    if (!cred) return c.json({ error: "Credential not found" }, 404);
    if (cred.auth.type !== "mcp_oauth") {
      return c.json({ error: "Credential is not mcp_oauth type" }, 400);
    }
    if (!cred.auth.refresh_token || !cred.auth.token_endpoint) {
      return c.json({ error: "No refresh_token or token_endpoint" }, 400);
    }

    const login = await renewMcpOAuthLogin(
      deps.services.credentials,
      { tenantId, vaultId: body.vault_id, credentialId: body.credential_id },
      cred.auth.access_token ?? "",
    );
    if (!login) return c.json({ error: "Token refresh failed" }, 502);
    return c.json({ access_token: login.access_token, expires_at: login.expires_at });
  });

  return app;
}

function getBaseUrl(rawUrl: string): string {
  // Behind a TLS-terminating proxy (Railway) the request URL reads http://,
  // which poisons OAuth redirect_uris — providers exact-match the registered
  // callback, and GitHub refuses plain http for non-localhost. Prefer the
  // deployment's canonical PUBLIC_BASE_URL when configured.
  const configured = process.env.PUBLIC_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const url = new URL(rawUrl);
  return `${url.protocol}//${url.host}`;
}

function randomString(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, length);
}

async function sha256Base64url(value: string): Promise<string> {
  const encoded = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", encoded);
  return Buffer.from(hash).toString("base64url");
}

/** Where an MCP server may publish its protected-resource metadata (RFC 9728):
 *  the document for its path first, then the host-wide one. */
function protectedResourceMetadataUrls(mcpServerUrl: string): string[] {
  const url = new URL(mcpServerUrl);
  const path = url.pathname.replace(/\/+$/, "");
  return [
    ...(path ? [`${url.origin}/.well-known/oauth-protected-resource${path}`] : []),
    `${url.origin}/.well-known/oauth-protected-resource`,
  ];
}

/**
 * Classify how a direct MCP server authenticates. OAuth-capable servers
 * advertise protected-resource metadata (in the same places the sign-in
 * itself looks) or point at it from a WWW-Authenticate challenge. No
 * metadata → the server almost certainly wants a static API key (e.g.
 * Retell's `Authorization: Bearer <key>`), so the connect card should
 * collect a key into the vault instead of opening an OAuth popup that dies
 * in discovery.
 */
export async function probeMcpAuthKind(url: string): Promise<"mcp_oauth" | "mcp_api_key"> {
  try {
    const advertised = await Promise.all(
      protectedResourceMetadataUrls(url).map(async (candidate) => {
        const res = await fetch(candidate, { redirect: "follow", signal: AbortSignal.timeout(3500) }).catch(() => null);
        const data = res?.ok ? await res.json().catch(() => null) : null;
        return !!data && typeof data === "object";
      }),
    );
    if (advertised.includes(true)) return "mcp_oauth";
    const probe = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(3500),
    }).catch(() => null);
    const www = probe?.headers.get("www-authenticate") ?? "";
    if (/resource_metadata|oauth/i.test(www)) return "mcp_oauth";
  } catch {
    // unreachable host → fall through; the key card still lets the user
    // store a credential for when the server comes back
  }
  return "mcp_api_key";
}

async function discoverOAuthMeta(mcpServerUrl: string): Promise<{
  resource: ProtectedResourceMeta;
  authServer: AuthServerMeta;
}> {
  const prmCandidates = protectedResourceMetadataUrls(mcpServerUrl);

  let resource: ProtectedResourceMeta | null = null;
  let lastErr = "";
  for (const candidateUrl of prmCandidates) {
    const res = await fetch(candidateUrl);
    if (res.ok) {
      resource = (await res.json()) as ProtectedResourceMeta;
      break;
    }
    lastErr = `${candidateUrl}: ${res.status}`;
  }
  if (!resource) {
    throw new Error(`Failed to fetch Protected Resource Metadata (tried ${prmCandidates.length}): ${lastErr}`);
  }
  if (!resource.authorization_servers?.length) {
    throw new Error("No authorization_servers in Protected Resource Metadata");
  }

  const authServerUrl = resource.authorization_servers[0];
  const issuer = new URL(authServerUrl);
  const issuerOrigin = issuer.origin;
  const issuerPath = issuer.pathname.replace(/\/+$/, "");
  const asmCandidates = [
    ...(issuerPath
      ? [
          `${issuerOrigin}/.well-known/oauth-authorization-server${issuerPath}`,
          `${issuerOrigin}/.well-known/openid-configuration${issuerPath}`,
        ]
      : []),
    `${issuerOrigin}/.well-known/oauth-authorization-server`,
    `${issuerOrigin}/.well-known/openid-configuration`,
    `${authServerUrl}/.well-known/oauth-authorization-server`,
  ];

  let authServer: AuthServerMeta | null = null;
  let asmLastErr = "";
  for (const candidateUrl of asmCandidates) {
    const res = await fetch(candidateUrl);
    if (res.ok) {
      authServer = (await res.json()) as AuthServerMeta;
      break;
    }
    asmLastErr = `${candidateUrl}: ${res.status}`;
  }

  if (!authServer && /^https:\/\/github\.com\/login\/oauth\/?$/.test(authServerUrl)) {
    authServer = {
      issuer: "https://github.com/login/oauth",
      authorization_endpoint: "https://github.com/login/oauth/authorize",
      token_endpoint: "https://github.com/login/oauth/access_token",
    };
  }

  if (!authServer) {
    throw new Error(`Failed to fetch Auth Server Metadata (tried ${asmCandidates.length}): ${asmLastErr}`);
  }
  if (!authServer.authorization_endpoint || !authServer.token_endpoint) {
    throw new Error("Auth Server Metadata missing authorization_endpoint or token_endpoint");
  }
  return { resource, authServer };
}

async function dynamicClientRegistration(
  registrationEndpoint: string,
  redirectUri: string,
): Promise<{ client_id: string; client_secret?: string } | null> {
  try {
    const res = await fetch(registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Open Managed Agents",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { client_id?: string; client_secret?: string };
    return data.client_id ? { client_id: data.client_id, client_secret: data.client_secret } : null;
  } catch {
    return null;
  }
}

interface OAuthPreset {
  label: string;
  test: RegExp;
  clientIdEnv: string;
  clientSecretEnv: string;
  docsUrl?: string;
  setupSteps?: (callbackUri: string) => string[];
  manifest?: (callbackUri: string) => Record<string, unknown>;
}

/** Every user scope mcp.slack.com advertises — the authorize flow requests
 *  the full scopes_supported list, and Slack rejects any scope the app
 *  manifest doesn't declare (invalid_scope). */
const SLACK_MCP_USER_SCOPES = [
  "canvases:read", "canvases:write",
  "channels:history", "channels:read", "channels:write",
  "chat:write", "emoji:read",
  "files:read", "files:write",
  "groups:history", "groups:read", "groups:write",
  "im:history", "im:read", "im:write",
  "lists:read", "lists:write",
  "mpim:history", "mpim:read", "mpim:write",
  "reactions:read", "reactions:write",
  "search:read.files", "search:read.im", "search:read.mpim",
  "search:read.private", "search:read.public", "search:read.users",
  "users:read", "users:read.email",
];

function tenantOAuthAppKey(tenantId: string, issuer: string): string {
  return `oauth_app:${tenantId}:${issuer.replace(/\/+$/, "")}`;
}

async function loadTenantOAuthApp(
  deps: NodeOAuthRoutesDeps,
  tenantId: string,
  issuer: string,
): Promise<{ client_id: string; client_secret: string } | null> {
  const raw = await deps.services.kv.get(tenantOAuthAppKey(tenantId, issuer)).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { client_id?: string; client_secret?: string };
    return parsed.client_id && parsed.client_secret
      ? { client_id: parsed.client_id, client_secret: parsed.client_secret }
      : null;
  } catch {
    return null;
  }
}

function requirementFor(
  preset: OAuthPreset,
  issuer: string,
  callbackUri: string,
  state: { configured: boolean; source?: "tenant" | "env" },
): OAuthAppRequirement {
  return {
    required: true,
    configured: state.configured,
    ...(state.source ? { source: state.source } : {}),
    label: preset.label,
    issuer,
    callback_uri: callbackUri,
    env: { client_id: preset.clientIdEnv, client_secret: preset.clientSecretEnv },
    ...(preset.docsUrl ? { docs_url: preset.docsUrl } : {}),
    setup_steps: preset.setupSteps?.(callbackUri) ?? [
      `Create an OAuth app with ${preset.label} and set its redirect/callback URL to ${callbackUri}.`,
      "Copy the app's Client ID and Client Secret and paste them below.",
    ],
    ...(preset.manifest ? { manifest: preset.manifest(callbackUri) } : {}),
  };
}

/**
 * Discover what connecting `mcpServerUrl` needs. Returns null when the
 * server isn't OAuth at all (discovery fails) — callers treat that as
 * "nothing to prepare". `required:false` when the provider supports
 * Dynamic Client Registration.
 */
export async function describeOAuthAppRequirement(input: {
  deps: NodeOAuthRoutesDeps;
  tenantId: string;
  mcpServerUrl: string;
  baseUrl: string;
}): Promise<OAuthAppRequirement | null> {
  let meta: Awaited<ReturnType<typeof discoverOAuthMeta>>;
  try {
    meta = await discoverOAuthMeta(input.mcpServerUrl);
  } catch {
    return null;
  }
  const issuer = meta.authServer.issuer;
  const callbackUri = `${input.baseUrl.replace(/\/+$/, "")}/v1/oauth/callback`;
  const preset = presetForIssuer(issuer);
  if (meta.authServer.registration_endpoint || !preset) {
    return {
      required: false,
      configured: true,
      label: preset?.label ?? new URL(issuer).hostname,
      issuer,
      callback_uri: callbackUri,
      env: { client_id: preset?.clientIdEnv ?? "", client_secret: preset?.clientSecretEnv ?? "" },
      setup_steps: [],
      ...(!meta.authServer.registration_endpoint ? { no_client_registration: true } : {}),
    };
  }
  const stored = await loadTenantOAuthApp(input.deps, input.tenantId, issuer);
  if (stored) return requirementFor(preset, issuer, callbackUri, { configured: true, source: "tenant" });
  const envConfigured =
    !!envValue(input.deps.env, preset.clientIdEnv) && !!envValue(input.deps.env, preset.clientSecretEnv);
  return requirementFor(preset, issuer, callbackUri, {
    configured: envConfigured,
    ...(envConfigured ? { source: "env" as const } : {}),
  });
}

function presetForIssuer(issuer: string): OAuthPreset | null {
  const presets: OAuthPreset[] = [
    {
      label: "GitHub",
      test: /^https:\/\/github\.com\/login\/oauth\/?$/,
      clientIdEnv: "GITHUB_OAUTH_CLIENT_ID",
      clientSecretEnv: "GITHUB_OAUTH_CLIENT_SECRET",
      docsUrl: "https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app",
      setupSteps: (cb) => [
        "Open github.com → Settings → Developer settings → OAuth Apps → New OAuth App.",
        `Set the Authorization callback URL to ${cb}.`,
        "Generate a client secret, then paste the Client ID and Client Secret below.",
      ],
    },
    {
      label: "Slack",
      test: /^https:\/\/(mcp\.)?slack\.com\/?$/,
      clientIdEnv: "SLACK_OAUTH_CLIENT_ID",
      clientSecretEnv: "SLACK_OAUTH_CLIENT_SECRET",
      docsUrl: "https://docs.slack.dev/ai/mcp-server/",
      setupSteps: (cb) => [
        "Open api.slack.com/apps → Create New App → From a manifest, pick your workspace and paste the manifest below (it already contains the callback URL and every user scope Slack's MCP server advertises).",
        "In the app: OAuth & Permissions → opt in to Proof Key for Code Exchange (PKCE).",
        "In the app: Agents & AI Apps → toggle on Model Context Protocol.",
        "Basic Information → App Credentials: copy the Client ID and Client Secret (not the bot/app tokens) and paste them below.",
        `If you edit the redirect URL by hand it must be exactly ${cb}.`,
      ],
      manifest: (cb) => ({
        display_information: {
          name: "Orrery",
          description: "Orrery agents connect to Slack through the Slack MCP server",
        },
        features: { bot_user: { display_name: "Orrery", always_online: false } },
        oauth_config: {
          redirect_urls: [cb],
          scopes: { bot: ["users:read"], user: SLACK_MCP_USER_SCOPES },
        },
        settings: {
          org_deploy_enabled: false,
          socket_mode_enabled: false,
          token_rotation_enabled: false,
        },
      }),
    },
    {
      label: "Asana",
      test: /^https:\/\/app\.asana\.com\/?$/,
      clientIdEnv: "ASANA_OAUTH_CLIENT_ID",
      clientSecretEnv: "ASANA_OAUTH_CLIENT_SECRET",
    },
    {
      label: "ClickUp",
      test: /^https:\/\/mcp\.clickup\.com\/?$/,
      clientIdEnv: "CLICKUP_OAUTH_CLIENT_ID",
      clientSecretEnv: "CLICKUP_OAUTH_CLIENT_SECRET",
    },
    {
      label: "Feishu",
      test: /^https:\/\/accounts\.feishu\.cn\//,
      clientIdEnv: "FEISHU_OAUTH_CLIENT_ID",
      clientSecretEnv: "FEISHU_OAUTH_CLIENT_SECRET",
    },
    {
      label: "Lark",
      test: /^https:\/\/accounts\.larksuite\.com\//,
      clientIdEnv: "LARK_OAUTH_CLIENT_ID",
      clientSecretEnv: "LARK_OAUTH_CLIENT_SECRET",
    },
  ];
  return presets.find((preset) => preset.test.test(issuer)) ?? null;
}

function envValue(env: Record<string, string | undefined> | undefined, key: string): string | undefined {
  return env?.[key] ?? process.env[key];
}

async function readTokenResponse(res: Response): Promise<TokenResponse> {
  const text = await res.text();
  try {
    return JSON.parse(text) as TokenResponse;
  } catch {
    const params = new URLSearchParams(text);
    return {
      access_token: params.get("access_token") ?? "",
      refresh_token: params.get("refresh_token") ?? undefined,
      token_type: params.get("token_type") ?? undefined,
      expires_in: params.get("expires_in") ? Number(params.get("expires_in")) : undefined,
    };
  }
}

async function probeMcpServer(
  url: string,
  bearerToken: string,
): Promise<{ ok: boolean; message?: string }> {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${bearerToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        signal: ac.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 200 && res.status < 300) return { ok: true };
    const body = await res.text().catch(() => "");
    const slice = body.slice(0, 240).trim();
    return {
      ok: false,
      message: `MCP probe HTTP ${res.status}${slice ? `: ${slice}` : ""}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `MCP probe failed: ${msg.slice(0, 120)}` };
  }
}

/** Popup error page: broadcasts oauth_error on the openma-oauth channel so
 *  connect cards/panels leave their "waiting" state and show the message,
 *  then stays open (readable) with the details — a silent window.close()
 *  buried every OAuth failure. */
function closePage(title: string, body: string, extra: Record<string, unknown> = {}): string {
  // body may carry markup for the page; the postMessage variant is plain text.
  const plain = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const msg = inlineScriptJson({
    type: "oauth_error",
    message: `${title}: ${plain}`.slice(0, 500),
    ...extra,
  });
  return `<html><body style="font-family:system-ui;max-width:36rem;margin:3rem auto;line-height:1.5">
<h2>${htmlEscape(title)}</h2><p>${body}</p>
<p style="color:#888">You can close this window.</p>
<script>
  (function(){
    var msg = ${msg};
    try { if (window.opener && !window.opener.closed) window.opener.postMessage(msg, "*"); } catch (e) {}
    try { var bc = new BroadcastChannel("openma-oauth"); bc.postMessage(msg); bc.close(); } catch (e) {}
  })();
</script></body></html>`;
}

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
