import { afterEach, describe, expect, it, vi } from "vitest";
import { probeModelCard } from "../src/lib/model-card-probe";

// Live 2026-11-09: creating gpt-6.1-sol / gpt-6-astra cards with a working
// key toasted "the key didn't work" — the 1-token probe 400s on reasoning
// models because they spend the budget thinking.

const card = { provider: "oai", model: "gpt-6.1-sol", apiKey: "sk-test", baseUrl: null, customHeaders: null };
const reply = (status: number, message: string) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message } }), { status })));

afterEach(() => vi.unstubAllGlobals());

describe("probeModelCard", () => {
  it("passes a reasoning model that ran out of output tokens", async () => {
    reply(400, "Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_tokens.");
    expect(await probeModelCard(card)).toEqual({ ok: true });
  });

  it("still fails a rejected key", async () => {
    reply(401, "Incorrect API key provided");
    expect(await probeModelCard(card)).toMatchObject({ ok: false, message: expect.stringContaining("401") });
  });

  it("still fails other bad requests", async () => {
    reply(400, "The model `gpt-nope` does not exist");
    expect(await probeModelCard(card)).toMatchObject({ ok: false });
  });

  it("checks the same URL a turn will call", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { urls.push(url); return new Response("{}"); }));
    for (const [provider, baseUrl] of [
      ["oai-compatible", "https://gw.example/v1"], ["oai-compatible", "https://gw.example/v1/"],
      ["oai-compatible", "https://gw.example/openai"], ["oai", null],
      ["ant-compatible", "https://gw.example/v1"], ["ant-compatible", "https://gw.example/"], ["ant", null],
    ] as const) {
      await probeModelCard({ ...card, provider, baseUrl });
    }
    expect(urls).toEqual([
      "https://gw.example/v1/chat/completions", "https://gw.example/v1/chat/completions",
      "https://gw.example/openai/chat/completions", "https://api.openai.com/v1/chat/completions",
      "https://gw.example/v1/messages", "https://gw.example/v1/messages", "https://api.anthropic.com/v1/messages",
    ]);
  });
});
