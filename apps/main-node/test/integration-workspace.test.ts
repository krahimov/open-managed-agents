// An install belongs to the workspace selected in the console, all the way to
// the session it opens, for someone who is a member of more than one.

import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildNodeProvidersForRequest } from "../src/lib/node-install-bridge.js";
import {
  GATEWAY,
  HOME,
  OTHER,
  USER,
  fakeProviders,
  integrationsHarness,
  readyToCallBack,
  type Harness,
} from "./_helpers/integrations";

let h: Harness;
let net: ReturnType<typeof fakeProviders>;
let exchanges: number;
beforeEach(async () => {
  exchanges = 0;
  h = await integrationsHarness();
  net = fakeProviders(async () => {
    exchanges += 1;
  });
});
afterEach(() => {
  net.restore();
  h.cleanup();
});

const vaultCount = async (tenantId: string) => (await h.vaults.list({ tenantId })).length;
const leave = (tenantId: string) =>
  h.sql.prepare(`DELETE FROM membership WHERE user_id = ? AND tenant_id = ?`).bind(USER, tenantId).run();

describe.each(["slack", "github", "linear"] as const)("a %s install", (provider) => {
  it("lands in the selected workspace, whatever tenant the browser names", async () => {
    const { publicationId, agentId, url } = await readyToCallBack(h, provider, OTHER, { tenantId: HOME });
    const res = await h.gateway.request(GATEWAY + url);
    expect(res.status).toBe(302);
    const pub = (await h.containers[provider].publications.get(publicationId))!;
    expect(pub).toMatchObject({ tenantId: OTHER, status: "live" });
    const install = (await h.containers[provider].installations.get(pub.installationId))!;
    expect(install.tenantId).toBe(OTHER);
    expect(await h.vaults.get({ tenantId: OTHER, vaultId: install.vaultId! })).toBeTruthy();
    expect(await vaultCount(HOME)).toBe(0);
    // The agent only exists in this workspace, so a session opened anywhere
    // else would fail to find it.
    expect(await h.agents.get({ tenantId: OTHER, agentId })).toBeTruthy();
  });

  it("is refused when the person left that workspace before finishing", async () => {
    const { publicationId, url } = await readyToCallBack(h, provider, OTHER);
    await leave(OTHER);
    const res = await h.gateway.request(GATEWAY + url);
    expect(res.status).toBe(500);
    expect(exchanges).toBe(0);
    expect((await h.containers[provider].publications.get(publicationId))?.status).not.toBe("live");
    expect(await vaultCount(HOME)).toBe(0);
  });
});

it("a Linear personal token is stored in the selected workspace", async () => {
  const agent = await h.createAgent(OTHER);
  const res = await h.api(OTHER)("POST", "/linear/personal-token", {
    agentId: agent.id,
    environmentId: "env_local",
    personaName: "Bot",
    patToken: "lin_api_fake",
    tenantId: HOME,
  });
  expect(res.status).toBe(200);
  expect((await h.containers.linear.publications.get(res.body.publicationId))?.tenantId).toBe(OTHER);
  expect([await vaultCount(OTHER), await vaultCount(HOME)]).toEqual([1, 0]);
});

it("a signed GitHub webhook opens the session, and refreshes the token, in that workspace", async () => {
  const { publicationId, agentId, url } = await readyToCallBack(h, "github", OTHER);
  expect((await h.gateway.request(GATEWAY + url)).status).toBe(302);
  const pub = (await h.containers.github.publications.get(publicationId))!;
  const install = (await h.containers.github.installations.get(pub.installationId))!;
  const rawBody = JSON.stringify({
    action: "labeled",
    label: { name: "bot" },
    installation: { id: 77 },
    repository: { id: 1, name: "api", full_name: "acme/api" },
    sender: { id: 99, login: "alice" },
    issue: { id: 1, number: 5, title: "Broken", state: "open", assignees: [], labels: [{ name: "bot" }] },
  });
  const signature = createHmac("sha256", "whs").update(rawBody).digest("hex");
  net.restore();
  net = fakeProviders(undefined, { githubToken: "ghs_rotated" });
  const out = await buildNodeProvidersForRequest(h.bridge, GATEWAY).github.handleWebhook({
    providerId: "github",
    installationId: install.appId,
    deliveryId: "d1",
    headers: { "x-github-event": "issues", "x-hub-signature-256": `sha256=${signature}` },
    rawBody,
  });
  expect(out).toMatchObject({ handled: true });
  expect(await h.sessions.get({ tenantId: OTHER, sessionId: out.sessionId! })).toMatchObject({ agent_id: agentId });
  expect(h.appended).toEqual([expect.objectContaining({ sessionId: out.sessionId, tenantId: OTHER })]);
  const saved = await h.credentials.list({ tenantId: OTHER, vaultId: install.vaultId! });
  expect(saved.map((c) => (c.auth as { token?: string }).token)).toEqual(["ghs_rotated", "ghs_rotated"]);
});
