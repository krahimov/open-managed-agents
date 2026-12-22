// The Composio catalog is larger than one page: what is on a later page must
// be reachable, by search and by paging, here and in the agent form's picker.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configure, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { useState } from "react";

import { server } from "../mocks/server";
import { InShell } from "../test/shell";
import { AppsSection } from "./agents/form/CapabilitySections";
import type { FormState } from "./agents/form/model";
import { IntegrationsApps } from "./IntegrationsApps";
import { installDomShims } from "./session-detail/test-page";

vi.mock("../integrations/api/client", () => {
  const none = { listInstallations: async () => [] };
  return {
    IntegrationsApi: class {
      slack = none;
      github = none;
      linear = none;
    },
  };
});

const app = (slug: string, name: string, category = { id: "crm", name: "CRM" }) => ({ slug, name, meta: { description: `${name} tools`, categories: [category] } });
const FIRST = [app("alpha", "Alpha"), app("beta", "Beta", { id: "dev-tools", name: "Dev tools" })];
const LATER = [app("zulu", "Zulu"), app("both", "Both", { id: "crm", name: "CRM" })];
let asked: Array<Record<string, string>>;

beforeAll(() => {
  installDomShims();
  // The search waits for a pause in typing before it asks; leave room for a busy machine.
  configure({ asyncUtilTimeout: 4000 });
});

beforeEach(() => {
  asked = [];
  server.use(
    http.get("*/v1/vaults", () => HttpResponse.json({ data: [] })),
    http.get("*/v1/composio/status", () => HttpResponse.json({ configured: true, source: "platform" })),
    http.get("*/v1/composio/toolkits", ({ request }) => {
      const q = Object.fromEntries(new URL(request.url).searchParams);
      asked.push(q);
      if (q.q) return HttpResponse.json({ items: [...FIRST, ...LATER].filter((a) => a.name.toLowerCase().includes(q.q.toLowerCase())), total_items: 1 });
      if (q.category) return HttpResponse.json({ items: [FIRST[0], ...LATER], total_items: 3 });
      if (q.cursor === "p2") return HttpResponse.json({ items: LATER, total_items: 2591 });
      return HttpResponse.json({ items: FIRST, total_items: 2591, next_cursor: "p2" });
    }),
  );
});

function Picker() {
  const [search, setSearch] = useState("");
  const [toolkits, setToolkits] = useState<string[]>([]);
  return (
    <AppsSection
      form={{ composioToolkits: toolkits } as unknown as FormState}
      search={search}
      setSearch={setSearch}
      connections={{}}
      connecting={null}
      composioConfigured
      composioStatusLoading={false}
      onComposioConnected={() => undefined}
      onToggle={(e) => setToolkits((t) => (t.includes(e.slug) ? t.filter((s) => s !== e.slug) : [...t, e.slug]))}
      onConnect={() => undefined}
    />
  );
}

describe.each([
  ["the Apps page", () => <IntegrationsApps />],
  ["the agent form's picker", () => <Picker />],
])("%s", (_name, page) => {
  it("says how much of the catalog is loaded, and loads the rest", async () => {
    render(<InShell>{page()}</InShell>);
    expect((await screen.findAllByText(/of 2,591/)).length).toBeGreaterThan(0);
    expect(screen.queryByText("Zulu")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Zulu")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("finds an app that is on a later page", async () => {
    render(<InShell>{page()}</InShell>);
    await screen.findByText("Alpha");
    await userEvent.type(screen.getByPlaceholderText("Search apps"), "zulu");
    expect(await screen.findByText("Zulu")).toBeInTheDocument();
    expect(screen.queryByText("Alpha")).toBeNull();
    // One request for the word, not one for every letter.
    expect(asked.filter((q) => q.q).map((q) => q.q)).toEqual(["zulu"]);
  });

  it("says so when a search could not be answered", async () => {
    render(<InShell>{page()}</InShell>);
    await screen.findByText("Alpha");
    server.use(http.get("*/v1/composio/toolkits", () => HttpResponse.json({ error: "down" }, { status: 502 })));
    await userEvent.type(screen.getByPlaceholderText("Search apps"), "alp");
    expect(await screen.findByText("Only the apps loaded so far were searched.")).toBeInTheDocument();
    expect(screen.getByText("Alpha")).toBeInTheDocument();
  });
});

it("asks the server for a category, and shows what it finds under it", async () => {
  render(<InShell><IntegrationsApps /></InShell>);
  await screen.findByText("Alpha");
  await userEvent.click(screen.getByRole("button", { name: /Category/ }));
  await userEvent.click(await screen.findByRole("option", { name: /CRM/ }));
  expect(await screen.findByText("Both")).toBeInTheDocument();
  await waitFor(() => expect(asked.at(-1)).toMatchObject({ category: "crm" }));
  expect(screen.queryByText("Beta")).toBeNull();
});

it("keeps an app picked through a search listed, so it can be taken off again", async () => {
  render(<InShell><Picker /></InShell>);
  await screen.findByText("Alpha");
  const search = screen.getByPlaceholderText("Search apps");
  await userEvent.type(search, "zulu");
  await screen.findByText("Zulu");
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Add" })).toHaveLength(1));
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.clear(search);
  expect(await screen.findByText("Alpha")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Added" }));
  expect(screen.queryByText("Zulu")).toBeNull();
});
