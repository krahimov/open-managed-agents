import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { http, HttpResponse } from "msw";

import { toast } from "sonner";
import { ModelCardsList } from "./ModelCardsList";
import { server } from "../mocks/server";
import { SERVER_FEATURE_KEYS, SERVER_FEATURES_QUERY_KEY, type ServerFeature } from "../lib/server-features";

vi.mock("../lib/clerk-auth", () => ({ getClerkBearerToken: vi.fn(async () => null) }));

beforeAll(() => {
  // The provider choice cards measure themselves.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

function show(features: readonly ServerFeature[] = SERVER_FEATURE_KEYS) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(SERVER_FEATURES_QUERY_KEY, { features: new Set(features), source: "server" });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ModelCardsList />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const CARD = {
  id: "mc_0",
  provider: "ant",
  model_id: "claude-sonnet-4-6",
  model: "claude-sonnet-4-6",
  api_key_preview: "…abcd",
  is_default: true,
  created_at: "2026-11-01T00:00:00Z",
};

/** Every list the page reads answers (empty unless `cards`), and the usage report too. */
function workspace(cards: unknown[] = []) {
  const asked: string[] = [];
  server.use(
    http.get("*/v1/*", ({ request }) => {
      const path = new URL(request.url).pathname;
      asked.push(path);
      if (path === "/v1/usage") return HttpResponse.json({ totals: {}, models: [], range: { since: 0, until: 30 * 86_400_000 } });
      if (path === "/v1/model_cards") return HttpResponse.json({ data: cards });
      return HttpResponse.json({ data: [] });
    }),
  );
  return asked;
}

describe("Models", () => {
  it("Add is disabled while the POST is in flight: a double click sends one request", async () => {
    workspace();
    const creates: unknown[] = [];
    let release: () => void = () => {};
    server.use(
      http.post("*/v1/model_cards", async ({ request }) => {
        creates.push(await request.json());
        await new Promise<void>((r) => (release = r));
        return HttpResponse.json({ id: "mc_1", probe: { ok: null } });
      }),
    );
    show();

    // An empty workspace offers the one button, in its empty state.
    fireEvent.click(await screen.findByRole("button", { name: "New model" }));
    fireEvent.change(await screen.findByLabelText("Model ID"), { target: { value: "claude-opus-5-5" } });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-ant-test-key-123456" } });

    const add = screen.getByRole("button", { name: "Add model" });
    fireEvent.click(add);
    fireEvent.click(add);
    await waitFor(() => expect(screen.getByRole("button", { name: /Adding…/ })).toBeDisabled());
    await waitFor(() => expect(creates).toHaveLength(1));

    release();
    await waitFor(() => expect(screen.queryByRole("button", { name: /Adding…/ })).not.toBeInTheDocument());
    expect(creates).toHaveLength(1);
  });

  it.each([
    ["Provider returned HTTP 404", "Model saved, but it could not be verified: Provider returned HTTP 404"],
    ["Provider returned HTTP 401: bad key", "Model saved, but the key did not work: Provider returned HTTP 401: bad key"],
  ])("blames the key only when the provider refused it (%s)", async (message, said) => {
    const warned = vi.spyOn(toast, "warning");
    workspace();
    server.use(http.post("*/v1/model_cards", () => HttpResponse.json({ id: "mc_1", probe: { ok: false, message } })));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "New model" }));
    fireEvent.change(await screen.findByLabelText("Model ID"), { target: { value: "claude-opus-5-5" } });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-ant-test-key-123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    await waitFor(() => expect(warned).toHaveBeenCalledWith(said));
    warned.mockRestore();
  });

  it("leaves out recent spend where the server keeps no usage, and never asks for it", async () => {
    const asked = workspace([CARD]);
    show(["workspace_access"]);
    expect(await screen.findByText("Used by")).toBeInTheDocument();
    expect(screen.queryByText(/Last \d+ days/)).not.toBeInTheDocument();
    expect(asked).not.toContain("/v1/usage");
  });

  it("reads recent spend per model where the server keeps usage", async () => {
    const asked = workspace([CARD]);
    show();
    expect(await screen.findByText("Used by")).toBeInTheDocument();
    await waitFor(() => expect(asked).toContain("/v1/usage"));
  });

  describe("editing where a model is served from", () => {
    const GATEWAY = {
      ...CARD,
      provider: "oai-compatible",
      model_id: "my-handle",
      model: "example-model",
      base_url: "https://proxy.example.com",
      custom_headers: { "X-Color": "red" },
    };
    /** Opens the card's edit dialog; `save` answers what was posted. */
    const edit = async (card: Record<string, unknown>) => {
      workspace([card]);
      const sent: Array<Record<string, unknown>> = [];
      server.use(
        http.post("*/v1/model_cards/mc_0", async ({ request }) => {
          sent.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json({});
        }),
      );
      show();
      fireEvent.click(await screen.findByText("my-handle"));
      await screen.findByRole("button", { name: "Save model" });
      return async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save model" }));
        await waitFor(() => expect(sent).toHaveLength(1));
        return sent[0];
      };
    };

    it("a cleared base URL and last header are removed, and the key is left alone", async () => {
      const save = await edit(GATEWAY);
      fireEvent.change(screen.getByDisplayValue("https://proxy.example.com"), { target: { value: "" } });
      fireEvent.change(screen.getByDisplayValue("red"), { target: { value: "" } });
      const body = await save();
      expect(body).toMatchObject({ base_url: null, custom_headers: null });
      expect(body).not.toHaveProperty("api_key");
    });

    it("choosing a direct provider stops routing through the old proxy", async () => {
      const save = await edit(GATEWAY);
      fireEvent.click(screen.getByRole("radio", { name: /direct from OpenAI/ }));
      expect(await save()).toMatchObject({ provider: "oai", base_url: null, custom_headers: null });
    });

    it("trying another provider and coming back keeps the endpoint", async () => {
      const save = await edit(GATEWAY);
      fireEvent.click(screen.getByRole("radio", { name: /direct from OpenAI/ }));
      fireEvent.click(screen.getByRole("radio", { name: /DeepSeek, Groq/ }));
      expect(await save()).toMatchObject({
        model: "example-model",
        base_url: "https://proxy.example.com",
        custom_headers: { "X-Color": "red" },
      });
    });

    it("shows an endpoint still stored on a direct provider, and keeps it until someone clears it", async () => {
      // What switching to OpenAI used to leave behind.
      const save = await edit({ ...GATEWAY, provider: "oai" });
      expect(screen.getByRole("textbox", { name: "Base URL" })).toHaveValue("https://proxy.example.com");
      expect(await save()).toMatchObject({ base_url: "https://proxy.example.com", custom_headers: { "X-Color": "red" } });
    });
  });
});
