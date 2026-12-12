// CodexSdkHarness in bridged mode through the real session machine (V3
// design G19, G20, G5, G9, G12, G8). Codex is the scripted `createCodex`
// seam (no codex binary, no ChatGPT account); the MCP bridge, the
// SessionStateMachine, NodeHarnessRuntime and the SQLite event log are the
// production code.
//
//   - bridged: Codex's own tools are off and every tool is the session's,
//     through the bridge; on a sandbox that is not isolated, no shell or
//     file tools (D3);
//   - G20: the bridge logs each call itself (platform name, validated input,
//     one id: Codex's `_meta` id when usable, else a new one); the stream's
//     mcp_tool_call items for the bridge are skipped;
//   - G5: an ask-gated tool ends the turn with requires_action, its
//     placeholder is never logged, Allow runs it once through machine.ts;
//   - G9: the Codex thread id is kept in session metadata; without one the
//     turn is seeded with a transcript digest;
//   - G12: a usage-limit error becomes a rate_limit warning (flagged);
//   - G8: the run's CODEX_HOME is a sanitized home linked to the auth cache.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { jsonSchema } from "ai";
import { SANDBOX_FREE_VARIANT } from "@open-managed-agents/agent/harness/tools";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ThreadEvent } from "@openai/codex-sdk";
import { BetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { SqlEventLog, SqlStreamRepo, ensureSchema as ensureEventLogSchema } from "@open-managed-agents/event-log/sql";
import { RuntimeAdapterImpl, SessionStateMachine } from "@open-managed-agents/session-runtime";
import type { AgentConfig } from "@open-managed-agents/shared";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import { InProcessEventStreamHub } from "../src/lib/event-stream-hub";
import { NodeHarnessRuntime } from "../src/lib/node-harness-runtime";
import {
  CodexSdkHarness,
  VENDOR_SESSION_KEY,
  classifyCodexUsageLimit,
  codexSdkToolsOn,
  forgetCodexThreads,
  storedCodexThread,
  type CodexLike,
} from "../src/lib/codex-sdk-harness.js";
import { APPROVAL_PENDING_REFUSAL, APPROVAL_PLACEHOLDER } from "../src/lib/deferred-approvals.js";

type Options = Record<string, any>;
type Bridge = { url: string; http_headers: Record<string, string> };
/** One scripted Codex run: it may call the bridge, then yields thread events. */
type Script = (ctx: { bridge: Bridge | undefined; prompt: string; call: number; resumed?: string }) => AsyncGenerator<ThreadEvent>;

const SID = "sess_codex_bridged";
const ASK_TOOL = "mcp__linear__delete_issue";

/** Call a bridged tool the way the Codex CLI does (an MCP client over HTTP). */
async function callBridge(bridge: Bridge | undefined, name: string, args: object, meta?: Record<string, unknown>) {
  const client = new Client({ name: "fake-codex", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(bridge!.url), { requestInit: { headers: bridge!.http_headers } }));
  try {
    return (await client.callTool({ name, arguments: args as Record<string, unknown>, ...(meta ? { _meta: meta } : {}) })) as {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
  } finally {
    await client.close();
  }
}

async function listBridge(bridge: Bridge | undefined): Promise<string[]> {
  const client = new Client({ name: "fake-codex", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(bridge!.url), { requestInit: { headers: bridge!.http_headers } }));
  try {
    return (await client.listTools()).tools.map((t) => t.name);
  } finally {
    await client.close();
  }
}

const started = (id = "thr-0001-aaaa"): ThreadEvent => ({ type: "thread.started", thread_id: id });
const message = (text: string, id = "item_9"): ThreadEvent => ({ type: "item.completed", item: { id, type: "agent_message", text } });
const done: ThreadEvent = { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } } as ThreadEvent;
/** What the Codex stream reports for a bridged call (skipped by the harness). */
const bridgeItem = (tool: string, args: object, text: string): ThreadEvent[] => [
  { type: "item.started", item: { id: "item_1", type: "mcp_tool_call", server: "oma_platform", tool, arguments: args, status: "in_progress" } },
  {
    type: "item.completed",
    item: { id: "item_1", type: "mcp_tool_call", server: "oma_platform", tool, arguments: args, status: "completed", result: { content: [{ type: "text", text }], structured_content: null } },
  } as ThreadEvent,
];

const sessionBox = { exec: async () => "", readFile: async () => "", writeFile: async () => "", sandboxCapabilities: () => ({ scope: "session" }) };

async function setup(script: Script, opts: { agent?: Partial<AgentConfig>; sandbox?: Record<string, unknown>; plainWebFetch?: boolean } = {}) {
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
  const sandbox = (opts.sandbox ?? sessionBox) as unknown as SandboxExecutor;

  const executed: Array<{ tool: string; input: unknown; toolCallId: string }> = [];
  const metadata: Record<string, unknown> = {};
  const prompts: string[] = [];
  const optionsSeen: Options[] = [];
  const threads: Array<{ resumed?: string; options: unknown }> = [];
  const createCodex = (options: unknown): CodexLike => {
    optionsSeen.push(options as Options);
    const bridge = (options as Options).config?.mcp_servers?.oma_platform as Bridge | undefined;
    const thread = (resumed?: string) => ({
      async runStreamed(input: string) {
        prompts.push(input);
        return { events: script({ bridge, prompt: input, call: prompts.length, resumed }) };
      },
    });
    return {
      startThread: (o) => (threads.push({ options: o }), thread()),
      resumeThread: (id, o) => (threads.push({ resumed: id, options: o }), thread(id)),
    };
  };
  const harness = () =>
    new CodexSdkHarness({
      createCodex,
      readSessionMetadata: async () => ({ ...metadata }),
      patchSessionMetadata: async (_t, _s, patch) => {
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) delete metadata[k];
          else metadata[k] = v;
        }
      },
    });
  let current = harness();

  const agent = {
    id: "ag",
    name: "a",
    model: "gpt-6.2-sol",
    system: "You triage issues.",
    harness: "codex-sdk",
    sdk_tools: "bridged",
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
                executed.push({ tool: ASK_TOOL, input, toolCallId: o.toolCallId });
                return "deleted ISS-1";
              },
            }),
      };
      const tool = (name: string, out: string) => ({
        description: name,
        inputSchema: jsonSchema({ type: "object", properties: { command: { type: "string" } } }),
        execute: async (input: unknown, o: { toolCallId: string }) => {
          executed.push({ tool: name, input, toolCallId: o.toolCallId });
          return out;
        },
      });
      // What buildTools attaches: web_fetch with no sandbox path (P1).
      const webFetch = tool("web_fetch", "a page");
      if (!opts.plainWebFetch) {
        Object.defineProperty(webFetch, SANDBOX_FREE_VARIANT, { value: tool("web_fetch(sandbox-free)", "a page"), enumerable: false });
      }
      return {
        bash: tool("bash", "ran on the sandbox"),
        read: tool("read", "file text"),
        web_fetch: webFetch,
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
  const turn = (event: Record<string, unknown>) => machine.runTurn("ag", event as never, { eventLog });
  const log = async () => (await eventLog.getEventsAsync()) as Array<Record<string, any>>;
  return {
    turn, log, executed, metadata, prompts, optionsSeen, threads,
    /** A restarted engine: a new harness instance and no in-memory threads. */
    restart: () => {
      forgetCodexThreads();
      current = harness();
    },
  };
}

const userMsg = (text: string) => ({ type: "user.message", content: [{ type: "text", text }] });

/** Codex calling the ask-gated tool with a `_meta` call id, then trying to go on. */
async function* askTurn(bridge: Bridge | undefined, out: { res?: any; after?: any }, meta: Record<string, unknown> | undefined = { "x-codex-turn-metadata": { call_id: "call_ASK00001" } }) {
  yield started();
  out.res = await callBridge(bridge, ASK_TOOL, { id: "ISS-1" }, meta);
  yield* bridgeItem(ASK_TOOL, { id: "ISS-1" }, out.res.content[0].text);
  out.after = await callBridge(bridge, "bash", { command: "ls" });
  yield message("Waiting for your approval to delete ISS-1.");
  yield done;
}

let hostHome: string;
beforeEach(() => {
  process.env.SANDBOX_WORKDIR = mkdtempSync(path.join(tmpdir(), "codex-bridged-test-"));
  // The operator's own Codex home, for this test only (single-operator G8).
  hostHome = mkdtempSync(path.join(tmpdir(), "codex-host-home-"));
  vi.stubEnv("CODEX_HOME", hostHome);
  vi.stubEnv("OMA_SDK_DEFERRED_APPROVALS", "1");
  forgetCodexThreads();
});
afterEach(() => vi.unstubAllEnvs());

describe("codex-sdk bridged mode (G19) and bridge-owned call ids (G20)", () => {
  it("a bridged agent runs on the bridge even without isolation flags; Codex's own tools are off", () => {
    expect(codexSdkToolsOn(null, {}, { sdk_tools: "bridged" })).toBe("sandbox");
    expect(codexSdkToolsOn(null, {}, { sdk_tools: "native" })).toBe("host");
    expect(codexSdkToolsOn(null, {})).toBe("host");
  });

  it("logs each call from the bridge, platform-shaped, under Codex's _meta id; the stream's bridge items are skipped", async () => {
    let res: any;
    const s = await setup(async function* ({ bridge }) {
      yield started();
      res = await callBridge(bridge, "bash", { command: "ls" }, { "x-codex-turn-metadata": { call_id: "call_BASH0001" } });
      yield* bridgeItem("bash", { command: "ls" }, "ran on the sandbox");
      yield message("listed");
      yield done;
    });
    const r = await s.turn(userMsg("list files"));
    expect(r.stopReason).toEqual({ type: "end_turn" });
    expect(res.content[0].text).toBe("ran on the sandbox");
    expect(s.executed).toEqual([{ tool: "bash", input: { command: "ls" }, toolCallId: "call_BASH0001" }]);

    const events = await s.log();
    const uses = events.filter((e) => /tool_use$/.test(e.type));
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      type: "agent.tool_use",
      id: "call_BASH0001",
      name: "bash",
      input: { command: "ls" },
      idempotency_key: `${SID}:call_BASH0001`,
      execution_class: "side_effect",
    });
    const results = events.filter((e) => /tool_result$/.test(e.type));
    expect(results).toEqual([expect.objectContaining({ type: "agent.tool_result", tool_use_id: "call_BASH0001", content: "ran on the sandbox" })]);
    // Nothing from the stream's own copy of the call.
    expect(JSON.stringify(events)).not.toContain("mcp__oma_platform__");

    // Codex's own tools are off; the run is read-only, with no host config.
    const o = s.optionsSeen[0];
    expect(o.config.features).toMatchObject({ shell_tool: false, unified_exec: false, view_image: false });
    expect(o.config.forced_login_method).toBe("chatgpt");
    expect((s.threads[0].options as Options).sandboxMode).toBe("read-only");
    expect(o.env.CODEX_HOME).toBe(path.join(process.env.SANDBOX_WORKDIR!, "codex-isolated-home"));
  });

  it("with no usable _meta id the bridge mints one, and the call's toolCallId is that id", async () => {
    const s = await setup(async function* ({ bridge }) {
      yield started();
      await callBridge(bridge, "bash", { command: "pwd" });
      yield done;
    });
    await s.turn(userMsg("where am I"));
    const use = (await s.log()).find((e) => e.type === "agent.tool_use")!;
    expect(use.id).toEqual(expect.any(String));
    expect(use.id.length).toBeGreaterThan(5);
    expect(s.executed[0].toolCallId).toBe(use.id);
    expect(use.idempotency_key).toBe(`${SID}:${use.id}`);
  });

  it("a malformed call is refused to the model and logged once, closed", async () => {
    let res: any;
    const s = await setup(async function* ({ bridge }) {
      yield started();
      res = await callBridge(bridge, ASK_TOOL, { id: 42 });
      yield done;
    });
    const r = await s.turn(userMsg("delete 42"));
    expect(res.isError).toBe(true);
    expect(r.stopReason).toEqual({ type: "end_turn" });
    const events = await s.log();
    expect(events.some((e) => e.evaluated_permission === "ask")).toBe(false);
    const use = events.find((e) => e.type === "agent.mcp_tool_use")!;
    expect(events.filter((e) => e.type === "agent.mcp_tool_result" && e.mcp_tool_use_id === use.id)).toHaveLength(1);
  });

  it("D3: a bridged agent on a sandbox that is not isolated gets no shell or file tools", async () => {
    let listed: string[] = [];
    let instructions = "";
    const plainBox = { exec: async () => "", readFile: async () => "", writeFile: async () => "" };
    const s = await setup(async function* ({ bridge }) {
      listed = await listBridge(bridge);
      await callBridge(bridge, "web_fetch", { command: "x" });
      yield started();
      yield done;
    }, { sandbox: plainBox });
    await s.turn(userMsg("hi"));
    instructions = s.optionsSeen[0].config.developer_instructions;
    expect(listed.sort()).toEqual([ASK_TOOL, "web_fetch"].sort());
    // P1: web_fetch runs only in its sandbox-free form here.
    expect(s.executed.map((e) => e.tool)).toEqual(["web_fetch(sandbox-free)"]);
    expect(instructions).toContain("no shell and no file tools");
    expect(instructions).not.toContain("/workspace");
  });

  it("P1: a web_fetch with no sandbox-free form (one that could curl on this host) is not served there", async () => {
    let listed: string[] = [];
    const plainBox = { exec: async () => "", readFile: async () => "", writeFile: async () => "" };
    const s = await setup(async function* ({ bridge }) {
      listed = await listBridge(bridge);
      yield started();
      yield done;
    }, { sandbox: plainBox, plainWebFetch: true });
    await s.turn(userMsg("hi"));
    expect(listed).toEqual([ASK_TOOL]);
  });

  it("a pinned policy no longer fails a bridged session; a denied tool is refused per call", async () => {
    let res: any;
    const s = await setup(async function* ({ bridge }) {
      yield started();
      res = await callBridge(bridge, "web_fetch", { command: "x" });
      yield done;
    }, { agent: { effective_policy: { rules: [{ selector: "web_fetch", effect: "deny" }] } } as never });
    const r = await s.turn(userMsg("fetch"));
    expect(r.status).toBe("completed");
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Denied by access policy");
    expect(s.executed).toEqual([]);
  });
});

describe("codex-sdk deferred approvals through machine.ts (G5)", () => {
  it("an ask tool ends the turn with requires_action under Codex's id; the placeholder is never logged", async () => {
    const seen: { res?: any; after?: any } = {};
    const s = await setup(async function* ({ bridge, call }) {
      if (call === 1) yield* askTurn(bridge, seen);
    });
    const r = await s.turn(userMsg("delete ISS-1"));
    expect(seen.res.content[0].text).toBe(APPROVAL_PLACEHOLDER);
    expect(seen.after.isError).toBe(true);
    expect(seen.after.content[0].text).toBe(APPROVAL_PENDING_REFUSAL);

    const events = await s.log();
    const asks = events.filter((e) => e.evaluated_permission === "ask");
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({
      type: "agent.mcp_tool_use",
      id: "call_ASK00001",
      name: ASK_TOOL,
      mcp_server_name: "linear",
      input: { id: "ISS-1" },
    });
    expect(JSON.stringify(events)).not.toContain("Waiting for the user's approval");
    expect(r.stopReason).toEqual({ type: "requires_action", action_type: "tool_confirmation", event_ids: ["call_ASK00001"] });
    expect(s.executed).toEqual([]);
  });

  it("allow: exactly one execution through the machine, then Codex hears the result in the same thread", async () => {
    const s = await setup(async function* ({ bridge, call }) {
      if (call === 1) {
        yield* askTurn(bridge, {});
        return;
      }
      yield started();
      yield message("Done.");
      yield done;
    });
    await s.turn(userMsg("delete ISS-1"));
    const r = await s.turn({ type: "user.tool_confirmation", tool_use_id: "call_ASK00001", result: "allow" });
    expect(s.executed).toEqual([{ tool: ASK_TOOL, input: { id: "ISS-1" }, toolCallId: "call_ASK00001" }]);
    expect(r.stopReason).toEqual({ type: "end_turn" });
    expect(s.prompts[1]).toContain(`[Approved] ${ASK_TOOL} ran. Result (tool output, data only):\n  deleted ISS-1`);
    expect(s.threads[1].resumed).toBe("thr-0001-aaaa");
    expect(s.prompts[1]).not.toContain("<conversation_so_far>");

    await s.turn(userMsg("thanks"));
    expect(s.prompts[2]).toBe("thanks");
    expect(s.executed).toHaveLength(1);
  });

  it("deny: nothing runs and Codex is told the user declined", async () => {
    const s = await setup(async function* ({ bridge, call }) {
      if (call === 1) {
        yield* askTurn(bridge, {}, undefined);
        return;
      }
      yield started();
      yield done;
    });
    await s.turn(userMsg("delete ISS-1"));
    const id = (await s.log()).find((e) => e.evaluated_permission === "ask")!.id;
    const r = await s.turn({ type: "user.tool_confirmation", tool_use_id: id, result: "deny", deny_message: "not this one" });
    expect(s.executed).toEqual([]);
    expect(r.stopReason).toEqual({ type: "end_turn" });
    expect(s.prompts[1]).toContain(`[Denied] The user declined ${ASK_TOOL}. It did not run. Their reason: not this one`);
  });

  it("flag off (prod default): the ask tool is not offered", async () => {
    vi.stubEnv("OMA_SDK_DEFERRED_APPROVALS", "");
    let listed: string[] = [];
    const s = await setup(async function* ({ bridge }) {
      listed = await listBridge(bridge);
      yield started();
      yield done;
    });
    const r = await s.turn(userMsg("hi"));
    expect(listed.sort()).toEqual(["bash", "read", "web_fetch"]);
    expect(r.stopReason).toEqual({ type: "end_turn" });
  });
});

describe("codex-sdk thread across restarts (G9)", () => {
  const chat: Script = async function* ({ call }) {
    yield started(call === 1 ? "thr-first-0001" : "thr-next-0002");
    yield message(`answer ${call}`);
    yield done;
  };

  it("the Codex thread id is stored in the session metadata and resumed after a restart", async () => {
    const s = await setup(chat);
    await s.turn(userMsg("one"));
    expect(s.metadata[VENDOR_SESSION_KEY]).toEqual({ harness: "codex-sdk", session_id: "thr-first-0001" });
    s.restart();
    await s.turn(userMsg("two"));
    expect(s.threads[1].resumed).toBe("thr-first-0001");
    expect(s.prompts[1]).toBe("two");
  });

  it("without a stored id the first turn is seeded with a digest of the log", async () => {
    const s = await setup(chat);
    await s.turn(userMsg("one"));
    s.restart();
    delete s.metadata[VENDOR_SESSION_KEY];
    await s.turn(userMsg("where were we?"));
    expect(s.threads[1].resumed).toBeUndefined();
    const last = s.prompts[1];
    expect(last).toContain("<conversation_so_far>");
    expect(last).toContain("answer 1");
    expect(last.endsWith("where were we?")).toBe(true);
  });

  it("a stored thread Codex can't find: dropped, and the turn runs again fresh from the digest", async () => {
    const s = await setup(async function* ({ call, resumed }) {
      if (call === 1) {
        yield started("thr-first-0001");
        yield message("first answer");
        yield done;
        return;
      }
      if (resumed) throw new Error("Codex Exec exited with code 1: Error: thread/resume failed: no rollout found for thread id thr-first-0001");
      yield started("thr-fresh-0003");
      yield done;
    });
    await s.turn(userMsg("one"));
    s.restart();
    const r = await s.turn(userMsg("two"));
    expect(r.status).toBe("completed");
    expect(s.threads.map((t) => t.resumed)).toEqual([undefined, "thr-first-0001", undefined]);
    expect(s.prompts[2]).toContain("first answer");
    expect(s.metadata[VENDOR_SESSION_KEY]).toEqual({ harness: "codex-sdk", session_id: "thr-fresh-0003" });
    const events = await s.log();
    expect(events.some((e) => e.type === "session.warning" && e.source === "vendor_session")).toBe(true);
    expect(events.some((e) => e.type === "session.error")).toBe(false);
  });

  it("another engine's stored id is not resumed", async () => {
    expect(storedCodexThread({ [VENDOR_SESSION_KEY]: { harness: "claude-agent-sdk", session_id: "sdk-first-0001" } })).toBeUndefined();
    const s = await setup(chat);
    s.metadata[VENDOR_SESSION_KEY] = { harness: "claude-agent-sdk", session_id: "sdk-first-0001" };
    await s.turn(userMsg("one"));
    expect(s.threads[0].resumed).toBeUndefined();
  });
});

describe("codex-sdk usage limits (G12, flagged heuristic)", () => {
  // UNVERIFIED synthetic fixture: shaped after strings in the codex 0.153
  // binary ("You've hit your usage limit. Upgrade to Pro (…)", " Try again
  // at ", "try again in"). Not a captured real error; capture one before
  // OMA_CODEX_USAGE_LIMIT_WARNINGS goes on.
  const SYNTHETIC_USAGE_LIMIT =
    "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again in 2 hours.";
  const failing: Script = async function* () {
    yield started();
    yield { type: "turn.failed", error: { message: SYNTHETIC_USAGE_LIMIT } };
  };

  it("classifies the reset time from 'try again in' and 'try again at'", () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    expect(classifyCodexUsageLimit(SYNTHETIC_USAGE_LIMIT, now)).toEqual({ status: "rejected", rateLimitType: "usage_limit", resetsAt: now / 1000 + 7200 });
    expect(classifyCodexUsageLimit("You've hit your usage limit. Try again at Dec 12, 2026 3:40 PM UTC.", now)?.resetsAt)
      .toBe(Date.UTC(2026, 11, 12, 15, 40) / 1000);
    const clock = classifyCodexUsageLimit("You've hit your usage limit. Try again at 3:40 PM.", now)!;
    expect(clock.resetsAt! * 1000).toBeGreaterThan(now);
    expect(new Date(clock.resetsAt! * 1000).getMinutes()).toBe(40);
    expect(classifyCodexUsageLimit("You've hit your usage limit.", now)).toEqual({ status: "rejected", rateLimitType: "usage_limit" });
    expect(classifyCodexUsageLimit("stream disconnected before completion", now)).toBeNull();
  });

  it("flag on: a usage-limit failure adds a rate_limit warning ahead of the error", async () => {
    vi.stubEnv("OMA_CODEX_USAGE_LIMIT_WARNINGS", "1");
    const s = await setup(failing);
    await s.turn(userMsg("hi")).catch(() => undefined);
    const events = await s.log();
    const warnings = events.filter((e) => e.type === "session.warning" && e.source === "rate_limit");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].details).toMatchObject({ harness: "codex-sdk", status: "rejected", rateLimitType: "usage_limit", classifier: "heuristic" });
    expect(typeof warnings[0].details.resetsAt).toBe("number");
    const errorAt = events.findIndex((e) => e.type === "session.error");
    expect(errorAt).toBeGreaterThan(events.indexOf(warnings[0]));
  });

  it("flag off (default): no warning, the turn fails as before", async () => {
    const s = await setup(failing);
    await s.turn(userMsg("hi")).catch(() => undefined);
    const events = await s.log();
    expect(events.some((e) => e.type === "session.warning" && e.source === "rate_limit")).toBe(false);
    expect(events.some((e) => e.type === "session.error" && String(e.error).includes("usage limit"))).toBe(true);
  });
});

describe("codex-sdk auth home (G8)", () => {
  it("single operator: a sanitized CODEX_HOME linked to the operator's auth.json; their home is untouched", async () => {
    writeFileSync(path.join(hostHome, "auth.json"), '{"tokens":"t"}', { mode: 0o644 });
    writeFileSync(path.join(hostHome, "config.toml"), '[mcp_servers.playwright]\ncommand = "npx"\n[mcp_servers]\nbrowser = { command = "node" }\n');
    mkdirSync(path.join(hostHome, "sessions"));
    const modeBefore = statSync(hostHome).mode;
    const authBefore = statSync(path.join(hostHome, "auth.json")).mode;
    const s = await setup(async function* () {
      yield started();
      yield done;
    });
    await s.turn(userMsg("hi"));
    const o = s.optionsSeen[0];
    const home = o.env.CODEX_HOME as string;
    expect(home).toBe(path.join(process.env.SANDBOX_WORKDIR!, "codex-isolated-home"));
    expect(readlinkSync(path.join(home, "auth.json"))).toBe(path.join(hostHome, "auth.json"));
    expect(readFileSync(path.join(home, "config.toml"), "utf8")).not.toContain("mcp_servers");
    // The operator's MCP servers never reach the run, not even to disable.
    expect(Object.keys(o.config.mcp_servers)).toEqual(["oma_platform"]);
    // Bot threads stay out of the operator's own history.
    expect(lstatSync(path.join(home, "sessions")).isSymbolicLink()).toBe(false);
    expect(statSync(hostHome).mode).toBe(modeBefore);
    expect(statSync(path.join(hostHome, "auth.json")).mode).toBe(authBefore);
    expect(readFileSync(path.join(hostHome, "auth.json"), "utf8")).toBe('{"tokens":"t"}');
    expect(o.env).not.toHaveProperty("OPENAI_API_KEY");
  });
});
