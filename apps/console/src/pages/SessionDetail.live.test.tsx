// What the session page shows while a session runs, from the events both
// runtimes send: a stopped reply, a queued message that ran while the page
// was disconnected, a history longer than one page, and the trajectory of a
// session that has moved on since the page opened.
import { act } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { installDomShims, mountSession, newRig, rigApi, type PageRig } from "./session-detail/test-page";

const api = vi.hoisted(() => vi.fn());
const stream = vi.hoisted(() => vi.fn());
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  useApi: () => ({ api, streamEvents: stream }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

beforeAll(installDomShims);

let rig: PageRig;
beforeEach(() => {
  rig = newRig();
  rigApi(api, rig);
  stream.mockReset();
});

type Ev = Record<string, unknown>;
const emit = (...events: Ev[]) =>
  act(async () => {
    const send = stream.mock.calls.at(-1)![1] as (e: Ev) => void;
    for (const e of events) send(e);
  });
const said = (id: string, text: string, extra: Ev = {}): Ev => ({ type: "user.message", id, content: [{ type: "text", text }], ...extra });
const idle = (id: string, extra: Ev = {}): Ev => ({ type: "session.status_idle", id, stop_reason: { type: "end_turn" }, ...extra });
const running = (id: string): Ev => ({ type: "session.status_running", id });
const pending = (id: string, text: string): Ev => ({
  type: "system.user_message_pending",
  pending_seq: 1,
  event_id: id,
  session_thread_id: "sthr_primary",
  event: said(id, text),
});

describe("a reply that was stopped", () => {
  beforeEach(async () => {
    rig.history = [said("u1", "Write a draft")];
    mountSession();
    await screen.findByText("Write a draft");
  });

  it("goes when the runtime says it was aborted", async () => {
    await emit(
      running("r1"),
      { type: "agent.message_stream_start", message_id: "m" },
      { type: "agent.message_chunk", message_id: "m", delta: "partial text" },
      { type: "agent.thinking_stream_start", thinking_id: "t" },
      { type: "agent.tool_use_input_stream_start", tool_use_id: "c", tool_name: "bash" },
    );
    expect(screen.getByText("partial text")).toBeInTheDocument();
    await emit(
      { type: "agent.message_stream_end", message_id: "m", status: "aborted" },
      { type: "agent.thinking_stream_end", thinking_id: "t", status: "aborted" },
      { type: "agent.tool_use_input_stream_end", tool_use_id: "c", status: "aborted" },
    );
    expect(screen.queryByText("partial text")).toBeNull();
    expect(screen.queryByText("Thinking…")).toBeNull();
    expect(screen.queryByText("Preparing the call…")).toBeNull();
  });

  it("goes when its turn ends without a word about it", async () => {
    await emit(running("r1"), { type: "agent.message_chunk", message_id: "m", delta: "partial text" }, idle("i1"));
    expect(screen.queryByText("partial text")).toBeNull();
    expect(screen.queryByLabelText("Writing")).toBeNull();
  });

  it("does not go when an older turn's end, or another thread's, arrives", async () => {
    await emit(
      { ...running("r1"), seq: 9 },
      { type: "agent.message_chunk", message_id: "m", delta: "partial text" },
      idle("old", { seq: 4 }),
      idle("sub", { seq: 10, session_thread_id: "sthr_other" }),
    );
    expect(screen.getByText("partial text")).toBeInTheDocument();
  });

  it("a completed one stays until its message is in the log", async () => {
    await emit(
      running("r1"),
      { type: "agent.message_chunk", message_id: "m", delta: "whole text" },
      { type: "agent.message_stream_end", message_id: "m", status: "completed" },
    );
    expect(screen.getByText("whole text")).toBeInTheDocument();
    await emit({ type: "agent.message", id: "a1", message_id: "m", content: [{ type: "text", text: "whole text" }] }, idle("i1"));
    expect(screen.getAllByText("whole text")).toHaveLength(1);
  });
});

describe("a queued message", () => {
  it("is not still queued when the page missed its promotion", async () => {
    rig.history = [said("u1", "first")];
    mountSession();
    await screen.findByText("first");
    await emit(pending("u2", "second"));
    expect(screen.getAllByText("second")).toHaveLength(1);
    // Reconnected: the log is replayed, the promotion frame is not.
    await emit(said("u1", "first"), said("u2", "second"), running("r"), idle("i"));
    expect(screen.getAllByText("second")).toHaveLength(1);
    expect(screen.queryByText(/Queued/)).toBeNull();
  });

  it("is not brought back by a slow read of the queue, which keeps what is newer", async () => {
    let answer: (v: unknown) => void = () => {};
    rig.onGet = (path) => (path.endsWith("/pending") ? new Promise((resolve) => (answer = resolve)) : undefined);
    mountSession();
    await waitFor(() => expect(api).toHaveBeenCalledWith("/v1/sessions/sess-1/pending", expect.anything()));
    await emit({ type: "system.user_message_promoted", event_id: "u1", pending_seq: 1 }, said("u1", "ran already"), pending("u3", "newer"));
    const row = (id: string, text: string, n: number) => ({ pending_seq: n, enqueued_at: n, event_id: id, session_thread_id: "sthr_primary", cancelled_at: null, data: said(id, text) });
    await act(async () => answer({ data: [row("u1", "ran already", 1), row("u2", "still waiting", 2)] }));
    expect(screen.getAllByText("ran already")).toHaveLength(1);
    expect(screen.getByText("still waiting")).toBeInTheDocument();
    expect(screen.getByText("newer")).toBeInTheDocument();
  });
});

describe("a history longer than one page, with no live stream", () => {
  const reads = () => api.mock.calls.map((c) => String(c[0])).filter((p) => p.includes("/events?"));

  it("is read to the end when the server only says there is more", async () => {
    rig.onGet = (path) => {
      if (!path.includes("/events?")) return undefined;
      return path.includes("after_seq=0")
        ? { data: [{ ...said("u1", "oldest"), seq: 1 }, idle("i1", { seq: 200 })], has_more: true }
        : { data: [{ ...said("u2", "newest"), seq: 201 }], has_more: false };
    };
    mountSession();
    expect(await screen.findByText("newest")).toBeInTheDocument();
    expect(screen.getByText("oldest")).toBeInTheDocument();
    expect(reads()).toHaveLength(2);
    expect(reads()[1]).toContain("after_seq=200");
  });

  it("says a part is missing when the next page fails, until the stream delivers it", async () => {
    rig.onGet = (path) => {
      if (!path.includes("/events?")) return undefined;
      if (!path.includes("after_seq=0")) throw new Error("offline");
      return { data: [{ ...said("u1", "oldest"), seq: 1 }], has_more: true };
    };
    mountSession();
    expect(await screen.findByText("Part of this session's history could not be loaded")).toBeInTheDocument();
    await emit(said("u1", "oldest"), said("u2", "newest"));
    expect(screen.queryByText("Part of this session's history could not be loaded")).toBeNull();
  });
});

describe("the trajectory", () => {
  it("is read again, once, when the turn ended before the page could see it running", async () => {
    let answer: unknown = { outcome: "running", summary: { num_turns: 0 }, events: [] };
    rig.history = [said("u1", "Quick one"), running("r1"), idle("i1")];
    rig.onGet = (path) => {
      if (!path.endsWith("/trajectory")) return undefined;
      const now = answer;
      answer = { outcome: "running", summary: { num_turns: 1 }, events: [{}] };
      return now;
    };
    mountSession();
    await screen.findByText("Quick one");
    const count = () => api.mock.calls.filter((c) => String(c[0]).endsWith("/trajectory")).length;
    await waitFor(() => expect(count()).toBe(2));
    // Still "running": that is the server's answer, not a reason to keep asking.
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(count()).toBe(2);
  });

  it("is the session as it is now when the viewer opens, and cannot be downloaded before", async () => {
    let current: unknown = { outcome: "running", summary: { num_turns: 0 }, events: [] };
    let hold: Promise<void> | null = null;
    rig.onGet = (path) => (path.endsWith("/trajectory") ? (hold ? hold.then(() => current) : current) : undefined);
    mountSession();
    await screen.findByRole("textbox");
    const count = () => api.mock.calls.filter((c) => String(c[0]).endsWith("/trajectory")).length;
    expect(count()).toBe(1);

    current = { outcome: "success", summary: { num_turns: 2 }, events: [{}, {}] };
    await emit(running("r1"));
    await emit(idle("i1"));
    expect(count()).toBe(2);

    let release: () => void = () => {};
    hold = new Promise((resolve) => (release = resolve));
    await userEvent.click(screen.getByRole("button", { name: /Session actions/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /trajectory/i }));
    const dialog = await screen.findByRole("dialog");
    expect(count()).toBe(3);
    expect(within(dialog).getByRole("button", { name: /Download JSON/ })).toBeDisabled();
    await act(async () => release());
    expect(within(dialog).getByRole("button", { name: /Download JSON/ })).toBeEnabled();
    expect(within(dialog).getByText("Succeeded")).toBeInTheDocument();
  });
});
