import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";

import { LoadMoreSentinel } from "../components/DataTable";
import { server } from "../mocks/server";
import { useInfiniteApiQuery } from "./useApiQuery";

/** The end of the list is on screen all the time. */
class AlwaysInView {
  constructor(private readonly seen: (entries: Array<{ isIntersecting: boolean }>) => void) {}
  observe() {
    queueMicrotask(() => this.seen([{ isIntersecting: true }]));
  }
  disconnect() {}
  unobserve() {}
}

beforeEach(() => vi.stubGlobal("IntersectionObserver", AlwaysInView));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function List() {
  const list = useInfiniteApiQuery<{ id: string }>("/v1/things");
  return (
    <>
      {list.items.map((row) => <p key={row.id}>{row.id}</p>)}
      {list.hasMore && <LoadMoreSentinel loading={list.isLoadingMore} onLoadMore={list.loadMore} />}
    </>
  );
}

it("waits before asking again for a page that failed, and then gets it", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let asked = 0;
  let up = false;
  server.use(
    http.get("*/v1/things", ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor");
      if (!cursor) return HttpResponse.json({ data: [{ id: "one" }], next_cursor: "c1" });
      asked += 1;
      return up ? HttpResponse.json({ data: [{ id: "two" }] }) : new HttpResponse("down", { status: 503 });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <List />
    </QueryClientProvider>,
  );
  await screen.findByText("one");
  await waitFor(() => expect(asked).toBe(1));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(asked).toBe(1);

  up = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await screen.findByText("two")).toBeInTheDocument();
  expect(asked).toBe(2);
});
