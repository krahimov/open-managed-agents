// Ordering rules of the Postgres hub, without Postgres: the log and the
// NOTIFY deliveries are fakes the test controls. pg-fanout.test.ts runs the
// real thing.

import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@open-managed-agents/shared";
import { PgEventStreamHub } from "../src/lib/pg-event-stream-hub";

type Ev = SessionEvent & { seq?: number };
const SID = "sess";
const ev = (seq: number, type = "agent.message") => ({ type, seq }) as unknown as Ev;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function setup(opts: { fetchDelay?: (after: number) => number } = {}) {
  const stored: Ev[] = [];
  const fetches: number[] = [];
  const state = { failFetch: false };
  const hub = new (PgEventStreamHub as unknown as new (o: unknown) => PgEventStreamHub)({
    dsn: "",
    fetchEventsAfter: async (_sid: string, after: number) => {
      fetches.push(after);
      if (state.failFetch) throw new Error("db down");
      const rows = stored.filter((e) => e.seq! > after);
      await tick(opts.fetchDelay?.(after) ?? 1);
      return rows;
    },
    fetchLastSeq: async () => stored.at(-1)?.seq ?? 0,
  });
  const inner = hub as unknown as { onNotify(payload: string): unknown; subs: Map<string, unknown>; lastForwarded?: Map<string, unknown> };
  const join = async (sid = SID) => {
    const got: Array<number | string> = [];
    const since = await hub.lastSeq?.(sid);
    const writer = { closed: false, write: (e: Ev) => void got.push(e.type === "agent.message" ? e.seq! : e.type), close() { this.closed = true; } };
    return { got, detach: hub.attach(sid, writer, since) };
  };
  return {
    hub, inner, stored, fetches, state, join,
    store: (...seqs: number[]) => stored.push(...seqs.map((s) => ev(s))),
    notify: (seq: number | null, sid = SID) => void inner.onNotify(JSON.stringify({ sid, seq })),
  };
}

describe("PgEventStreamHub delivery", () => {
  it("delivers each stored event once when notifications overlap", async () => {
    const t = setup();
    const { got } = await t.join();
    t.store(1, 2);
    t.notify(1);
    t.notify(2);
    await tick(20);
    expect(got).toEqual([1, 2]);
  });

  it("fetches a remote predecessor before it delivers a local event", async () => {
    const t = setup();
    const { got } = await t.join();
    t.store(1, 2);
    t.hub.publish(SID, ev(2)); // 1 was written by another replica
    t.notify(1);
    await tick(20);
    expect(got).toEqual([1, 2]);
  });

  it("keeps frames published during a catch-up behind it", async () => {
    const t = setup({ fetchDelay: () => 15 });
    const { got } = await t.join();
    t.store(1, 2);
    t.notify(2);
    t.store(3);
    t.hub.publish(SID, ev(3));
    t.hub.publish(SID, { type: "agent.message_chunk" } as unknown as Ev);
    await tick(60);
    expect(got).toEqual([1, 2, 3, "agent.message_chunk"]);
  });

  it("delivers consecutive local events right away, without a query", async () => {
    const t = setup();
    const { got } = await t.join();
    t.store(1, 2);
    t.hub.publish(SID, ev(1));
    t.hub.publish(SID, ev(2));
    expect(got).toEqual([1, 2]);
    expect(t.fetches).toEqual([]);
  });

  it("passes the promotion frame, which repeats its message's seq", async () => {
    const t = setup();
    const { got } = await t.join();
    t.store(1);
    t.hub.publish(SID, ev(1));
    t.hub.publish(SID, ev(1, "system.user_message_promoted"));
    expect(got).toEqual([1, "system.user_message_promoted"]);
  });

  it("does not send history to a new live stream", async () => {
    const t = setup();
    t.store(1, 2, 3);
    const { got } = await t.join();
    t.notify(3); // late echo of an event from before this stream
    t.store(4);
    t.notify(4);
    await tick(20);
    expect(got).toEqual([4]);
  });

  it("catches up by itself after a failed read", async () => {
    const t = setup();
    const { got } = await t.join();
    t.store(1);
    t.state.failFetch = true;
    t.notify(1);
    await tick(20);
    t.state.failFetch = false;
    await tick(1_200);
    expect(got).toEqual([1]);
  });
});

describe("PgEventStreamHub bookkeeping", () => {
  const tracked = (t: ReturnType<typeof setup>) =>
    new Set([...t.inner.subs.keys(), ...(t.inner.lastForwarded?.keys() ?? [])]).size;

  it("keeps nothing for sessions without a subscriber", async () => {
    const t = setup();
    const { detach } = await t.join();
    for (let i = 0; i < 5; i++) t.hub.publish(`other${i}`, ev(1));
    expect(tracked(t)).toBe(1);
    detach();
    expect(tracked(t)).toBe(0);
    t.hub.closeSession("other1");
    expect(tracked(t)).toBe(0);
  });

  it("does not bring a session back when its stream leaves during a read", async () => {
    const t = setup({ fetchDelay: () => 10 });
    const { got, detach } = await t.join();
    t.store(1);
    t.notify(1);
    detach();
    await tick(30);
    expect(tracked(t)).toBe(0);
    expect(got).toEqual([]);
  });
});
