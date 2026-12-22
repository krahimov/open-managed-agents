// Fixtures for the Linear / GitHub / Slack install tests: the real bridge,
// forwarder and HTTP routes over a throwaway SQLite, with every provider call
// answered by a fake fetch.

import { generateKeyPairSync } from "node:crypto";
import { Hono } from "hono";
import { vi } from "vitest";
import { createSqliteAgentService } from "@open-managed-agents/agents-store";
import { createSqliteVaultService } from "@open-managed-agents/vaults-store";
import { createSqliteCredentialService } from "@open-managed-agents/credentials-store";
import { createSqliteSessionService } from "@open-managed-agents/sessions-store";
import {
  buildIntegrationsGatewayRoutes,
  buildIntegrationsRoutes,
} from "@open-managed-agents/http-routes";
import { bootstrapTestDb } from "./bootstrap-test-db";
import {
  NodeInstallBridge,
  bridgeAsInstallProxy,
  type NodeInstallBridgeOpts,
} from "../../src/lib/node-install-bridge.js";

export const USER = "usr_installer";
/** Joined first, so it is what "the user's tenant" resolves to by default. */
export const HOME = "tn_home";
export const OTHER = "tn_other";
export const GATEWAY = "https://gateway.test";
export const RETURN_URL = "https://console.test/integrations/done";

export interface AppendedEvent {
  sessionId: string;
  tenantId: string;
  event: { id?: string; type: string; content: Array<{ text?: string }>; metadata?: Record<string, unknown> };
}

export async function integrationsHarness(overrides: Partial<NodeInstallBridgeOpts> = {}) {
  const { sql, db, cleanup } = await bootstrapTestDb();
  for (const [i, id] of [HOME, OTHER].entries()) {
    await sql
      .prepare(`INSERT INTO "tenant" (id, name, "createdAt", "updatedAt") VALUES (?, ?, ?, ?)`)
      .bind(id, id, i, i)
      .run();
    await sql
      .prepare(`INSERT INTO membership (user_id, tenant_id, role, created_at) VALUES (?, ?, 'owner', ?)`)
      .bind(USER, id, i + 1)
      .run();
  }
  const agents = createSqliteAgentService({ db });
  const vaults = createSqliteVaultService({ db });
  const credentials = createSqliteCredentialService({ db });
  const sessions = createSqliteSessionService({ db });
  const appended: AppendedEvent[] = [];
  const bridge = new NodeInstallBridge({
    sql,
    db,
    platformRootSecret: "test-platform-root-secret-padded-to-thirtytwo",
    gatewayOrigin: GATEWAY,
    vaults,
    credentials,
    sessions,
    agents,
    resolveTenantId: async (userId, tenantId) =>
      (await sql
        .prepare(
          `SELECT tenant_id FROM membership WHERE user_id = ? AND tenant_id = COALESCE(?, tenant_id) ORDER BY created_at ASC LIMIT 1`,
        )
        .bind(userId, tenantId ?? null)
        .first<{ tenant_id: string }>())?.tenant_id ?? null,
    appendUserEvent: async (sessionId, tenantId, _agentId, event) => {
      appended.push({ sessionId, tenantId, event: event as never });
    },
    ...overrides,
  });
  const containers = bridge.buildContainers();

  /** The console's view: the authenticated API with `tenant` selected. */
  const api = (tenant: string, userId = USER) => {
    const app = new Hono<{ Variables: { tenant_id: string; user_id?: string } }>();
    app.use("*", async (c, next) => {
      c.set("tenant_id", tenant);
      c.set("user_id", userId);
      await next();
    });
    app.route(
      "/v1/integrations",
      buildIntegrationsRoutes({
        bags: () => ({
          linear: containers.linear as never,
          github: containers.github as never,
          slack: containers.slack as never,
        }),
        installProxy: bridgeAsInstallProxy(bridge),
      }),
    );
    return async (method: string, path: string, body?: unknown) => {
      const res = await app.request(`/v1/integrations${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
  };

  const gateway = buildIntegrationsGatewayRoutes({
    installBridge: bridge,
    jwt: containers.linear.jwt,
    webhooks: {},
    internalSecret: null,
  });

  const createAgent = (tenantId: string, input: Record<string, unknown> = {}) =>
    agents.create({
      tenantId,
      input: { name: "Bot", model: "claude-haiku-4-5-20251001", system: "hi", ...input } as never,
    });

  return { sql, db, cleanup, agents, vaults, credentials, sessions, bridge, containers, api, gateway, appended, createAgent };
}

export type Harness = Awaited<ReturnType<typeof integrationsHarness>>;

/** Answer every outbound call from `routes` (first URL match wins); anything
 *  else fails the test rather than reaching the network. */
export function fakeFetch(
  routes: Array<[match: string | RegExp, reply: (url: string, init?: RequestInit) => unknown]>,
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    for (const [match, reply] of routes) {
      if (typeof match === "string" ? url.startsWith(match) : match.test(url)) {
        const out = await reply(url, init);
        return out instanceof Response
          ? out
          : new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
      }
    }
    throw new Error(`unexpected outbound request in test: ${url}`);
  });
  return { calls, restore: () => spy.mockRestore() };
}

export const slackToken = (over: Record<string, unknown> = {}) => ({
  ok: true,
  access_token: "xoxb-fake",
  token_type: "bot",
  scope: "app_mentions:read,chat:write",
  bot_user_id: "U_BOT",
  app_id: "A_APP",
  team: { id: "T_TEAM", name: "Acme" },
  enterprise: null,
  authed_user: { id: "U_USER", scope: "channels:history", access_token: "xoxp-fake", token_type: "user" },
  ...over,
});

/** Start a Slack install and paste credentials; returns the OAuth state. */
export async function slackInstallUpToOAuth(
  h: Harness,
  tenant: string,
  agentId: string,
  extra: Record<string, unknown> = {},
) {
  const start = await h.api(tenant)("POST", "/slack/start-a1", {
    agentId,
    environmentId: "env_local",
    personaName: "Bot",
    returnUrl: RETURN_URL,
    ...extra,
  });
  if (start.status !== 200) throw new Error(`start failed: ${JSON.stringify(start.body)}`);
  const creds = await h.api(tenant)("POST", "/slack/credentials", {
    formToken: start.body.formToken,
    clientId: "cid",
    clientSecret: "csec",
    signingSecret: "ssec",
  });
  if (creds.status !== 200) throw new Error(`credentials failed: ${JSON.stringify(creds.body)}`);
  return {
    publicationId: start.body.publicationId as string,
    formToken: start.body.formToken as string,
    state: new URL(creds.body.url as string).searchParams.get("state")!,
  };
}

export type Provider = "slack" | "github" | "linear";

export const TEST_PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

/** Every provider endpoint an install touches. `onExchange` runs while the
 *  provider is answering the token exchange. */
export function fakeProviders(
  onExchange: () => Promise<unknown> = async () => undefined,
  { githubToken = "ghs_fake" } = {},
) {
  const exchanged = (body: unknown) => async () => {
    await onExchange();
    return body;
  };
  return fakeFetch([
    ["https://slack.com/api/oauth.v2.access", exchanged(slackToken())],
    ["https://slack.com/api/auth.test", () => ({ ok: true })],
    ["https://mcp.slack.com/", () => ({})],
    [/api\.github\.com\/app$/, () => ({ id: 42, slug: "bot-app", name: "Bot", owner: { login: "acme" } })],
    [/access_tokens$/, exchanged({ token: githubToken, expires_at: "2099-01-01T00:00:00Z", permissions: {} })],
    [
      /app\/installations\/77$/,
      () => ({ id: 77, account: { login: "acme", id: 1, type: "Organization" }, permissions: { issues: "write" }, events: [] }),
    ],
    [
      "https://api.linear.app/oauth/token",
      exchanged({ access_token: "lin_fake", token_type: "Bearer", expires_in: 3600, scope: "read", refresh_token: "r" }),
    ],
    [
      "https://api.linear.app/graphql",
      () => ({ data: { viewer: { id: "U_LIN", name: "Bot" }, organization: { id: "ORG", name: "Acme", urlKey: "acme" } } }),
    ],
  ]);
}

/** Walk an install up to the provider's redirect; returns the callback URL. */
export async function readyToCallBack(
  h: Harness,
  provider: Provider,
  tenant = HOME,
  extra: Record<string, unknown> = {},
) {
  const agent = await h.createAgent(tenant);
  const api = h.api(tenant);
  const start = { agentId: agent.id, environmentId: "env_local", personaName: "Bot", returnUrl: RETURN_URL, ...extra };
  if (provider === "slack") {
    const { publicationId, state } = await slackInstallUpToOAuth(h, tenant, agent.id, extra);
    return { agentId: agent.id, publicationId, url: `/slack/oauth/pub/${publicationId}/callback?code=c&state=${encodeURIComponent(state)}` };
  }
  if (provider === "github") {
    const { body } = await api("POST", "/github/start-a1", start);
    const creds = await api("POST", "/github/credentials", {
      formToken: body.formToken,
      appId: "42",
      privateKey: TEST_PEM,
      webhookSecret: "whs",
    });
    const state = new URL(creds.body.url).searchParams.get("state")!;
    return {
      agentId: agent.id,
      publicationId: body.publicationId as string,
      url: `/github/oauth/pub/${body.publicationId}/callback?installation_id=77&state=${encodeURIComponent(state)}`,
    };
  }
  const { body } = await api("POST", "/linear/publications", start);
  const creds = await api("PATCH", `/linear/publications/${body.publication_id}/credentials`, {
    clientId: "cid",
    clientSecret: "csec",
    webhookSecret: "whs",
    returnUrl: RETURN_URL,
  });
  const state = new URL(creds.body.install_url).searchParams.get("state")!;
  return {
    agentId: agent.id,
    publicationId: body.publication_id as string,
    url: `/linear/oauth/pub/${body.publication_id}/callback?code=c&state=${encodeURIComponent(state)}`,
  };
}
