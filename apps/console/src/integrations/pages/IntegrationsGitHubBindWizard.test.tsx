import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { IntegrationsGitHubBindWizard } from "./IntegrationsGitHubBindWizard";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("resuming a GitHub install", () => {
  it("asks for a form token that brings the browser back to the console", async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") posts.push({ url, body: JSON.parse(String(init.body)) });
      const body = url.endsWith("/form-token")
        ? { publicationId: "pub_1", formToken: "t", manifestStartUrl: "https://gw.test/github/manifest/start/t" }
        : { id: "pub_1", status: "pending_setup", agent_id: "agt_1", environment_id: "env_1", persona: { name: "Bot", avatarUrl: null } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/integrations/github/bind?pub=pub_1"]}>
          <IntegrationsGitHubBindWizard loadAgents={async () => []} loadEnvironments={async () => []} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      url: "/v1/integrations/github/publications/pub_1/form-token",
      body: { returnUrl: `${window.location.origin}/integrations/github` },
    });
  });
});
