// Public pages of an install: GitHub's one-click App creation, and the link a
// publisher hands to a workspace admin who has no account here.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GATEWAY,
  HOME,
  RETURN_URL,
  TEST_PEM,
  USER,
  fakeProviders,
  integrationsHarness,
  readyToCallBack,
  type Harness,
} from "./_helpers/integrations";

let h: Harness;
let net: ReturnType<typeof fakeProviders>;
beforeEach(async () => {
  h = await integrationsHarness();
  net = fakeProviders();
});
afterEach(() => {
  net.restore();
  h.cleanup();
});

const NAME = "Bot & <Co>";
const path = (url: string) => url.slice(GATEWAY.length);

async function start(provider: "slack" | "github") {
  const agent = await h.createAgent(HOME);
  const res = await h.api(HOME)("POST", `/${provider}/start-a1`, {
    agentId: agent.id,
    environmentId: "env_local",
    personaName: NAME,
    returnUrl: RETURN_URL,
  });
  return res.body as { formToken: string; publicationId: string; manifestStartUrl: string; webhookUrl: string };
}
const get = async (p: string) => {
  const res = await h.gateway.request(GATEWAY + p);
  return { status: res.status, html: await res.text() };
};
const submit = async (p: string, body: unknown) => {
  const res = await h.gateway.request(GATEWAY + p, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

describe("creating the GitHub App in one click", () => {
  it("renders a form that posts this bot's manifest to GitHub", async () => {
    const s = await start("github");
    const { status, html } = await get(path(s.manifestStartUrl));
    expect(status).toBe(200);
    expect(html).toContain('action="https://github.com/settings/apps/new"');
    expect(html).toContain("Bot &amp; &lt;Co&gt;");
    expect(html).not.toContain(NAME);
    const manifest = JSON.parse(Buffer.from(/atob\("([^"]+)"\)/.exec(html)![1], "base64").toString("utf8"));
    expect(manifest).toMatchObject({
      hook_attributes: { url: s.webhookUrl },
      setup_url: `${GATEWAY}/github/oauth/pub/${s.publicationId}/callback`,
      redirect_url: `${GATEWAY}/github/manifest/callback`,
    });
    const state = /name="state" value="([^"]+)"/.exec(html)![1];
    expect(await h.containers.linear.jwt.verify(state)).toMatchObject({
      kind: "github.manifest.state",
      publicationId: s.publicationId,
    });
  });

  it("refuses a bad token, and an install that is finished or cancelled", async () => {
    expect((await get("/github/manifest/start/nope")).status).toBe(400);
    const s = await start("github");
    await h.api(HOME)("DELETE", `/github/publications/${s.publicationId}`);
    expect(await get(path(s.manifestStartUrl))).toMatchObject({
      status: 400,
      html: expect.stringContaining("unpublished"),
    });
  });
});

describe.each([
  ["slack", { clientId: "cid", clientSecret: "csec", signingSecret: "ssec" }],
  ["github", { appId: "42", privateKey: TEST_PEM, webhookSecret: "whs" }],
] as const)("the %s admin handoff link", (provider, credentials) => {
  const handoff = async () => {
    const s = await start(provider);
    const link = await h.api(HOME)("POST", `/${provider}/handoff-link`, { formToken: s.formToken });
    expect(link.status).toBe(200);
    return { ...s, page: path(link.body.url as string) };
  };

  it("opens, shows the URLs to register, and its form leads to the provider", async () => {
    const s = await handoff();
    const { status, html } = await get(s.page);
    expect(status).toBe(200);
    expect(html).toContain("Bot &amp; &lt;Co&gt;");
    expect(html).not.toContain(NAME);
    expect(html).toContain(`${GATEWAY}/${provider}/oauth/pub/${s.publicationId}/callback`);
    expect(html).toContain(s.webhookUrl);

    // What the page's own script sends, and where.
    const action = /fetch\("([^"]+)"/.exec(html)![1];
    const formToken = /const TOKEN = "([^"]+)"/.exec(html)![1];
    const done = await submit(action, { formToken, ...credentials });
    expect(done.status).toBe(200);
    expect(done.body.url).toMatch(/^https:\/\/(slack|github)\.com\//);
    const pub = await h.containers[provider].publications.get(s.publicationId);
    expect(pub?.status).toBe("awaiting_install");
  });

  it("offers one-click creation that works", async () => {
    const s = await handoff();
    const { html } = await get(s.page);
    if (provider === "slack") {
      expect(html).toContain('href="https://api.slack.com/apps?new_app=1&amp;manifest_json=');
    } else {
      const link = /href="(\/github\/manifest\/start\/[^"]+)"/.exec(html)![1];
      expect((await get(link)).status).toBe(200);
    }
  });

  it("explains itself once the install is finished or cancelled", async () => {
    const s = await handoff();
    await h.api(HOME)("DELETE", `/${provider}/publications/${s.publicationId}`);
    expect(await get(s.page)).toMatchObject({ status: 400, html: expect.stringContaining("unpublished") });
  });

  it("only accepts credentials with a valid form token", async () => {
    const at = `/${provider}/publications/credentials`;
    expect((await submit(at, { formToken: "nope", ...credentials })).status).toBe(400);
    expect((await submit(at, credentials)).status).toBe(400);
    expect((await submit(at, "not json")).status).toBe(400);
  });

  it("cannot be used to mint a form token for someone else's install", async () => {
    const s = await start(provider);
    const res = await submit(`/${provider}/publications/credentials`, {
      formToken: "x",
      ...credentials,
      kind: "reissue_form_token",
      publicationId: s.publicationId,
      userId: USER,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("credentials_form");
  });
});

it("a token for the other provider does not open the page", async () => {
  const s = await start("slack");
  expect((await get(`/github-setup/${s.formToken}`)).status).toBe(400);
});

it("a live install's old link does not start a second App", async () => {
  const { url } = await readyToCallBack(h, "github");
  const state = new URL(GATEWAY + url).searchParams.get("state")!;
  const { publicationId, appOmaId, userId } = await h.containers.linear.jwt.verify<Record<string, string>>(state);
  const formToken = await h.containers.linear.jwt.sign(
    { kind: "github.pub.form", publicationId, appOmaId, userId, returnUrl: RETURN_URL },
    60,
  );
  expect((await h.gateway.request(GATEWAY + url)).status).toBe(302);
  expect((await get(`/github/manifest/start/${formToken}`)).status).toBe(400);
});
