// A deleted session stops and leaves nothing behind; an archived one takes no
// new turns, whichever way the input arrives.

import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent } from "@open-managed-agents/shared";
import { turnRig, until, TENANT, type HarnessCall, type TurnRig } from "./_helpers/turn-rig";

let rig: TurnRig | undefined;
afterEach(() => {
  rig?.close();
  rig = undefined;
});

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const OWNED = ["session_events", "session_streams", "session_work_items", "session_wakeups"];

function blockingHarness() {
  const calls: HarnessCall[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return {
    calls,
    release,
    harness: async (call: HarnessCall) => {
      calls.push(call);
      if (call.text === "slow") {
        await Promise.race([gate, new Promise((r) => call.signal.addEventListener("abort", r, { once: true }))]);
      }
      await call.append({ type: "agent.message", content: [{ type: "text", text: `re: ${call.text}` }] });
    },
  };
}

describe("DELETE /v1/sessions/:id", () => {
  it("stops the running turn, drops queued input and removes the session's rows", async () => {
    const h = blockingHarness();
    const r = (rig = await turnRig({ harness: h.harness }));
    const sid = await r.session();
    await r.say(sid, "slow");
    await until(() => h.calls.length === 1);
    await r.say(sid, "queued");
    await r.wakeups.schedule({ tenantId: TENANT, sessionId: sid, agentId: r.agent.id, delay_seconds: 60, prompt: "later" });
    await r.sql
      .prepare(`INSERT INTO session_streams (session_id, message_id, status, chunks_json, started_at) VALUES (?, 'm', 'streaming', '[]', 1)`)
      .bind(sid).run();

    const res = await r.app.request(`/v1/sessions/${sid}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(h.calls[0].signal.aborted).toBe(true);
    h.release();
    await settle();
    await r.queue.sweep();
    await settle();

    expect(h.calls.map((c) => c.text)).toEqual(["slow"]);
    for (const table of OWNED) expect([table, await r.count(table, sid)]).toEqual([table, 0]);
  });

  it("leaves other sessions alone", async () => {
    const r = (rig = await turnRig({ harness: blockingHarness().harness }));
    const [gone, kept] = [await r.session(), await r.session()];
    for (const sid of [gone, kept]) {
      await r.say(sid, "hi");
      await r.queue.wake(sid);
    }
    await r.app.request(`/v1/sessions/${gone}`, { method: "DELETE" });
    expect(await r.types(gone)).toEqual([]);
    expect(await r.types(kept)).toContain("agent.message");
    expect(await r.items(kept)).toEqual(["done"]);
  });

  it("never runs work or timers left over from a session that is already gone", async () => {
    let now = 1_000_000;
    const h = blockingHarness();
    const r = (rig = await turnRig({ harness: h.harness, now: () => now }));
    const sid = await r.session();
    await r.wakeups.schedule({ tenantId: TENANT, sessionId: sid, agentId: r.agent.id, cron: "* * * * *", prompt: "tick" });
    await r.queue.enqueue({
      tenantId: TENANT, sessionId: sid, agentId: r.agent.id,
      event: { type: "user.message", content: [{ type: "text", text: "late" }] } as unknown as SessionEvent,
    });
    await r.sql.prepare(`DELETE FROM sessions WHERE id=?`).bind(sid).run();
    await r.sql.prepare(`DELETE FROM session_events WHERE session_id=?`).bind(sid).run();

    now += 3_600_000;
    await r.wakeups.pump();
    await r.queue.sweep();
    await settle();

    expect(h.calls).toEqual([]);
    for (const table of OWNED) expect([table, await r.count(table, sid)]).toEqual([table, 0]);
    // A late input for it is refused, not kept as an ownerless event.
    const late = await r.router.appendEvent(sid, { type: "user.message", content: [] } as unknown as SessionEvent);
    expect(late.status).toBe(404);
    expect(await r.count("session_events", sid)).toBe(0);
    await expect(r.registry.getOrCreate(sid, TENANT)).rejects.toThrow(/not found/);
  });
});

describe("archived session", () => {
  const archive = (r: TurnRig, sid: string) => r.post(`${sid}/archive`);

  it("refuses /messages exactly like /events", async () => {
    const h = blockingHarness();
    const r = (rig = await turnRig({ harness: h.harness }));
    const sid = await r.session();
    expect((await archive(r, sid)).status).toBe(200);
    const events = await r.say(sid, "hi");
    const messages = await r.post(`${sid}/messages`, { content: "hi" });
    expect([events.status, messages.status]).toEqual([409, 409]);
    expect(await messages.json()).toEqual(await events.json());
    // The in-process callers (chat channels, schedules) go through the router.
    const direct = await r.router.appendEvent(sid, { type: "user.message", content: [] } as unknown as SessionEvent);
    expect(direct.status).toBe(409);
    await settle();
    expect(h.calls).toEqual([]);
    expect(await r.types(sid)).toEqual([]);
  });

  it("lets the running turn finish, and cancels what was queued or scheduled", async () => {
    const h = blockingHarness();
    const r = (rig = await turnRig({ harness: h.harness }));
    const sid = await r.session();
    await r.say(sid, "slow");
    await until(() => h.calls.length === 1);
    await r.say(sid, "queued");
    await r.wakeups.schedule({ tenantId: TENANT, sessionId: sid, agentId: r.agent.id, delay_seconds: 60, prompt: "later" });
    await archive(r, sid);
    expect(await r.wakeups.list(sid)).toEqual([]);
    expect(await r.items(sid)).toEqual(["running", "cancelled"]);
    h.release();
    await until(async () => (await r.items(sid))[0] === "done");
    expect(h.calls.map((c) => c.text)).toEqual(["slow"]);
    expect((await r.row(sid))?.status).toBe("idle");
  });

  it("does not wake for a timer or queued input that slipped past the archive", async () => {
    let now = 1_000_000;
    const h = blockingHarness();
    const r = (rig = await turnRig({ harness: h.harness, now: () => now }));
    const sid = await r.session();
    await archive(r, sid);
    await r.wakeups.schedule({ tenantId: TENANT, sessionId: sid, agentId: r.agent.id, cron: "* * * * *", prompt: "tick" });
    await r.queue.enqueue({
      tenantId: TENANT, sessionId: sid, agentId: r.agent.id,
      event: { type: "user.message", content: [{ type: "text", text: "late" }] } as unknown as SessionEvent,
    });
    now += 3_600_000;
    await r.wakeups.pump();
    await r.queue.sweep();
    await settle();
    expect(h.calls).toEqual([]);
    expect(await r.wakeups.list(sid)).toEqual([]);
    expect(await r.items(sid)).toEqual(["cancelled"]);
  });
});
