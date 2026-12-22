// A turn that fails before the machine starts it (no sandbox, no agent) must
// still end: the input is recorded, the error shown, and the session idle.

import { afterEach, describe, expect, it } from "vitest";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import type { SessionEvent } from "@open-managed-agents/shared";
import { turnRig, until, TENANT, type TurnRig } from "./_helpers/turn-rig";

let rig: TurnRig | undefined;
afterEach(() => {
  rig?.close();
  rig = undefined;
});

const sandbox: SandboxExecutor = { exec: async () => "", readFile: async () => "", writeFile: async () => "" };
const noStorage = async (): Promise<never> => {
  throw new Error("sandbox storage is full");
};
const input = (id: string) =>
  ({ type: "user.message", id, content: [{ type: "text", text: id }] }) as unknown as SessionEvent;

/** A worker died mid-turn: running marker, promoted input, cut-off tool call. */
async function crashedTurn(r: TurnRig, sid: string, item: { status: string; attempts: number }) {
  await r.queue.enqueue({ tenantId: TENANT, sessionId: sid, agentId: r.agent.id, event: input("m1") });
  await r.sql
    .prepare(`UPDATE session_work_items SET status=?, attempts=?, lease_epoch=1, locked_at=1 WHERE session_id=?`)
    .bind(item.status, item.attempts, sid).run();
  await r.newEventLog(sid).appendAsync(input("m1"));
  await r.newEventLog(sid).appendAsync({ type: "agent.tool_use", id: "tu", name: "bash", input: {} } as unknown as SessionEvent);
  await r.sql.prepare(`UPDATE sessions SET status='running', turn_id='old', turn_started_at=1 WHERE id=?`).bind(sid).run();
}

describe("turn that fails before it starts", () => {
  it("ends the /messages response with the error and an idle, without the next turn", async () => {
    let broken = true;
    const r = (rig = await turnRig({
      buildSandbox: async () => (broken ? noStorage() : sandbox),
      harness: async (c) => void (await c.append({ type: "agent.message", content: [] })),
    }));
    const sid = await r.session();
    const res = await r.post(`${sid}/messages`, { content: "hi" });
    const body = await Promise.race([res.text(), new Promise<string>((_, no) => setTimeout(() => no(new Error("stream never closed")), 2_000))]);
    expect(body.match(/^event: .*/gm)).toEqual([
      "event: user.message",
      "event: system.user_message_promoted",
      "event: session.error",
      "event: session.status_idle",
    ]);
    expect(body).toContain("sandbox storage is full");
    expect(body).toContain("event: session.status_idle");
    expect(await r.types(sid)).toEqual(["user.message", "session.error", "session.status_idle"]);
    expect(await r.items(sid)).toEqual(["failed"]);
    expect(r.webhooks.filter((t) => t.startsWith("session."))).toEqual(["session.error", "session.status_idle"]);

    broken = false;
    await r.say(sid, "again");
    await r.queue.wake(sid);
    expect((await r.items(sid)).at(-1)).toBe("done");
  });

  it("writes the idle before the next queued input can start", async () => {
    let calls = 0;
    const r = (rig = await turnRig({ buildSandbox: async () => (++calls === 1 ? noStorage() : sandbox) }));
    const sid = await r.session();
    await r.queue.enqueue({ tenantId: TENANT, sessionId: sid, agentId: r.agent.id, event: input("m1") });
    await r.queue.enqueue({ tenantId: TENANT, sessionId: sid, agentId: r.agent.id, event: input("m2") });
    await r.queue.wake(sid);
    expect(await r.types(sid)).toEqual([
      "user.message", "session.error", "session.status_idle",
      "user.message", "session.status_running", "session.status_idle",
    ]);
  });

  it("clears the old running marker when a reclaimed turn cannot get its sandbox back", async () => {
    const r = (rig = await turnRig({ buildSandbox: noStorage }));
    const sid = await r.session();
    await crashedTurn(r, sid, { status: "running", attempts: 1 });
    await r.queue.sweep();

    expect(await r.items(sid)).toEqual(["failed"]);
    expect(await r.row(sid)).toEqual({ status: "idle", turn_id: null });
    const types = await r.types(sid);
    expect(types).toContain("agent.tool_result");
    expect(types.slice(-1)).toEqual(["session.status_idle"]);
    expect(types.filter((t) => t === "session.error")).toHaveLength(1);
    expect(types.filter((t) => t === "user.message")).toHaveLength(1);
  });

  it("does the same for a turn that is given up on after too many crashes", async () => {
    const r = (rig = await turnRig({ buildSandbox: noStorage }));
    const sid = await r.session();
    await crashedTurn(r, sid, { status: "running", attempts: 5 });
    await r.queue.sweep();
    expect(await r.items(sid)).toEqual(["dead"]);
    expect(await r.row(sid)).toEqual({ status: "idle", turn_id: null });
    expect((await r.types(sid)).slice(-1)).toEqual(["session.status_idle"]);
  });

  it("repairs a session already stuck in running at the next boot, sandbox or not", async () => {
    const r = (rig = await turnRig({ buildSandbox: noStorage }));
    const [stuck, second] = [await r.session(), await r.session()];
    for (const sid of [stuck, second]) await crashedTurn(r, sid, { status: "failed", attempts: 2 });
    await r.registry.bootstrap();
    for (const sid of [stuck, second]) expect(await r.row(sid)).toEqual({ status: "idle", turn_id: null });
  });

  it("leaves the turn of a newer owner alone when the failing worker lost its lease", async () => {
    let fail!: () => void;
    const building = new Promise<void>((r) => (fail = r));
    let started = false;
    const r = (rig = await turnRig({
      buildSandbox: async () => {
        started = true;
        await building;
        return noStorage();
      },
    }));
    const sid = await r.session();
    await r.queue.enqueue({ tenantId: TENANT, sessionId: sid, agentId: r.agent.id, event: input("m1") });
    const old = r.queue.wake(sid);
    await until(() => started);
    // Another worker reclaimed the item and is mid-turn.
    await r.sql.prepare(`UPDATE session_work_items SET lease_epoch=lease_epoch+1, locked_by='B', locked_at=?`).bind(Date.now()).run();
    await r.sql.prepare(`UPDATE sessions SET status='running', turn_id='newer', turn_started_at=1 WHERE id=?`).bind(sid).run();
    fail();
    await old;
    expect(await r.row(sid)).toEqual({ status: "running", turn_id: "newer" });
    expect(await r.types(sid)).toEqual([]);
    expect(await r.items(sid)).toEqual(["running"]);
  });
});

describe("webhook notifications", () => {
  it("sends one running and one idle per turn", async () => {
    const r = (rig = await turnRig());
    const sid = await r.session();
    await r.say(sid, "hi");
    await r.queue.wake(sid);
    expect(r.webhooks.filter((t) => t.startsWith("session.status"))).toEqual([
      "session.status_running",
      "session.status_idle",
    ]);
  });

  it("still tells webhooks about a session recovered at boot", async () => {
    const r = (rig = await turnRig());
    const sid = await r.session();
    await crashedTurn(r, sid, { status: "failed", attempts: 2 });
    await r.registry.bootstrap();
    expect(r.webhooks.filter((t) => t === "session.status_idle")).toHaveLength(1);
  });
});
