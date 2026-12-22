// Unpublishing is final. A provider's OAuth / install callback that arrives
// late, twice, or while the person is unpublishing must not bring the bot back.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GATEWAY,
  HOME,
  USER,
  fakeProviders,
  integrationsHarness,
  readyToCallBack,
  type Harness,
  type Provider,
} from "./_helpers/integrations";

let h: Harness;
let net: ReturnType<typeof fakeProviders>;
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
  net = fakeProviders(async () => {
    exchanges += 1;
    await onExchange();
  });
});
afterEach(() => {
  net.restore();
  h.cleanup();
});

const statusOf = async (provider: Provider, id: string) =>
  (await h.containers[provider].publications.get(id))?.status;
const activeInstalls = (provider: Provider) => h.containers[provider].installations.listByUser(USER, provider);

describe.each(["slack", "github", "linear"] as const)("%s callback", (provider) => {
  it("goes live, and a repeated callback changes nothing", async () => {
    const { publicationId, url } = await readyToCallBack(h, provider);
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
    const { publicationId, url } = await readyToCallBack(h, provider);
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
      const { publicationId, url } = await readyToCallBack(h, provider);
      const unpublish = () => h.api(HOME)("DELETE", `/${provider}/publications/${publicationId}`);
      if (moment === "during the token exchange") onExchange = unpublish;
      else onVault = unpublish;
      expect((await h.gateway.request(GATEWAY + url)).status).toBe(500);
      expect(await statusOf(provider, publicationId)).toBe("unpublished");
      expect(await activeInstalls(provider)).toHaveLength(0);

      onExchange = onVault = async () => undefined;
      const again = await readyToCallBack(h, provider);
      expect((await h.gateway.request(GATEWAY + again.url)).status).toBe(302);
      expect(await statusOf(provider, again.publicationId)).toBe("live");
    },
  );
});

it("does not revive an unpublished row from a late status or credentials write", async () => {
  const { publicationId } = await readyToCallBack(h, "linear");
  const pubs = h.containers.linear.publications;
  await pubs.markUnpublished(publicationId, 1);
  await pubs.updateStatus(publicationId, "awaiting_install");
  await pubs.setCredentials(publicationId, { clientId: "c", clientSecret: "s", webhookSecret: "w" });
  expect(await statusOf("linear", publicationId)).toBe("unpublished");
});
