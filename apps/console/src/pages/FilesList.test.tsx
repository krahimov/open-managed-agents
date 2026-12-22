import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";

import { server } from "../mocks/server";
import { InShell } from "../test/shell";
import { FilesList } from "./FilesList";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), success: vi.fn() }) }));

// The end of the list coming into view, which asks for the next page.
let reachEnd: () => void;
class Observer {
  constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
    reachEnd = () => cb([{ isIntersecting: true }]);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
class Sizes {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const file = (n: number) => ({ id: `f${n}`, filename: `report-${n}.csv`, size_bytes: 10, media_type: "text/csv", created_at: "2026-12-01T00:00:00Z" });
let files: ReturnType<typeof file>[];
let cursors: Array<string | null>;

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("ResizeObserver", Sizes);
  files = [4, 3, 2, 1].map(file);
  cursors = [];
  // Two to a page, newest first; a cursor whose row is gone is refused.
  server.use(
    http.get("*/v1/sessions", () => HttpResponse.json({ data: [] })),
    http.get("*/v1/files", ({ request }) => {
      const before = new URL(request.url).searchParams.get("before_id");
      cursors.push(before);
      const at = before ? files.findIndex((f) => f.id === before) : -1;
      if (before && at < 0) return HttpResponse.json({ error: "Unknown file cursor" }, { status: 400 });
      const data = files.slice(at + 1, at + 3);
      return HttpResponse.json({ data, has_more: at + 3 < files.length, first_id: data[0]?.id, last_id: data.at(-1)?.id });
    }),
  );
});

describe("Files, when there are more than one page", () => {
  it("says a search covered only the newest files, and searches older ones when asked", async () => {
    render(<InShell><FilesList /></InShell>);
    await screen.findByText("report-4.csv");
    fireEvent.change(screen.getByPlaceholderText("Search files"), { target: { value: "report-1" } });
    expect(await screen.findByText("Only the newest 2 files were searched. There are older ones.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Search older files" }));
    expect(await screen.findByText("report-1.csv")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Search older files" })).toBeNull();
  });

  it("says so beside matches too", async () => {
    render(<InShell><FilesList /></InShell>);
    await screen.findByText("report-4.csv");
    fireEvent.change(screen.getByPlaceholderText("Search files"), { target: { value: "report" } });
    expect(await screen.findByText("Only the newest 2 files were searched.")).toBeInTheDocument();
  });

  it("reads the list again when the file it would continue from was deleted meanwhile", async () => {
    render(<InShell><FilesList /></InShell>);
    await screen.findByText("report-3.csv");
    files = files.filter((f) => f.id !== "f3");
    act(() => reachEnd());
    await waitFor(() => expect(screen.queryByText("report-3.csv")).toBeNull());
    expect(await screen.findByText("report-2.csv")).toBeInTheDocument();
    act(() => reachEnd());
    expect(await screen.findByText("report-1.csv")).toBeInTheDocument();
    expect(cursors).toEqual([null, "f3", null, "f2"]);
  });
});
