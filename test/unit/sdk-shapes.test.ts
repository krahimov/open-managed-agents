// The SDK's declared shapes against what the API actually returns.
import { expect, it } from "vitest";
import { OpenMA } from "../../packages/sdk/src/index";

function client(body: unknown) {
  const urls: URL[] = [];
  const oma = new OpenMA({
    apiKey: "k", baseUrl: "https://x.test",
    fetch: (async (url: string) => { urls.push(new URL(url)); return Response.json(body); }) as typeof fetch,
  });
  return { oma, urls };
}

it("pages agents and filters them by archive state", async () => {
  const { oma, urls } = client({ data: [{ id: "a" }], next_cursor: "c2", has_more: true });
  expect((await oma.agents.list({ archived: false, limit: 1 })).next_page).toBe("c2");
  await oma.agents.list({ archived: true, cursor: "c2" });
  await oma.agents.list();
  expect(urls.map((u) => u.search)).toEqual(["?limit=1&status=active", "?cursor=c2&status=archived", ""]);
});

it("gives sessions their agent_id", async () => {
  const row = { id: "s", agent: { id: "a", version: 2 }, title: null, status: "idle" };
  expect((await client({ data: [row], next_page: "p" }).oma.sessions.list())).toMatchObject({
    data: [{ agent_id: "a" }], next_page: "p",
  });
  expect((await client(row).oma.sessions.get("s")).agent_id).toBe("a");
});

it("gives stored events a data object on either server", async () => {
  const flat = { seq: 1, type: "agent.message", id: "e", content: [] };
  const wrapped = { seq: 1, type: "agent.message", ts: 5, data: { type: "agent.message", id: "e", content: [] } };
  for (const row of [flat, wrapped]) {
    const { data } = await client({ data: [row], has_more: false }).oma.sessions.events("s");
    expect(data[0]).toMatchObject({ seq: 1, data: { type: "agent.message", id: "e", content: [] } });
  }
});
