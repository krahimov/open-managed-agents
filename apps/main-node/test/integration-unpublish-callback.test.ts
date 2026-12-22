// Unpublishing is final. A provider's OAuth / install callback that arrives
// late, twice, or while the person is unpublishing must not bring the bot back.

import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GATEWAY,
  HOME,
  RETURN_URL,
  USER,
  fakeFetch,
  integrationsHarness,
  slackInstallUpToOAuth,
  slackToken,
  type Harness,
} from "./_helpers/integrations";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

type Provider = "slack" | "github" | "linear";

let h: Harness;
let net: ReturnType<typeof fakeFetch>;
/** Runs when the provider answers the token exchange. */
let onExchange: () => Promise<unknown>;
/** Runs when the vault is written, after every status check but the last. */
let onVault: () => Promise<unknown>;
let exchanges: number;

beforeEach(async () => {
  onExchange = async () => undefined;
  onVault = async () => undefined;
  exchanges = 0;
  h = await integrationsHarness();
  const create = h.vaults.create.bind(h.vaults);
  h.vaults.create = async (opts) => {
    await onVault();
    return create(opts);
  };
  const exchanged = (body: unknown) => async () => {
    exchanges += 1;
    await onExchange();
    return body;
  };
  net = fakeFetch([
    ["https://slack.com/api/oauth.v2.access", exchanged(slackToken())],
    ["https://slack.com/api/auth.test", () => ({ ok: true })],
    ["https://mcp.slack.com/", () => ({})],
    [/api\.github\.com\/app$/, () => ({ id: 42, slug: "bot-app", name: "Bot", owner: { login: "acme" } })],
    [/access_tokens$/, exchanged({ token: "ghs_fake", expires_at: "2099-01-01T00:00:00Z", permissions: {} })],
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
});
afterEach(() => {
  net.restore();
  h.cleanup();
});

/** Walk an install up to the provider's redirect; returns the callback URL. */
async function readyToCallBack(provider: Provider) {
  const agent = await h.createAgent(HOME);
  const api = h.api(HOME);
  const start = { agentId: agent.id, environmentId: "env_local", personaName: "Bot", returnUrl: RETURN_URL };
  if (provider === "slack") {
    const { publicationId, state } = await slackInstallUpToOAuth(h, HOME, agent.id);
    return { publicationId, url: `/slack/oauth/pub/${publicationId}/callback?code=c&state=${encodeURIComponent(state)}` };
  }
  if (provider === "github") {
    const { body } = await api("POST", "/github/start-a1", start);
    const creds = await api("POST", "/github/credentials", {
      formToken: body.formToken,
      appId: "42",
      privateKey: PEM,
      webhookSecret: "whs",
    });
    const state = new URL(creds.body.url).searchParams.get("state")!;
    return {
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
    publicationId: body.publication_id as string,
    url: `/linear/oauth/pub/${body.publication_id}/callback?code=c&state=${encodeURIComponent(state)}`,
  };
}

const statusOf = async (provider: Provider, id: string) =>
  (await h.containers[provider].publications.get(id))?.status;
const activeInstalls = (provider: Provider) => h.containers[provider].installations.listByUser(USER, provider);

describe.each(["slack", "github", "linear"] as const)("%s callback", (provider) => {
  it("goes live, and a repeated callback changes nothing", async () => {
    const { publicationId, url } = await readyToCallBack(provider);
    for (let i = 0; i < 2; i++) {
      const res = await h.gateway.request(GATEWAY + url);
      expect(res.status).toBe(302);
      expect(new URL(res.headers.get("location")!).searchParams.get("publication_id")).toBe(publicationId);
    }
    expect(exchanges).toBe(1);
    expect(await statusOf(provider, publicationId)).toBe("live");
    expect(await activeInstalls(provider)).toHaveLength(1);
  });

  it("is refused before contacting the provider when the bot was already unpublished", async () => {
    const { publicationId, url } = await readyToCallBack(provider);
    await h.api(HOME)("DELETE", `/${provider}/publications/${publicationId}`);
    const res = await h.gateway.request(GATEWAY + url);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ details: expect.stringContaining("unpublished") });
    expect(exchanges).toBe(0);
    expect(await statusOf(provider, publicationId)).toBe("unpublished");
    expect(await activeInstalls(provider)).toHaveLength(0);
  });

  it.each(["during the token exchange", "just before the last write"])(
    "leaves the bot unpublished when that happens %s, and a new install can still go live",
    async (moment) => {
      const { publicationId, url } = await readyToCallBack(provider);
      const unpublish = () => h.api(HOME)("DELETE", `/${provider}/publications/${publicationId}`);
      if (moment === "during the token exchange") onExchange = unpublish;
      else onVault = unpublish;
      expect((await h.gateway.request(GATEWAY + url)).status).toBe(500);
      expect(await statusOf(provider, publicationId)).toBe("unpublished");
      expect(await activeInstalls(provider)).toHaveLength(0);

      onExchange = onVault = async () => undefined;
      const again = await readyToCallBack(provider);
      expect((await h.gateway.request(GATEWAY + again.url)).status).toBe(302);
      expect(await statusOf(provider, again.publicationId)).toBe("live");
    },
  );
});

it("does not revive an unpublished row from a late status or credentials write", async () => {
  const { publicationId } = await readyToCallBack("linear");
  const pubs = h.containers.linear.publications;
  await pubs.markUnpublished(publicationId, 1);
  await pubs.updateStatus(publicationId, "awaiting_install");
  await pubs.setCredentials(publicationId, { clientId: "c", clientSecret: "s", webhookSecret: "w" });
  expect(await statusOf("linear", publicationId)).toBe("unpublished");
});
