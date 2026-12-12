// AcpSession against a mock ACP agent (test/fixtures/mock-acp-agent.mjs),
// a real child process speaking ACP v1 over stdio without the SDK: the
// runtime's wire format, permission answers, cancel, load/resume and the
// clean spawn env are what is tested.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpRuntimeImpl, permissionResponse, type AcpSession, type SessionOptions } from "../src/index.js";
import { NodeSpawner } from "../src/spawners/node.js";

const MOCK = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mock-acp-agent.mjs");
const open: AcpSession[] = [];

async function start(opts: Partial<SessionOptions> & { env?: Record<string, string | undefined>; cleanEnv?: boolean } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "acp-rt-"));
  const { env, cleanEnv, ...rest } = opts;
  const session = await new AcpRuntimeImpl(new NodeSpawner()).start({
    agent: {
      command: process.execPath,
      args: [MOCK, "--experimental-acp"],
      cwd: home,
      cleanEnv,
      env: { GEMINI_CLI_HOME: home, ...(cleanEnv ? { PATH: process.env.PATH } : {}), ...env },
    },
    ...rest,
  });
  open.push(session);
  return { session, home };
}

async function collect(it: AsyncIterable<unknown>): Promise<any[]> {
  const out: any[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}
const updates = (events: any[]) => events.filter((e) => e?.update).map((e) => e.update);
const text = (events: any[]) =>
  updates(events)
    .filter((u) => u.sessionUpdate === "agent_message_chunk")
    .map((u) => u.content.text)
    .join("");

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.dispose()));
});

describe("AcpSession (SDK 2.x, ACP v1 wire)", () => {
  it("streams updates and ends with the turn's stopReason; nothing from before the turn leaks in", async () => {
    const { session } = await start();
    expect(session.acpSessionId).toMatch(/^mock-/);
    const events = await collect(session.prompt("@stream"));
    const kinds = updates(events).map((u) => u.sessionUpdate);
    // session/new's available_commands_update arrived before any prompt.
    expect(kinds).toEqual(["agent_thought_chunk", "agent_message_chunk", "agent_message_chunk", "agent_message_chunk"]);
    expect(text(events)).toBe("Hello, world");
    const last = events[events.length - 1];
    expect(last).toMatchObject({ type: "promptComplete", stopReason: "end_turn" });
    expect(session.lastStopReason).toBe("end_turn");
  });

  it("surfaces refusal and usage_update", async () => {
    const { session } = await start();
    await collect(session.prompt("@refuse"));
    expect(session.lastStopReason).toBe("refusal");
    await collect(session.prompt("@usage"));
    expect(session.lastUsage).toEqual({ used: 1234, size: 1000000 });
  });

  it("refuses permission requests by default with the agent's reject_once option", async () => {
    const { session } = await start();
    const events = await collect(session.prompt("@builtin"));
    expect(text(events)).toBe('builtin outcome: {"outcome":"selected","optionId":"cancel"}');
    const asked = events.find((e) => e?.type === "requestPermission");
    expect(asked.params.toolCall.kind).toBe("execute");
    expect(asked.decision).toEqual({ outcome: { outcome: "selected", optionId: "cancel" } });
  });

  it("asks the permission hook, and a hook that throws refuses", async () => {
    const seen: any[] = [];
    const { session } = await start({
      onPermissionRequest: (req) => {
        seen.push(req);
        throw new Error("boom");
      },
    });
    const events = await collect(session.prompt("@builtin"));
    expect(seen).toHaveLength(1);
    expect(text(events)).toContain('"optionId":"cancel"');
  });

  it("cancel: an aborted turn ends with stopReason cancelled", async () => {
    const { session } = await start();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const events = await collect(session.prompt("@slow", { abortSignal: ac.signal }));
    expect(updates(events).length).toBeGreaterThan(0);
    expect(events[events.length - 1]).toMatchObject({ type: "promptComplete", stopReason: "cancelled" });
    // The session is still usable.
    expect(text(await collect(session.prompt("again")))).toBe("echo: again");
  });

  it("load/resume: session/load restores the conversation and the replay is not a turn", async () => {
    const env = { MOCK_LOAD_SESSION: "1" };
    const first = await start({ env });
    expect(first.session.loadSupported).toBe(true);
    await collect(first.session.prompt("one"));
    const id = first.session.acpSessionId;
    await first.session.dispose();

    const home = first.home;
    const second = await new AcpRuntimeImpl(new NodeSpawner()).start({
      agent: { command: process.execPath, args: [MOCK], cwd: home, env: { GEMINI_CLI_HOME: home, ...env } },
      resumeAcpSessionId: id,
    });
    open.push(second);
    expect(second.resumed).toBe(true);
    expect(second.acpSessionId).toBe(id);
    const events = await collect(second.prompt("@history"));
    expect(text(events)).toBe("history: 2");
    expect(JSON.stringify(events)).not.toContain("REPLAY");
  });

  it("load/resume: an unknown session or an agent without loadSession starts a new session", async () => {
    const withLoad = await start({ env: { MOCK_LOAD_SESSION: "1" }, resumeAcpSessionId: "mock-gone" });
    expect(withLoad.session.resumed).toBe(false);
    expect(withLoad.session.acpSessionId).not.toBe("mock-gone");
    const noLoad = await start({ resumeAcpSessionId: "mock-anything" });
    expect(noLoad.session.loadSupported).toBe(false);
    expect(noLoad.session.resumed).toBe(false);
  });

  it("authenticates with the requested method before session/new", async () => {
    await expect(start({ env: { MOCK_REQUIRE_AUTH: "gemini-api-key" } })).rejects.toThrow(/Authentication required/);
    const { session } = await start({ env: { MOCK_REQUIRE_AUTH: "gemini-api-key" }, authMethodId: "gemini-api-key" });
    expect(session.acpSessionId).toMatch(/^mock-/);
  });

  it("cleanEnv: the child sees exactly the given env", async () => {
    process.env.ACP_RT_TEST_SECRET_KEY = "must-not-leak";
    try {
      const { session } = await start({ cleanEnv: true, env: { MOCK_ECHO_ONE: "1" } });
      const report = JSON.parse(text(await collect(session.prompt("@env"))));
      expect(report.names).not.toContain("ACP_RT_TEST_SECRET_KEY");
      expect(report.names).toContain("MOCK_ECHO_ONE");
      expect(report.names.sort()).toEqual(["GEMINI_CLI_HOME", "MOCK_ECHO_ONE", "PATH"].concat(report.names.filter((n: string) => n.startsWith("__CF") || n === "LC_CTYPE")).sort());
    } finally {
      delete process.env.ACP_RT_TEST_SECRET_KEY;
    }
  });

  it("a child that dies mid-turn ends the turn with promptError and is no longer alive", async () => {
    const { session } = await start();
    const events = await collect(session.prompt("@crash"));
    expect(events[events.length - 1]?.type).toBe("promptError");
    expect(session.isAlive()).toBe(false);
  });
});

describe("permissionResponse", () => {
  const options = [
    { optionId: "proceed_always", name: "Always", kind: "allow_always" as const },
    { optionId: "proceed_once", name: "Allow", kind: "allow_once" as const },
    { optionId: "cancel", name: "Reject", kind: "reject_once" as const },
  ];
  it("maps decisions onto the offered options", () => {
    expect(permissionResponse({ options }, "allow_once")).toEqual({ outcome: { outcome: "selected", optionId: "proceed_once" } });
    expect(permissionResponse({ options }, "reject_once")).toEqual({ outcome: { outcome: "selected", optionId: "cancel" } });
    expect(permissionResponse({ options }, "cancelled")).toEqual({ outcome: { outcome: "cancelled" } });
    expect(permissionResponse({ options }, { optionId: "proceed_always" })).toEqual({
      outcome: { outcome: "selected", optionId: "proceed_always" },
    });
  });
  it("refuses whatever it cannot honour exactly", () => {
    expect(permissionResponse({ options }, { optionId: "made_up" })).toEqual({ outcome: { outcome: "selected", optionId: "cancel" } });
    const noReject = options.slice(0, 1);
    expect(permissionResponse({ options: noReject }, "allow_once")).toEqual({ outcome: { outcome: "cancelled" } });
    expect(permissionResponse({ options: [] }, "reject_once")).toEqual({ outcome: { outcome: "cancelled" } });
  });
});
