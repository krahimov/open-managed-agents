import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";

import { server } from "../mocks/server";
import { InShell } from "../test/shell";
import { UsagePage } from "./UsagePage";

const HOUR = 3_600_000;
const report = (since: number, until: number) => ({
  range: { since, until },
  totals: { cost_usd: 1, cache_savings_usd: 0, processed_tokens: 160, uncached_input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 60, reasoning_tokens: 0, calls: 1, sessions: 1 },
  providers: [], daily: [], models: [], harnesses: [],
});

let asked: Array<{ since: number; until: number }>;
beforeEach(() => {
  asked = [];
  server.use(
    http.get("*/v1/sessions", () => HttpResponse.json({ data: [] })),
    http.get("*/v1/usage", ({ request }) => {
      const q = new URL(request.url).searchParams;
      const window = { since: Number(q.get("since")), until: Number(q.get("until")) };
      asked.push(window);
      return HttpResponse.json(report(window.since, window.until));
    }),
  );
});
afterEach(() => void vi.useRealTimers());

const refresh = async () => {
  await screen.findByText("Estimated spend");
  const button = screen.getByRole("button", { name: "Refresh usage" });
  await waitFor(() => expect(button).toBeEnabled());
  asked = [];
  return button;
};

describe("Usage", () => {
  it("asks for the last 24 hours as they are when refreshed, and for the 24 before them", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 22, 0, 0, 10) });
    render(<InShell at="/usage?range=24h"><UsagePage /></InShell>);
    const button = await refresh();

    vi.setSystemTime(Date.UTC(2026, 11, 22, 1, 0, 10));
    fireEvent.click(button);
    const until = Date.UTC(2026, 11, 22, 1, 1, 0);
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(asked).toContainEqual({ since: until - 24 * HOUR, until });
    expect(asked).toContainEqual({ since: until - 48 * HOUR, until: until - 24 * HOUR });
  });

  it("moves a 30-day report on when the UTC day changes", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 22, 23, 59) });
    render(<InShell at="/usage"><UsagePage /></InShell>);
    const button = await refresh();

    vi.setSystemTime(Date.UTC(2026, 11, 23, 0, 1));
    fireEvent.click(button);
    await waitFor(() => expect(asked).toContainEqual({ since: Date.UTC(2026, 10, 24), until: Date.UTC(2026, 11, 24) }));
  });

  it("says a failed feature read is a failure, not that usage is not recorded, and recovers", async () => {
    let up = false;
    server.use(
      http.get("*/v1/server_features", () =>
        up ? HttpResponse.json({ features: ["usage"] }) : HttpResponse.json({ error: "unavailable" }, { status: 503 }),
      ),
    );
    render(<InShell at="/usage"><UsagePage /></InShell>);
    // The hook asks twice before it gives up.
    expect(await screen.findByText("Usage could not be loaded", undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText(/not recorded/)).toBeNull();

    up = true;
    fireEvent.click(screen.getByRole("button", { name: /try again|retry/i }));
    expect(await screen.findByText("Estimated spend")).toBeInTheDocument();
  });

  it("still says so on a server that answers without usage", async () => {
    server.use(http.get("*/v1/server_features", () => HttpResponse.json({ features: [] })));
    render(<InShell at="/usage"><UsagePage /></InShell>);
    expect(await screen.findByText("Usage is not recorded on this server")).toBeInTheDocument();
    expect(asked).toEqual([]);
  });
});
