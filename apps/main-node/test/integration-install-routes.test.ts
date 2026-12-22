// The console's Linear / GitHub / Slack install steps, driven through the real
// authenticated routes, the Node forwarder and the public gateway.

import { afterEach, describe, expect, it } from "vitest";
import {
  GATEWAY,
  HOME,
  RETURN_URL,
  fakeFetch,
  integrationsHarness,
  slackInstallUpToOAuth,
  slackToken,
  type Harness,
} from "./_helpers/integrations";

let h: Harness;
let net: ReturnType<typeof fakeFetch> | undefined;
afterEach(() => {
  net?.restore();
  net = undefined;
  h?.cleanup();
});

const startBody = (agentId: string) => ({
  agentId,
  environmentId: "env_local",
  personaName: "Bot",
  returnUrl: RETURN_URL,
});

describe("starting a Linear install", () => {
  it("creates the publication through the HTTP route", async () => {
    h = await integrationsHarness();
    const agent = await h.createAgent(HOME);
    const res = await h.api(HOME)("POST", "/linear/publications", startBody(agent.id));
    expect(res).toMatchObject({ status: 200, body: { suggested_app_name: "Bot", return_url: RETURN_URL } });
    expect(await h.containers.linear.publications.get(res.body.publication_id)).toMatchObject({
      agentId: agent.id,
      status: "pending_setup",
    });
  });
});

describe("resuming an unfinished install", () => {
  it.each(["slack", "github"] as const)("%s gets a fresh form token that finishes the same row", async (provider) => {
    h = await integrationsHarness();
    const agent = await h.createAgent(HOME);
    const start = await h.api(HOME)("POST", `/${provider}/start-a1`, startBody(agent.id));
    const res = await h.api(HOME)("POST", `/${provider}/publications/${start.body.publicationId}/form-token`, {
      returnUrl: RETURN_URL,
      userId: "usr_someone_else",
    });
    expect(res).toMatchObject({ status: 200, body: { publicationId: start.body.publicationId, suggestedAppName: "Bot" } });
    expect(await h.containers.linear.jwt.verify(res.body.formToken)).toMatchObject({
      publicationId: start.body.publicationId,
      returnUrl: RETURN_URL,
    });
  });

  it("linear gets the same shell back", async () => {
    h = await integrationsHarness();
    const agent = await h.createAgent(HOME);
    const start = await h.api(HOME)("POST", "/linear/publications", startBody(agent.id));
    const res = await h.api(HOME)("POST", `/linear/publications/${start.body.publication_id}/form-token`, {
      returnUrl: RETURN_URL,
    });
    expect(res).toMatchObject({
      status: 200,
      body: { publication_id: start.body.publication_id, callback_url: start.body.callback_url, return_url: RETURN_URL },
    });
  });
});

describe("the Slack OAuth callback", () => {
  it("tells the console when Slack's MCP toggle is still off", async () => {
    h = await integrationsHarness();
    const agent = await h.createAgent(HOME);
    const { publicationId, state } = await slackInstallUpToOAuth(h, HOME, agent.id);
    net = fakeFetch([
      ["https://slack.com/api/oauth.v2.access", () => slackToken()],
      ["https://slack.com/api/auth.test", () => ({ ok: true })],
      ["https://mcp.slack.com/", () => new Response("App is not enabled for Slack MCP server access", { status: 400 })],
    ]);
    const res = await h.gateway.request(
      `${GATEWAY}/slack/oauth/pub/${publicationId}/callback?code=c1&state=${encodeURIComponent(state)}`,
    );
    expect(res.status).toBe(302);
    const target = new URL(res.headers.get("location")!);
    expect(Object.fromEntries(target.searchParams)).toMatchObject({
      install: "ok",
      publication_id: publicationId,
      probe_kind: "slack_mcp",
      probe_ok: "0",
      probe_fix_url: expect.stringContaining("A_APP"),
    });
  });
});
