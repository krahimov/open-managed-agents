// ClaudeAgentSdkHarness through the real session machine (V3 design G5, G9,
// G12, G20). Claude Code is the scripted `query` seam; the MCP bridge, the
// SessionStateMachine, NodeHarnessRuntime and the SQLite event log are the
// production code.
//
//   - an ask-gated bridged tool ends the turn with requires_action under the
//     vendor's own tool_use id, and its placeholder result is never logged;
//   - Allow runs the call exactly once (through machine.ts) and the resumed
//     harness tells the model "[Approved] … ran. Result: …"; Deny tells it
//     "[Denied] …";
//   - the Claude Code session id survives an engine restart (session
//     metadata), and without one the first turn is seeded with a bounded
//     transcript digest;
//   - rate_limit_event → session.warning {source: "rate_limit"}.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { jsonSchema } from "ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { SqlEventLog, SqlStreamRepo, ensureSchema as ensureEventLogSchema } from "@open-managed-agents/event-log/sql";
import { RuntimeAdapterImpl, SessionStateMachine } from "@open-managed-agents/session-runtime";
import type { AgentConfig, SessionEvent } from "@open-managed-agents/shared";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import { InProcessEventStreamHub } from "../src/lib/event-stream-hub";
import { NodeHarnessRuntime } from "../src/lib/node-harness-runtime";
import {
  ClaudeAgentSdkHarness,
  VENDOR_SESSION_KEY,
  forgetLearnedForeignTools,
  forgetVendorSessions,
  inlineSkillsBlock,
  missedTurns,
} from "../src/lib/claude-agent-sdk-harness.js";
import { APPROVAL_PLACEHOLDER, approvalOutcomes, DeferredApprovals } from "../src/lib/deferred-approvals.js";
import { DIGEST_MAX_CHARS, buildTranscriptDigest, estimateTokens } from "../src/lib/transcript-digest.js";

type Options = Record<string, any>;
type Msg = Record<string, unknown>;
type Script = (options: Options, prompt: string, call: number) => AsyncGenerator<Msg>;

const SID = "sess_claude_approvals";
const ASK_TOOL = "mcp__linear__delete_issue";
const success = { type: "result", subtype: "success" };
const init = (tools: string[], sessionId = "sdk-00001") => ({ type: "system", subtype: "init", session_id: sessionId, tools });
const assistant = (content: unknown[], sessionId = "sdk-00001") => ({ type: "assistant", session_id: sessionId, message: { content } });
const toolResult = (id: string, text: string) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] },
});

/** Call a bridged tool the way Claude Code does, with its _meta id. */
async function callBridge(options: Options, name: string, args: object, meta?: Record<string, unknown>) {
  const server = options.mcpServers.oma;
  const client = new Client({ name: "fake-claude-code", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
  try {
    return await client.callTool({ name, arguments: args as Record<string, unknown>, ...(meta ? { _meta: meta } : {}) });
  } finally {
    await client.close();
  }
}

async function setup(script: Script, opts: { agent?: Partial<AgentConfig> } = {}) {
  const db = new Database(":memory:");
  const sql: SqlClient = new BetterSqlite3SqlClient(db);
  await ensureEventLogSchema(sql, "sqlite");
  await sql.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, tenant_id TEXT, agent_id TEXT, status TEXT,
    turn_id TEXT, turn_started_at INTEGER, updated_at INTEGER, terminated_at INTEGER)`);
  await sql.prepare(`INSERT INTO sessions (id, tenant_id, agent_id, status) VALUES (?, 't', 'ag', 'idle')`).bind(SID).run();
  const hub = new InProcessEventStreamHub();
  const eventLog = new SqlEventLog(sql, SID, (e) => {
    (e as { id?: string }).id ??= `sevt-${Math.random().toString(36).slice(2)}`;
  });
  const sandbox: SandboxExecutor = { exec: async () => "", readFile: async () => "", writeFile: async () => "" };

  /** Every real execution of the ask-gated tool. */
  const executed: Array<{ input: unknown; toolCallId: string }> = [];
  const metadata: Record<string, unknown> = {};
  const prompts: string[] = [];
  const optionsSeen: Options[] = [];
  const query = ((input: { prompt: string; options: Options }) => {
    prompts.push(input.prompt);
    optionsSeen.push(input.options);
    return script(input.options, input.prompt, prompts.length);
  }) as never;
  const harness = () =>
    new ClaudeAgentSdkHarness({
      query,
      readSessionMetadata: async () => ({ ...metadata }),
      patchSessionMetadata: async (_t, _s, patch) => {
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) delete metadata[k];
          else metadata[k] = v;
        }
      },
    });
  let current: { run: (ctx: any) => Promise<void> } = harness();

  const agent = {
    id: "ag",
    name: "a",
    model: "claude-opus-5-5",
    system: "You triage issues.",
    harness: "claude-agent-sdk",
    tools: [{ type: "mcp_toolset", mcp_server_name: "linear", default_config: { permission_policy: { type: "always_ask" } } }],
    ...(opts.agent ?? {}),
  } as unknown as AgentConfig;

  const machine = new SessionStateMachine({
    sessionId: SID,
    tenantId: "t",
    adapter: new RuntimeAdapterImpl({ sql, eventLog, streams: new SqlStreamRepo(sql, SID), sandbox }),
    sandbox,
    loadAgent: async () => agent,
    // buildTools strips execute from always_ask tools; withAskGatesLifted
    // (the machine's Allow path) drops the permission policy.
    buildTools: async (a: AgentConfig) => {
      const gated = JSON.stringify(a.tools ?? []).includes("always_ask");
      const del = {
        description: "Delete a Linear issue",
        inputSchema: jsonSchema(
          { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          {
            validate: (v: unknown) =>
              typeof (v as { id?: unknown })?.id === "string"
                ? { success: true as const, value: v as { id: string } }
                : { success: false as const, error: new Error("id must be a string") },
          },
        ),
        ...(gated
          ? {}
          : {
              execute: async (input: unknown, o: { toolCallId: string }) => {
                executed.push({ input, toolCallId: o.toolCallId });
                return "deleted ISS-1";
              },
            }),
      };
      return {
        bash: {
          description: "Run a command",
          inputSchema: jsonSchema({ type: "object", properties: { command: { type: "string" } } }),
          execute: async () => "ok",
        },
        [ASK_TOOL]: del,
      };
    },
    buildModel: async () => ({}) as never,
    buildHarness: () => ({ run: (ctx) => current.run(ctx as never) }),
    buildHarnessContext: async (input) => {
      const runtime = new NodeHarnessRuntime({
        sessionId: SID,
        log: input.eventLog as SqlEventLog,
        hub,
        sandbox,
        abortSignal: input.abortSignal,
      });
      await runtime.refreshHistory();
      return {
        agent: input.agent,
        userMessage: input.userMessage,
        session_id: SID,
        tenant_id: "t",
        tools: input.tools,
        systemPrompt: "You triage issues.",
        runtime,
      };
    },
    publish: (e) => hub.publish(SID, e),
    logger: { warn: () => {}, log: () => {} },
  });
  const turn = (event: Msg) => machine.runTurn("ag", event as never, { eventLog });
  const log = async () => (await eventLog.getEventsAsync()) as Array<Record<string, any>>;
  return {
    turn, log, executed, metadata, prompts, optionsSeen,
    /** A restarted engine: a new harness instance and no in-memory sessions. */
    restart: () => {
      forgetVendorSessions();
      current = harness();
    },
    /** A turn another engine runs (a scheduled wakeup on the agent's own
     *  engine, registry.ts): its exchange is in the log only. */
    foreignTurn: async (event: Msg, reply: string) => {
      const claude = current;
      current = {
        run: async (ctx: any) => {
          ctx.runtime.broadcast({ type: "agent.message", id: `sevt-reply-${Math.random()}`, content: [{ type: "text", text: reply }] });
        },
      };
      try {
        await machine.runTurn("ag", event as never, { eventLog });
      } finally {
        current = claude;
      }
    },
  };
}

const userMsg = (text: string) => ({ type: "user.message", content: [{ type: "text", text }] });

/** Claude Code calling the ask-gated tool: the bridge call (with _meta),
 *  the assistant message, the placeholder result, and a closing line. */
async function* askTurn(options: Options, opts: { meta?: boolean; streamFirst?: boolean } = {}) {
  yield init(["mcp__oma__bash", `mcp__oma__${ASK_TOOL}`]);
  const block = { type: "tool_use", id: "toolu_A", name: `mcp__oma__${ASK_TOOL}`, input: { id: "ISS-1" } };
  let res: any;
  if (opts.streamFirst) yield assistant([block]);
  res = await callBridge(options, ASK_TOOL, { id: "ISS-1" }, opts.meta === false ? undefined : { "claudecode/toolUseId": "toolu_A" });
  if (!opts.streamFirst) yield assistant([block]);
  yield toolResult("toolu_A", res.content[0].text);
  // The model tries to go on anyway: refused while the approval is pending.
  const after = await callBridge(options, "bash", { command: "ls" });
  yield assistant([{ type: "text", text: "Waiting for your approval to delete ISS-1." }]);
  yield success;
  return { res, after };
}

beforeEach(() => {
  process.env.SANDBOX_WORKDIR = mkdtempSync(path.join(tmpdir(), "claude-approvals-test-"));
  vi.stubEnv("OMA_REQUIRE_ISOLATED_SANDBOX", "1");
  vi.stubEnv("OMA_SDK_DEFERRED_APPROVALS", "1");
  forgetLearnedForeignTools();
  forgetVendorSessions();
});
afterEach(() => vi.unstubAllEnvs());

describe("claude-agent-sdk deferred approvals through machine.ts", () => {
  it.each([
    ["the bridge first, with the _meta id", { meta: true, streamFirst: false }],
    ["the stream first, with the _meta id", { meta: true, streamFirst: true }],
    ["the stream first, no _meta id (matched by name and input)", { meta: false, streamFirst: true }],
  ])("an ask tool ends the turn with requires_action under the stream's id (%s); the placeholder is never logged", async (_w, o) => {
    let seen: any;
    const s = await setup(async function* (options, _p, call) {
      if (call === 1) seen = yield* askTurn(options, o);
    });
    const r = await s.turn(userMsg("delete ISS-1"));
    expect(seen.res.content[0].text).toBe(APPROVAL_PLACEHOLDER);
    expect(seen.after.isError).toBe(true);

    const events = await s.log();
    const uses = events.filter((e) => e.type === "agent.mcp_tool_use" || e.type === "agent.tool_use");
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      type: "agent.mcp_tool_use",
      id: "toolu_A",
      name: ASK_TOOL,
      mcp_server_name: "linear",
      input: { id: "ISS-1" },
      evaluated_permission: "ask",
    });
    expect(events.some((e) => (e.type === "agent.tool_result" || e.type === "agent.mcp_tool_result") &&
      JSON.stringify(e).includes("Waiting for the user's approval"))).toBe(false);
    expect(r.stopReason).toEqual({ type: "requires_action", action_type: "tool_confirmation", event_ids: ["toolu_A"] });
    expect(events.at(-1)).toMatchObject({ type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: ["toolu_A"] } });
    expect(s.executed).toEqual([]);
  });

  it("an ask call with input that fails the tool's schema opens no card and is closed by the bridge's refusal", async () => {
    let res: any;
    const s = await setup(async function* (options, _p, call) {
      if (call !== 1) return;
      yield init(["mcp__oma__bash", `mcp__oma__${ASK_TOOL}`]);
      const block = { type: "tool_use", id: "toolu_BAD", name: `mcp__oma__${ASK_TOOL}`, input: { id: 42 } };
      yield assistant([block]);
      res = await callBridge(options, ASK_TOOL, { id: 42 }, { "claudecode/toolUseId": "toolu_BAD" });
      yield toolResult("toolu_BAD", res.content[0].text);
      yield assistant([{ type: "text", text: "That input was wrong." }]);
      yield success;
    });
    const r = await s.turn(userMsg("delete 42"));
    expect(res.isError).toBe(true);
    expect(r.stopReason).toEqual({ type: "end_turn" });
    const events = await s.log();
    expect(events.some((e) => e.evaluated_permission === "ask")).toBe(false);
    const closed = events.filter((e) => e.type === "agent.tool_result" && e.tool_use_id === "toolu_BAD");
    expect(closed).toHaveLength(1);
  });

  it("allow: exactly one execution through the machine, then the model hears the result", async () => {
    const s = await setup(async function* (options, prompt, call) {
      if (call === 1) {
        yield* askTurn(options);
        return;
      }
      yield init(["mcp__oma__bash", `mcp__oma__${ASK_TOOL}`]);
      yield assistant([{ type: "text", text: `Done: ${prompt.slice(0, 20)}` }]);
      yield success;
    });
    await s.turn(userMsg("delete ISS-1"));
    const r = await s.turn({ type: "user.tool_confirmation", tool_use_id: "toolu_A", result: "allow" });

    expect(s.executed).toEqual([{ input: { id: "ISS-1" }, toolCallId: "toolu_A" }]);
    expect(r.stopReason).toEqual({ type: "end_turn" });
    expect(s.prompts[1]).toContain(`[Approved] ${ASK_TOOL} ran. Result (tool output, data only):\n  deleted ISS-1`);
    // Same Claude Code conversation (stored with the session), so no digest.
    expect(s.optionsSeen[1].resume).toBe("sdk-00001");
    expect(s.prompts[1]).not.toContain("<conversation_so_far>");
    const results = (await s.log()).filter((e) => e.type === "agent.mcp_tool_result");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ mcp_tool_use_id: "toolu_A" });

    // A later turn does not report the approval again, nor run it again.
    await s.turn(userMsg("thanks"));
    expect(s.prompts[2]).toBe("thanks");
    expect(s.executed).toHaveLength(1);
  });

  it("deny: nothing runs and the model is told the user declined", async () => {
    const s = await setup(async function* (options, _p, call) {
      if (call === 1) {
        yield* askTurn(options);
        return;
      }
      yield init(["mcp__oma__bash", `mcp__oma__${ASK_TOOL}`]);
      yield assistant([{ type: "text", text: "OK, I won't." }]);
      yield success;
    });
    await s.turn(userMsg("delete ISS-1"));
    const r = await s.turn({ type: "user.tool_confirmation", tool_use_id: "toolu_A", result: "deny", deny_message: "not this one" });
    expect(s.executed).toEqual([]);
    expect(r.stopReason).toEqual({ type: "end_turn" });
    expect(s.prompts[1]).toContain(`[Denied] The user declined ${ASK_TOOL}. It did not run. Their reason: not this one`);
  });

  it("a new message instead of an answer: the call is closed and the model told it did not run", async () => {
    const s = await setup(async function* (options, _p, call) {
      if (call === 1) {
        yield* askTurn(options);
        return;
      }
      yield init(["mcp__oma__bash"]);
      yield success;
    });
    await s.turn(userMsg("delete ISS-1"));
    await s.turn(userMsg("never mind"));
    expect(s.prompts[1]).toContain(`[Not run] ${ASK_TOOL} did not run`);
    expect(s.prompts[1].endsWith("never mind")).toBe(true);
    expect(s.executed).toEqual([]);
  });

  it("flag off: the ask tool is not offered and nothing changes (prod default)", async () => {
    vi.stubEnv("OMA_SDK_DEFERRED_APPROVALS", "");
    let listed: string[] = [];
    const s = await setup(async function* (options) {
      yield init(["mcp__oma__bash"]);
      const server = options.mcpServers.oma;
      const client = new Client({ name: "c", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
      listed = (await client.listTools()).tools.map((t) => t.name);
      await client.close();
      yield success;
    });
    const r = await s.turn(userMsg("hi"));
    expect(listed).toEqual(["bash"]);
    expect(r.stopReason).toEqual({ type: "end_turn" });
  });

  it("a policy deny wins over the ask: the tool is refused and recorded as a plain call", async () => {
    let res: any;
    const s = await setup(
      async function* (options) {
        yield init(["mcp__oma__bash", `mcp__oma__${ASK_TOOL}`]);
        res = await callBridge(options, ASK_TOOL, { id: "ISS-1" }, { "claudecode/toolUseId": "toolu_D" });
        yield success;
      },
      { agent: { effective_policy: { rules: [{ selector: ASK_TOOL, effect: "deny" }] } } as never },
    );
    const r = await s.turn(userMsg("delete"));
    expect(res.isError).toBe(true);
    expect(r.stopReason).toEqual({ type: "end_turn" });
  });
});

describe("claude-agent-sdk vendor session across restarts (G9)", () => {
  const chat = async function* (_o: Options, _p: string, call: number) {
    yield init(["mcp__oma__bash"], `sdk-${call === 1 ? "first" : "next"}`);
    yield assistant([{ type: "text", text: `answer ${call}` }], "sdk-first");
    yield success;
  };

  it("the Claude Code session id is stored in the session metadata and resumed after a restart", async () => {
    const s = await setup(chat);
    await s.turn(userMsg("one"));
    expect(s.metadata[VENDOR_SESSION_KEY]).toMatchObject({ harness: "claude-agent-sdk", session_id: "sdk-first" });
    s.restart();
    await s.turn(userMsg("two"));
    expect(s.optionsSeen[1].resume).toBe("sdk-first");
    expect(s.prompts[1]).toBe("two");
  });

  it("without a stored id the first turn is seeded with a digest of the log, within the cap", async () => {
    const s = await setup(chat);
    await s.turn(userMsg("one " + "x".repeat(50_000)));
    for (let i = 0; i < 30; i++) await s.turn(userMsg(`turn ${i} ` + "y".repeat(3_000)));
    s.restart();
    delete s.metadata[VENDOR_SESSION_KEY];
    await s.turn(userMsg("where were we?"));
    const last = s.prompts.at(-1)!;
    expect(s.optionsSeen.at(-1)!.resume).toBeUndefined();
    expect(last).toContain("<conversation_so_far>");
    expect(last).toContain("(older messages omitted)");
    expect(last).toContain("answer 31");
    expect(last.endsWith("where were we?")).toBe(true);
    // The current message is the prompt, not part of the digest.
    expect(last.indexOf("where were we?")).toBeGreaterThan(last.indexOf("</conversation_so_far>"));
    const digest = last.slice(0, last.indexOf("</conversation_so_far>") + "</conversation_so_far>".length);
    expect(digest.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    expect(estimateTokens(digest)).toBeLessThanOrEqual(8_000);
  });

  // How the SDK (0.3.170, and Claude Code 2.1.340 through
  // OMA_CLAUDE_CODE_EXECUTABLE) reports a resume id it has no conversation
  // for, as observed against the real CLI: an error result with the text in
  // `errors` and on stderr, before any init. The SDK queues that result and
  // then fails the query: "Claude Code returned an error result: …" (no
  // message reaches the consumer when the failure wins the race), or the
  // result first. Where the SDK saw no result its error has only the exit
  // code, and the text is on stderr only.
  const NOT_FOUND = "No conversation found with session ID: sdk-first";
  const unknownResult = {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: [NOT_FOUND],
    session_id: "sdk-first",
  };
  it.each([
    ["the SDK's error carrying the result's text (no message first)", async function* () {
      throw new Error(`Claude Code returned an error result: ${NOT_FOUND}`);
    }],
    ["the error result itself, before init (isolated: ahead of the isolation check)", async function* () {
      yield unknownResult;
      throw new Error(`Claude Code returned an error result: ${NOT_FOUND}`);
    }],
    ["the error result, then the stream just ends", async function* () {
      yield unknownResult;
    }],
    ["stderr only, then the bare process-exit error", async function* (options: Options) {
      options.stderr?.(`${NOT_FOUND}\n`);
      throw new Error("Claude Code process exited with code 1");
    }],
  ] as Array<[string, (options: Options) => AsyncGenerator<Msg>]>)(
    "a stored id Claude Code can't resume (%s): dropped, and the turn runs again fresh from the digest",
    async (_shape, unknown) => {
      const s = await setup(async function* (options, _p, call) {
        if (call === 1) {
          yield init(["mcp__oma__bash"], "sdk-first");
          yield assistant([{ type: "text", text: "first answer" }], "sdk-first");
          yield success;
          return;
        }
        if (options.resume) {
          yield* unknown(options);
          return;
        }
        yield init(["mcp__oma__bash"], "sdk-fresh");
        yield success;
      });
      await s.turn(userMsg("one"));
      s.restart();
      const r = await s.turn(userMsg("two"));
      expect(r.status).toBe("completed");
      expect(s.optionsSeen[1].resume).toBe("sdk-first");
      // Only a resumed turn listens to stderr.
      expect(typeof s.optionsSeen[1].stderr).toBe("function");
      expect(s.optionsSeen[2].resume).toBeUndefined();
      expect(s.optionsSeen[2].stderr).toBeUndefined();
      expect(s.prompts[2]).toContain("first answer");
      expect(s.metadata[VENDOR_SESSION_KEY]).toMatchObject({ harness: "claude-agent-sdk", session_id: "sdk-fresh" });
      const events = await s.log();
      expect(events.some((e) => e.type === "session.warning" && e.source === "vendor_session")).toBe(true);
      expect(events.some((e) => e.type === "session.error")).toBe(false);
      // stderr is only matched, never recorded.
      expect(JSON.stringify(events)).not.toContain(NOT_FOUND);
    },
  );

  it("other stderr before a bare exit keeps the stored id and fails the turn", async () => {
    const s = await setup(async function* (options, _p, call) {
      if (call === 1) {
        yield init(["mcp__oma__bash"], "sdk-first");
        yield success;
        return;
      }
      options.stderr?.("Error: Invalid API key · Please run /login\n");
      throw new Error("Claude Code process exited with code 1");
    });
    await s.turn(userMsg("one"));
    s.restart();
    await s.turn(userMsg("two")).catch(() => undefined);
    expect(s.optionsSeen).toHaveLength(2);
    expect(s.metadata[VENDOR_SESSION_KEY]).toMatchObject({ harness: "claude-agent-sdk", session_id: "sdk-first" });
  });

  it("a failure before init that is not an unknown conversation keeps the stored id and fails the turn", async () => {
    const s = await setup(async function* (options, _p, call) {
      if (call === 1) {
        yield init(["mcp__oma__bash"], "sdk-first");
        yield assistant([{ type: "text", text: "first answer" }], "sdk-first");
        yield success;
        return;
      }
      if (options.resume) throw new Error("Claude Code process exited with code 1");
    });
    await s.turn(userMsg("one"));
    s.restart();
    await s.turn(userMsg("two")).catch(() => undefined);
    expect(s.optionsSeen).toHaveLength(2);
    expect(s.metadata[VENDOR_SESSION_KEY]).toMatchObject({ harness: "claude-agent-sdk", session_id: "sdk-first" });
  });

  it("the stored id is the authority: once cleared (an engine switch), the in-memory one is not resumed", async () => {
    const s = await setup(async function* (_o, _p, call) {
      yield init(["mcp__oma__bash"], call === 1 ? "sdk-first" : "sdk-second");
      yield assistant([{ type: "text", text: `answer ${call}` }], call === 1 ? "sdk-first" : "sdk-second");
      yield success;
    });
    await s.turn(userMsg("one"));
    delete s.metadata[VENDOR_SESSION_KEY];
    await s.turn(userMsg("two"));
    expect(s.optionsSeen[1].resume).toBeUndefined();
    expect(s.prompts[1]).toContain("<conversation_so_far>");
    expect(s.prompts[1]).toContain("answer 1");
  });

  // A scheduled wakeup runs on the agent's own engine, never on a session's
  // subscription override (registry.ts): its exchange is in the log only.
  describe("turns another engine ran in between", () => {
    const chatting = async function* (_o: Options, prompt: string, call: number) {
      yield init(["mcp__oma__bash"], "sdk-first");
      yield assistant([{ type: "text", text: `answer ${call} to ${prompt.slice(-5)}` }], "sdk-first");
      yield success;
    };

    it("are not hidden from Claude: the next turn starts a new conversation seeded with them", async () => {
      const s = await setup(chatting);
      await s.turn(userMsg("one"));
      await s.foreignTurn(
        { id: "sevt_wk_check", type: "user.message", content: [{ type: "text", text: "scheduled: check the deploy" }], metadata: { kind: "wakeup" } },
        "deploy is green",
      );
      await s.turn(userMsg("what happened?"));
      expect(s.optionsSeen).toHaveLength(2);
      expect(s.optionsSeen[1].resume).toBeUndefined();
      expect(s.prompts[1]).toContain("<conversation_so_far>");
      expect(s.prompts[1]).toContain("scheduled: check the deploy");
      expect(s.prompts[1]).toContain("deploy is green");
      expect(s.prompts[1].endsWith("what happened?")).toBe(true);
    });

    it("the same after an engine restart (the stored record says what it was given)", async () => {
      const s = await setup(chatting);
      await s.turn(userMsg("one"));
      s.restart();
      await s.foreignTurn({ id: "sevt_wk_x", type: "user.message", content: [{ type: "text", text: "scheduled ping" }] }, "pong");
      await s.turn(userMsg("and now?"));
      expect(s.optionsSeen[1].resume).toBeUndefined();
      expect(s.prompts[1]).toContain("pong");
    });

    it("missedTurns: an answered message after the last one given, never the current one or an unanswered one", () => {
      const ev = (type: string, id: string) => ({ type, id }) as never;
      const base = [ev("user.message", "m1"), ev("agent.message", "a1")];
      expect(missedTurns([...base, ev("user.message", "m2")], "m1", "m2")).toBe(false);
      expect(missedTurns([...base, ev("user.message", "wk"), ev("agent.message", "a2"), ev("user.message", "m3")], "m1", "m3")).toBe(true);
      expect(missedTurns([...base, ev("user.message", "wk"), ev("agent.tool_use", "t1")], "m1", undefined)).toBe(true);
      // A turn that failed before it started (nothing answered it).
      expect(missedTurns([...base, ev("user.message", "m2"), ev("session.error", "e"), ev("user.message", "m3")], "m1", "m3")).toBe(false);
      // Unknown: no record of what was given, or it is not in the log.
      expect(missedTurns([...base, ev("user.message", "wk"), ev("agent.message", "a2")], undefined, "m3")).toBe(false);
      expect(missedTurns([...base, ev("user.message", "wk"), ev("agent.message", "a2")], "gone", "m3")).toBe(false);
      // A wakeup started before the current message was posted, then answered
      // after it: logged M1, a1, W, M2, d1 — Claude never saw W's exchange.
      expect(missedTurns([...base, ev("user.message", "wk"), ev("user.message", "m2"), ev("agent.message", "d1")], "m1", "m2")).toBe(true);
      // M2 posted during Claude's own turn for M1 (answered by Claude): nothing missed.
      expect(missedTurns([ev("user.message", "m1"), ev("user.message", "m2"), ev("agent.message", "a1")], "m1", "m2")).toBe(false);
    });

    it("consecutive Claude turns still resume, and a record without the field resumes as before", async () => {
      const s = await setup(chatting);
      await s.turn(userMsg("one"));
      await s.turn(userMsg("two"));
      expect(s.optionsSeen[1].resume).toBe("sdk-first");
      expect(s.prompts[1]).toBe("two");
      // Written before the field existed: no way to tell, so resumed.
      s.restart();
      s.metadata[VENDOR_SESSION_KEY] = { harness: "claude-agent-sdk", session_id: "sdk-first" };
      await s.foreignTurn({ id: "sevt_wk_y", type: "user.message", content: [{ type: "text", text: "ping" }] }, "pong");
      await s.turn(userMsg("three"));
      expect(s.optionsSeen[2].resume).toBe("sdk-first");
    });
  });

  it("another engine's stored id is not resumed", async () => {
    const s = await setup(chat);
    s.metadata[VENDOR_SESSION_KEY] = { harness: "codex-sdk", session_id: "thread-abcdefgh" };
    await s.turn(userMsg("one"));
    expect(s.optionsSeen[0].resume).toBeUndefined();
  });
});

describe("claude-agent-sdk rate limits (G12)", () => {
  it("rate_limit_event becomes a session.warning, even before the init; 'allowed' is not reported", async () => {
    const s = await setup(async function* () {
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed" }, uuid: "u0", session_id: "sdk-00001" };
      yield {
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", resetsAt: 1_765_500_000, rateLimitType: "five_hour", utilization: 1 },
        uuid: "u1",
        session_id: "sdk-00001",
      };
      yield init(["mcp__oma__bash"]);
      yield {
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", resetsAt: 1_765_500_000, rateLimitType: "five_hour", utilization: 1 },
        uuid: "u2",
        session_id: "sdk-00001",
      };
      yield success;
    });
    await s.turn(userMsg("hi"));
    const warnings = (await s.log()).filter((e) => e.type === "session.warning" && e.source === "rate_limit");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].details).toEqual({
      harness: "claude-agent-sdk",
      status: "rejected",
      resetsAt: 1_765_500_000,
      rateLimitType: "five_hour",
      utilization: 1,
    });
    expect(warnings[0].message).toContain("limit reached");
  });
});

describe("claude-agent-sdk skills inlined in isolated sessions (G1b)", () => {
  it("inlines an index and bodies within the budget, behind OMA_DEFAULT_LOAD_SKILLS=1", async () => {
    const block = inlineSkillsBlock(
      [
        { name: "xlsx", content: "---\nname: xlsx\ndescription: Spreadsheets\n---\n# body" },
        { name: "huge", content: "z".repeat(20_000) },
      ],
      16_000,
    );
    expect(block).toContain("- xlsx: Spreadsheets");
    expect(block).toContain('<skill name="xlsx" source="attached skill">');
    expect(block).toContain("Not included this turn (too long): huge.");
    expect(block.length).toBeLessThan(17_000);
  });
});

describe("deferred-approval helpers", () => {
  it("one record per call whichever side reports it first; a minted id is matched to its stream block", () => {
    const broadcasts: SessionEvent[] = [];
    const pending: string[] = [];
    const a = new DeferredApprovals({ broadcast: (e) => broadcasts.push(e), pending });
    const id = a.fromBridge("bash", { command: "rm x" }, undefined);
    expect(id).toMatch(/^toolu_oma_/);
    a.fromStream("toolu_S", "bash", { command: "rm x" });
    expect(broadcasts.filter((e) => e.type === "agent.tool_use")).toHaveLength(1);
    expect(broadcasts.some((e) => e.type === "session.warning")).toBe(true);
    expect(pending).toEqual([id]);
    expect(a.suppressResult("toolu_S")).toBe(true);
  });

  it("collects the ids of consecutive requires_action idles back to the model's last output", () => {
    const ev = (e: Msg) => e as unknown as SessionEvent;
    const events = [
      ev({ type: "agent.tool_use", id: "A", name: "bash", input: {}, evaluated_permission: "ask" }),
      ev({ type: "agent.tool_use", id: "B", name: "write", input: {}, evaluated_permission: "ask" }),
      ev({ type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: ["A", "B"] } }),
      ev({ type: "user.tool_confirmation", tool_use_id: "A", result: "allow" }),
      ev({ type: "agent.tool_result", tool_use_id: "A", content: "ok" }),
      ev({ type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: ["B"] } }),
      ev({ type: "user.tool_confirmation", tool_use_id: "B", result: "deny" }),
      ev({ type: "agent.tool_result", tool_use_id: "B", content: "Denied: Tool execution was denied by the user.", is_error: true }),
    ];
    expect(approvalOutcomes(events).map((o) => [o.id, o.outcome, o.text])).toEqual([
      ["A", "approved", "ok"],
      ["B", "denied", ""],
    ]);
    expect(approvalOutcomes([...events, ev({ type: "agent.message", content: [] })])).toEqual([]);
  });

  it("digest: null with nothing earlier; never over the cap; keeps the newest", () => {
    expect(buildTranscriptDigest([])).toBeNull();
    const events = Array.from({ length: 200 }, (_, i) =>
      ({ type: i % 2 ? "agent.message" : "user.message", content: [{ type: "text", text: `m${i} ${"w".repeat(900)}` }] }) as unknown as SessionEvent,
    );
    const d = buildTranscriptDigest(events, { maxChars: 10_000 })!;
    expect(d.length).toBeLessThanOrEqual(10_000);
    expect(d).toContain("m199");
    expect(d).not.toContain("m0 ");
  });
});

describe("claude-agent-sdk host mode safety floor (G4)", () => {
  it("a policy `ask` is a deny with a clear message, and asked-for built-ins are removed up front", async () => {
    vi.stubEnv("OMA_REQUIRE_ISOLATED_SANDBOX", "");
    let options: Options = {};
    const query = ((input: { options: Options }) => {
      options = input.options;
      return (async function* () {
        yield success;
      })();
    }) as never;
    const broadcasts: Array<Record<string, any>> = [];
    const ctx = {
      agent: {
        id: "agent-1",
        model: "claude-opus-5-5",
        effective_policy: {
          rules: [
            { selector: "mcp__gmail__*", effect: "ask" },
            { selector: "read", effect: "ask" },
            { selector: "bash", effect: "allow" },
          ],
        },
      },
      session_id: "sess-host",
      tenant_id: "tnt-1",
      tools: {},
      systemPrompt: "",
      userMessage: { content: [{ type: "text", text: "hi" }] },
      runtime: {
        broadcast: (e: Record<string, any>) => broadcasts.push(e),
        broadcastStreamStart: async () => {},
        broadcastChunk: async () => {},
        broadcastStreamEnd: async () => {},
        sandbox: null,
      },
    };
    await new ClaudeAgentSdkHarness({ query }).run(ctx as never);
    expect(options.permissionMode).toBe("default");
    expect(options.disallowedTools).toContain("Read");
    expect(options.disallowedTools).not.toContain("Bash");
    const can = options.canUseTool as (n: string, i: object) => Promise<{ behavior: string; message?: string }>;
    const asked = await can("mcp__gmail__send_email", { to: "x" });
    expect(asked.behavior).toBe("deny");
    expect(asked.message).toContain("needs the user's approval");
    expect(broadcasts.some((b) => b.type === "session.warning" && b.source === "tool_permission")).toBe(true);
    expect((await can("Bash", { command: "ls" })).behavior).toBe("allow");
  });
});
