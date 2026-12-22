// POST /messages waits for its own input's turn. If that input is cancelled
// while queued, there will never be one, so the response has to end.

import { afterEach, describe, expect, it } from "vitest";
import { turnRig, until, type TurnRig } from "./_helpers/turn-rig";

let rig: TurnRig | undefined;
afterEach(() => {
  rig?.close();
  rig = undefined;
});

const slow = async (c: { text: string; signal: AbortSignal; append(e: Record<string, unknown>): Promise<unknown> }) => {
  if (c.text === "slow") await new Promise((r) => c.signal.addEventListener("abort", r, { once: true }));
  else await c.append({ type: "agent.message", content: [{ type: "text", text: `re: ${c.text}` }] });
};
const bodyOf = (res: Response) =>
  Promise.race([res.text(), new Promise<string>((_, no) => setTimeout(() => no(new Error("stream never closed")), 2_000))]);

async function queuedBehindSlow() {
  const r = (rig = await turnRig({ harness: slow }));
  const sid = await r.session();
  await r.say(sid, "slow");
  await until(async () => (await r.types(sid)).includes("session.status_running"));
  const res = await r.post(`${sid}/messages`, { content: "second" });
  await until(async () => (await r.queue.listPending(sid)).length === 1);
  return { r, sid, res };
}

describe("POST /messages whose input is cancelled while queued", () => {
  it("ends with the cancellation after an interrupt", async () => {
    const { r, sid, res } = await queuedBehindSlow();
    await r.post(`${sid}/events`, { events: [{ type: "user.interrupt" }] });
    const body = await bodyOf(res);
    expect(body.match(/^event: .*/gm)).toEqual(["event: system.user_message_cancelled"]);
  });

  it("ends when the interrupt was handled by another replica", async () => {
    const { r, sid, res } = await queuedBehindSlow();
    // The other replica's cancellation frame is not stored, so it never
    // arrives here. The interrupted turn's idle does.
    await r.queue.requestCancel(sid);
    expect(await bodyOf(res)).toContain("event: system.user_message_cancelled");
  });

  it("keeps waiting through the idle of the turn in front of it", async () => {
    const r = (rig = await turnRig({
      harness: async (c) => {
        await new Promise((ok) => setTimeout(ok, 60));
        await c.append({ type: "agent.message", content: [{ type: "text", text: `re: ${c.text}` }] });
      },
    }));
    const sid = await r.session();
    await r.say(sid, "first");
    const res = await r.post(`${sid}/messages`, { content: "second" });
    const body = await bodyOf(res);
    expect(body).toContain("event: user.message");
    expect(body.trimEnd().split("\n\n").at(-1)).toContain("event: session.status_idle");
    expect(body).not.toContain("cancelled");
  });
});
