// AcpHarness (harness "acp", Gemini CLI over ACP) end to end against the mock
// ACP agent from packages/acp-runtime (a real child process speaking ACP v1):
// streaming, bridged tool calls run on the session's tools and logged by the
// bridge, permission requests (built-ins refused), cancel, warm child reuse,
// session/load resume and G9 seeding, the clean spawn env, and the model
// guard that refuses any request declaring a tool the session does not serve.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { jsonSchema } from "ai";
import { SANDBOX_FREE_VARIANT } from "@open-managed-agents/agent/harness/tools";
import { z } from "zod";
import {
  AcpHarness,
  acpAllowed,
  acpChildCount,
  acpChildEnv,
  acpEnabled,
  declaredTools,
  disposeAcpChildren,
  geminiSettings,
  geminiToolName,
  servedTools,
  startGeminiGuard,
  storedAcpSession,
  VENDOR_SESSION_KEY,
  type AcpHarnessDeps,
} from "../src/lib/acp-harness.js";

const MOCK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/acp-runtime/test/fixtures/mock-acp-agent.mjs",
);

/** Ambient secrets a host process may hold; none may reach the child. */
const AMBIENT = {
  ANTHROPIC_API_KEY: "sk-ant-ambient",
  ANTHROPIC_AUTH_TOKEN: "ambient",
  OPENAI_API_KEY: "sk-ambient",
  GEMINI_API_KEY: "ambient-gemini",
  GOOGLE_API_KEY: "ambient-google",
  GOOGLE_APPLICATION_CREDENTIALS: "/ambient.json",
  CLAUDE_CODE_OAUTH_TOKEN: "ambient-oauth",
  DATABASE_URL: "postgres://ambient",
  DAYTONA_API_KEY: "ambient-daytona",
  COMPOSIO_API_KEY: "ambient-composio",
  BETTER_AUTH_SECRET: "ambient-auth",
};
const ENGINE_KEY = "engine-gemini-key-for-tests";

let workdir: string;
function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    TMPDIR: tmpdir(),
    SANDBOX_WORKDIR: workdir,
    OMA_ENABLE_ACP: "1",
    OMA_ACP_ALLOWED_AGENTS: "tnt-1/agent-1",
    OMA_ACP_GEMINI_API_KEY: ENGINE_KEY,
    ...AMBIENT,
    ...extra,
  };
}

function harness(
  opts: {
    env?: Record<string, string>;
    load?: boolean;
    meta?: Map<string, Record<string, unknown>>;
    upstream?: string;
    usage?: unknown[];
    resolveCredential?: AcpHarnessDeps["resolveCredential"];
  } = {},
) {
  const meta = opts.meta ?? new Map<string, Record<string, unknown>>();
  const h = new AcpHarness({
    env: opts.env ?? baseEnv(),
    agentCommand: () => ({ command: process.execPath, args: [MOCK, "--experimental-acp", ...(opts.load ? ["--mock-load-session"] : [])] }),
    readSessionMetadata: async (_t, s) => meta.get(s) ?? {},
    patchSessionMetadata: async (_t, s, patch) => {
      const cur = { ...(meta.get(s) ?? {}) };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete cur[k];
        else cur[k] = v;
      }
      meta.set(s, cur);
    },
    modelUpstream: opts.upstream,
    recordUsage: opts.usage ? (_t, _s, _a, u) => void opts.usage!.push(u) : undefined,
    resolveCredential: opts.resolveCredential,
  });
  return { h, meta };
}

// A platform built-in name, so it is logged as agent.tool_use (DefaultHarness's toolCallEvents).
const echoTool = {
  description: "Fetch a page",
  inputSchema: z.object({ text: z.string() }),
  execute: async ({ text }: { text: string }) => `echoed ${text}`,
};
const bashTool = {
  description: "Run a shell command",
  inputSchema: jsonSchema({ type: "object", properties: { command: { type: "string" } }, required: ["command"] }),
  execute: async () => "ran",
};

function makeCtx(text: string, o: { sessionId?: string; tools?: Record<string, unknown>; agent?: object; events?: unknown[]; abort?: AbortSignal; sandbox?: object } = {}) {
  const events: Array<Record<string, any>> = [];
  const chunks: string[] = [];
  const pending: string[] = [];
  const history = [...(o.events ?? [])];
  const runtime = {
    broadcast: (e: Record<string, any>) => void events.push(e),
    persist: async (e: Record<string, any>) => void events.push(e),
    broadcastStreamStart: async () => {},
    broadcastChunk: async (_id: string, d: string) => void chunks.push(d),
    broadcastStreamEnd: async () => {},
    broadcastThinkingStart: async () => {},
    broadcastThinkingChunk: async () => {},
    broadcastThinkingEnd: async () => {},
    broadcastToolInputStart: async () => {},
    broadcastToolInputChunk: async () => {},
    broadcastToolInputEnd: async () => {},
    pendingConfirmations: pending,
    abortSignal: o.abort,
    history: { getEvents: () => history },
    sandbox: o.sandbox ?? { sandboxCapabilities: () => ({ scope: "agent" }), exec: async () => "" },
  };
  const ctx = {
    agent: { id: "agent-1", model: "gemini-2.5-flash", tools: [], ...(o.agent ?? {}) },
    session_id: o.sessionId ?? `sess-${Math.random().toString(36).slice(2)}`,
    tenant_id: "tnt-1",
    tools: o.tools ?? { web_fetch: echoTool, bash: bashTool },
    systemPrompt: "You are Scout, a research bot.",
    userMessage: { id: `msg-${Math.random().toString(36).slice(2)}`, content: [{ type: "text", text }] },
    runtime,
  };
  return { ctx: ctx as never, events, chunks, pending, sessionId: ctx.session_id };
}
const messages = (events: Array<Record<string, any>>) =>
  events.filter((e) => e.type === "agent.message").map((e) => e.content[0].text as string);

beforeEach(() => {
  workdir = mkdtempSync(path.join(tmpdir(), "acp-harness-test-"));
});
afterEach(async () => {
  await disposeAcpChildren();
});

describe("operator gate", () => {
  it("needs OMA_ENABLE_ACP=1 AND an allowlist; unset allowlist approves nobody", () => {
    expect(acpEnabled({ OMA_ENABLE_ACP: "1" })).toBe(false);
    expect(acpEnabled({ OMA_ACP_ALLOWED_AGENTS: "t/a" })).toBe(false);
    expect(acpAllowed({ OMA_ENABLE_ACP: "1", OMA_ACP_ALLOWED_AGENTS: "" }, "t", "a")).toBe(false);
    const env = { OMA_ENABLE_ACP: "1", OMA_ACP_ALLOWED_AGENTS: "t/a, u/*" };
    expect(acpAllowed(env, "t", "a")).toBe(true);
    expect(acpAllowed(env, "t", "b")).toBe(false);
    expect(acpAllowed(env, "u", "anything")).toBe(true);
    expect(acpAllowed(env, "u", "*")).toBe(false);
  });

  it("refuses the turn when switched off, not approved, or on Antigravity", async () => {
    const off = harness({ env: baseEnv({ OMA_ENABLE_ACP: "0" }) });
    await expect(off.h.run(makeCtx("hi").ctx)).rejects.toThrow(/switched off/);
    const notMine = harness({ env: baseEnv({ OMA_ACP_ALLOWED_AGENTS: "tnt-1/other" }) });
    await expect(notMine.h.run(makeCtx("hi").ctx)).rejects.toThrow(/not approved/);
    const agy = harness();
    await expect(agy.h.run(makeCtx("hi", { agent: { metadata: { acp_agent: "antigravity" } } }).ctx)).rejects.toThrow(
      /Google's written terms/,
    );
    const noKey = harness({ env: baseEnv({ OMA_ACP_GEMINI_API_KEY: "" }) });
    await expect(noKey.h.run(makeCtx("hi").ctx)).rejects.toThrow(/No Gemini API key/);
    expect(acpChildCount()).toBe(0);
  });
});

describe("AcpHarness with a mock ACP agent", () => {
  it("streams thinking and the message into the log", async () => {
    const { h } = harness();
    const t = makeCtx("@stream");
    await h.run(t.ctx);
    expect(messages(t.events)).toEqual(["Hello, world"]);
    expect(t.events.find((e) => e.type === "agent.thinking")?.text).toBe("Thinking it over.");
    expect(t.chunks.join("")).toBe("Hello, world");
  });

  it("the spawn env has no ambient vendor key, a stand-in Gemini key, and a per-agent Gemini home", async () => {
    for (const [k, v] of Object.entries(AMBIENT)) process.env[k] = v;
    try {
      const { h } = harness();
      const t = makeCtx("@env");
      await h.run(t.ctx);
      const report = JSON.parse(messages(t.events)[0]);
      for (const k of Object.keys(AMBIENT)) {
        if (k === "GEMINI_API_KEY") continue;
        expect(report.names).not.toContain(k);
      }
      // GEMINI_API_KEY is the guard's stand-in, never the engine's or the ambient key.
      expect(report.names).toContain("GEMINI_API_KEY");
      expect(report.keyPrefix).toBe("oma-acp-");
      expect(JSON.stringify(report)).not.toContain(ENGINE_KEY);
      expect(report.names).not.toContain("SANDBOX_WORKDIR");
      expect(report.names).not.toContain("OMA_ACP_GEMINI_API_KEY");
      const home = report.echo.GEMINI_CLI_HOME as string;
      expect(home.startsWith(path.join(workdir, "acp", "agents"))).toBe(true);
      expect(report.cwd.startsWith(path.join(fs_realpath(home), "work"))).toBe(true);
      // The agent's settings.json holds what every session shares; the
      // session's own system-scope file adds the tools and the model.
      const agentSettings = JSON.parse(readFileSync(path.join(home, ".gemini", "settings.json"), "utf8"));
      expect(agentSettings.tools).toBeUndefined();
      expect(agentSettings.security.auth.selectedType).toBe("gemini-api-key");
      expect(report.echo.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toMatch(/\.settings\.json$/);
      const settings = JSON.parse(readFileSync(report.echo.GEMINI_CLI_SYSTEM_SETTINGS_PATH, "utf8"));
      expect(settings.tools.core).toEqual([]);
      expect(settings.tools.exclude).toContain("run_shell_command");
      // A built-in name the session serves itself is not excluded (exclude also hits MCP tools).
      expect(settings.tools.exclude).not.toContain("web_fetch");
      expect(settings.mcp.allowed).toEqual(["oma"]);
      expect(settings.model).toEqual({ name: "gemini-2.5-flash" });
      expect(report.systemMd).toContain("You are Scout, a research bot.");
      expect(report.systemMd).toContain('tools of the "oma" MCP server');
      expect(report.argv).toContain("--experimental-acp");
    } finally {
      for (const k of Object.keys(AMBIENT)) delete process.env[k];
    }
  });

  it("a bridged tool call runs the session's tool and is logged once, in order", async () => {
    const { h } = harness();
    const t = makeCtx('@tool web_fetch {"text":"hi"}');
    await h.run(t.ctx);
    const kinds = t.events.map((e) => e.type).filter((k) => k.startsWith("agent."));
    expect(kinds).toEqual(["agent.message", "agent.tool_use", "agent.tool_result", "agent.message"]);
    const use = t.events.find((e) => e.type === "agent.tool_use")!;
    expect(use).toMatchObject({ name: "web_fetch", input: { text: "hi" }, execution_class: "idempotent" });
    expect(use.idempotency_key).toBe(`${t.sessionId}:${use.id}`);
    expect(t.events.find((e) => e.type === "agent.tool_result")!.tool_use_id).toBe(use.id);
    expect(messages(t.events)).toEqual(["Let me check.", "tool said: echoed hi"]);
  });

  it("refuses a built-in's permission request and says so", async () => {
    const { h } = harness();
    const t = makeCtx("@builtin");
    await h.run(t.ctx);
    expect(messages(t.events)[0]).toBe('builtin outcome: {"outcome":"selected","optionId":"cancel"}');
    expect(t.events.find((e) => e.type === "session.warning" && e.source === "acp_permission")?.message).toContain("rm -rf /");
  });

  it("access policy and invalid input refuse a bridged call without running it", async () => {
    const { h } = harness();
    let ran = 0;
    const tools = { web_fetch: { ...echoTool, execute: async () => (ran++, "x") } };
    const policy = { rules: [{ selector: "web_fetch", effect: "deny" }] };
    const t = makeCtx('@tool web_fetch {"text":"hi"}', { tools, agent: { effective_policy: policy } });
    await h.run(t.ctx);
    expect(messages(t.events).join(" ")).toContain("Denied by access policy");
    await disposeAcpChildren();
    const bad = makeCtx('@tool web_fetch {"nope":1}', { tools });
    await h.run(bad.ctx);
    expect(messages(bad.events).join(" ")).toContain("Invalid arguments for web_fetch");
    expect(ran).toBe(0);
  });

  it("deferred approvals: an ask-gated tool is recorded for approval and runs nothing", async () => {
    const { h } = harness({ env: baseEnv({ OMA_SDK_DEFERRED_APPROVALS: "1" }) });
    const sendEmail = {
      description: "Send an email",
      inputSchema: jsonSchema({ type: "object", properties: { to: { type: "string" } }, required: ["to"] }),
    };
    const t = makeCtx('@tool send_email {"to":"a@b.c"}', { tools: { send_email: sendEmail } });
    await h.run(t.ctx);
    const ask = t.events.find((e) => e.type === "agent.tool_use")!;
    expect(ask).toMatchObject({ name: "send_email", input: { to: "a@b.c" }, evaluated_permission: "ask" });
    expect(t.pending).toEqual([ask.id]);
    expect(t.events.some((e) => e.type === "agent.tool_result")).toBe(false);
    expect(messages(t.events).join(" ")).toContain("Waiting for the user's approval");
  });

  it("cancel: an aborted turn ends quietly, keeps what was said, and the child stays warm", async () => {
    const { h } = harness();
    const ac = new AbortController();
    const sessionId = "sess-cancel";
    const t = makeCtx("@slow", { sessionId, abort: ac.signal });
    setTimeout(() => ac.abort(), 200);
    await h.run(t.ctx);
    expect(messages(t.events)[0]).toMatch(/^tick 0 /);
    expect(t.events.some((e) => e.type === "session.error")).toBe(false);
    const next = makeCtx("@history", { sessionId });
    await h.run(next.ctx);
    expect(messages(next.events)).toEqual(["history: 2"]);
    expect(acpChildCount()).toBe(1);
  });

  it("keeps one warm child per session across turns; no digest on a warm turn", async () => {
    const { h, meta } = harness();
    const sessionId = "sess-warm";
    const prior = [
      { type: "user.message", id: "u0", content: [{ type: "text", text: "earlier question" }] },
      { type: "agent.message", id: "a0", content: [{ type: "text", text: "earlier answer" }] },
    ];
    const first = makeCtx("first", { sessionId, events: prior });
    await h.run(first.ctx);
    // A fresh child (no session/load in this mock) is seeded from the log.
    expect(messages(first.events)[0]).toContain("<conversation_so_far>");
    expect(messages(first.events)[0]).toContain("earlier answer");
    const second = makeCtx("second", { sessionId, events: prior });
    await h.run(second.ctx);
    expect(messages(second.events)[0]).toBe("echo: second");
    expect(acpChildCount()).toBe(1);
    expect(storedAcpSession(meta.get(sessionId), "gemini")).toMatch(/^mock-/);
  });

  it("resume: a restarted engine loads the stored ACP session (session/load) instead of seeding", async () => {
    const meta = new Map<string, Record<string, unknown>>();
    const sessionId = "sess-resume";
    const prior = [{ type: "user.message", id: "u0", content: [{ type: "text", text: "old" }] }];
    await harness({ load: true, meta }).h.run(makeCtx("one", { sessionId }).ctx);
    const stored = storedAcpSession(meta.get(sessionId), "gemini");
    expect(stored).toBeTruthy();
    await disposeAcpChildren(); // engine restart
    const t = makeCtx("@history", { sessionId, events: prior });
    await harness({ load: true, meta }).h.run(t.ctx);
    expect(messages(t.events)).toEqual(["history: 2"]);
    expect(JSON.stringify(t.events)).not.toContain("REPLAY");
    expect(storedAcpSession(meta.get(sessionId), "gemini")).toBe(stored);
  });

  it("resume: a stored session the agent cannot load is replaced, with a warning and a seeded first turn", async () => {
    const meta = new Map<string, Record<string, unknown>>();
    const sessionId = "sess-gone";
    meta.set(sessionId, { [VENDOR_SESSION_KEY]: { harness: "acp", acp_agent: "gemini", session_id: "mock-gone-123" } });
    const prior = [{ type: "agent.message", id: "a0", content: [{ type: "text", text: "remember the plan" }] }];
    const t = makeCtx("go on", { sessionId, events: prior });
    await harness({ load: true, meta }).h.run(t.ctx);
    expect(t.events.find((e) => e.source === "vendor_session")?.message).toContain("could not be resumed");
    expect(messages(t.events)[0]).toContain("remember the plan");
    expect(storedAcpSession(meta.get(sessionId), "gemini")).not.toBe("mock-gone-123");
  });

  it("a child that crashes fails the turn; the next turn starts a new child", async () => {
    const { h } = harness();
    const sessionId = "sess-crash";
    await expect(h.run(makeCtx("@crash", { sessionId }).ctx)).rejects.toThrow(/turn failed/);
    expect(acpChildCount()).toBe(0);
    const t = makeCtx("again", { sessionId });
    await h.run(t.ctx);
    expect(messages(t.events)).toEqual(["echo: again"]);
  });

  it("model guard: a request declaring a tool the session does not serve never leaves the machine", async () => {
    const seen: Array<{ key: unknown; body: any }> = [];
    const upstream = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ key: req.headers["x-goog-api-key"], body: JSON.parse(body) });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 30, cachedContentTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 2 } })}\n\n`,
        );
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const usage: unknown[] = [];
    try {
      const { h } = harness({ upstream: `http://127.0.0.1:${(upstream.address() as any).port}`, usage });
      const sessionId = "sess-guard";
      const ok = makeCtx("@model web_fetch,bash", { sessionId });
      await h.run(ok.ctx);
      expect(messages(ok.events)[0]).toContain("model: data:");
      expect(seen).toHaveLength(1);
      // The real key is added by the guard; the child never had it.
      expect(seen[0].key).toBe(ENGINE_KEY);
      expect(usage).toEqual([
        { model: "gemini-test", usage: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 7, reasoning_tokens: 2 } },
      ]);

      const bad = makeCtx("@model web_fetch,run_shell_command", { sessionId });
      await expect(h.run(bad.ctx)).rejects.toThrow(/ACP isolation.*run_shell_command/);
      expect(seen).toHaveLength(1);
      expect(acpChildCount()).toBe(0);

      // A built-in that shares a served tool's name is caught by its description.
      const twin = makeCtx("@model !web_fetch", { sessionId });
      await expect(h.run(twin.ctx)).rejects.toThrow(/ACP isolation.*web_fetch/);
      expect(seen).toHaveLength(1);
    } finally {
      upstream.close();
    }
  });

  it("credential: a card's key and model win over the env fallback; the child still gets only a stand-in", async () => {
    const seen: Array<{ key: unknown }> = [];
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seen.push({ key: req.headers["x-goog-api-key"] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })}\n\n`);
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const asked: unknown[] = [];
    try {
      const { h } = harness({
        upstream: `http://127.0.0.1:${(upstream.address() as any).port}`,
        resolveCredential: async (tenantId, agent, acpAgent) => {
          asked.push([tenantId, agent.id, agent.model, acpAgent]);
          return { apiKey: "card-gemini-key", model: "gemini-2.5-pro" };
        },
      });
      const sessionId = "sess-card";
      const env = makeCtx("@env", { sessionId, agent: { model: "gemini-fast-card" } });
      await h.run(env.ctx);
      const report = JSON.parse(messages(env.events)[0]);
      expect(report.keyPrefix).toBe("oma-acp-");
      expect(JSON.stringify(report)).not.toContain("card-gemini-key");
      const settings = JSON.parse(readFileSync(report.echo.GEMINI_CLI_SYSTEM_SETTINGS_PATH, "utf8"));
      expect(settings.model).toEqual({ name: "gemini-2.5-pro" });
      await h.run(makeCtx("@model web_fetch", { sessionId, agent: { model: "gemini-fast-card" } }).ctx);
      expect(seen).toEqual([{ key: "card-gemini-key" }]);
      expect(asked[0]).toEqual(["tnt-1", "agent-1", "gemini-fast-card", "gemini"]);
    } finally {
      upstream.close();
    }
    const broken = harness({ resolveCredential: async () => Promise.reject(new Error("vault locked")) });
    await expect(broken.h.run(makeCtx("hi").ctx)).rejects.toThrow(/could not be read: vault locked/);
  });

  it("on a sandbox that is not isolated, the shell and file tools are not served", async () => {
    const { h } = harness();
    const t = makeCtx('@tool bash {"command":"id"}', { sandbox: { exec: async () => "" } });
    await h.run(t.ctx);
    expect(messages(t.events).join(" ")).toMatch(/tool (said|failed).*(Unknown tool|not found)/i);
    expect(t.events.some((e) => e.type === "agent.tool_use")).toBe(false);
  });
});

describe("pieces", () => {
  it("acpChildEnv is an allowlist", () => {
    const env = acpChildEnv({ PATH: "/bin", ...AMBIENT, HOME: "/Users/me" }, { HOME: "/agent" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/agent" });
  });

  it("servedTools: ask-gated only with approvals, custom tools never, host-reaching only when isolated", async () => {
    const tools = {
      bash: bashTool,
      web_fetch: echoTool,
      send: { description: "s", inputSchema: jsonSchema({ type: "object" }) },
      my_custom: { description: "c", inputSchema: jsonSchema({ type: "object" }) },
    };
    const agentTools = [{ type: "custom", name: "my_custom" }];
    const names = async (o: { isolatedSandbox: boolean; approvals: boolean }, set: object = tools) =>
      (await servedTools(set as never, { agentTools, ...o })).map((t) => `${t.name}:${t.kind}`).sort();
    expect(await names({ isolatedSandbox: true, approvals: false })).toEqual(["bash:run", "web_fetch:run"]);
    // P1: not isolated, web_fetch only in its sandbox-free form (none here: left out).
    expect(await names({ isolatedSandbox: false, approvals: true })).toEqual(["send:ask"]);
    const free = { ...echoTool, execute: async () => "sandbox-free" };
    const withFree = { ...tools, web_fetch: { ...echoTool } };
    Object.defineProperty(withFree.web_fetch, SANDBOX_FREE_VARIANT, { value: free, enumerable: false });
    expect(await names({ isolatedSandbox: false, approvals: true }, withFree)).toEqual(["send:ask", "web_fetch:run"]);
    const served = (await servedTools(withFree as never, { agentTools, isolatedSandbox: false, approvals: false }))
      .find((t) => t.name === "web_fetch")!;
    expect(await served.tool.execute({ text: "x" }, { toolCallId: "c1" })).toBe("sandbox-free");
  });

  it("geminiToolName matches Gemini CLI's MCP tool naming", () => {
    expect(geminiToolName("mcp__linear__create_issue")).toBe("mcp__linear__create_issue");
    expect(geminiToolName("a b/c")).toBe("a_b_c");
    const long = "x".repeat(40) + "y".repeat(40);
    expect(geminiToolName(long)).toBe("x".repeat(28) + "___" + "y".repeat(32));
  });

  it("declaredTools reads function names and flags any other tool type", () => {
    expect(declaredTools({ tools: [{ functionDeclarations: [{ name: "a", description: "A" }, { name: "b" }] }, { googleSearch: {} }] })).toEqual({
      functions: ["a", "b"],
      declarations: [{ name: "a", description: "A" }, { name: "b", description: undefined }],
      other: ["googleSearch"],
    });
    expect(declaredTools({})).toEqual({ functions: [], declarations: [], other: [] });
  });

  it("the guard needs the child's key and serves only the model endpoints", async () => {
    const violations: string[][] = [];
    const guard = await startGeminiGuard({
      apiKey: "real",
      allowed: (n, d) => n === "ok" && d === "Ours",
      onViolation: (n) => void violations.push(n),
      fetchImpl: (async () => new Response("{}", { status: 200 })) as never,
    });
    try {
      const post = (p: string, key: string, body: unknown) =>
        fetch(`${guard.url}${p}`, { method: "POST", headers: { "x-goog-api-key": key }, body: JSON.stringify(body) });
      expect((await post("/v1beta/models/m:generateContent", "wrong", {})).status).toBe(401);
      expect((await post("/v1beta/files", guard.childKey, {})).status).toBe(403);
      expect((await post("/v1beta/models/m:generateContent", guard.childKey, { tools: [{ functionDeclarations: [{ name: "ok", description: "Ours" }] }] })).status).toBe(200);
      // Same name, another description: a built-in that shares the name.
      expect((await post("/v1beta/models/m:generateContent", guard.childKey, { tools: [{ functionDeclarations: [{ name: "ok", description: "Theirs" }] }] })).status).toBe(400);
      expect((await post("/v1beta/models/m:generateContent", guard.childKey, { tools: [{ functionDeclarations: [{ name: "read_file" }] }] })).status).toBe(400);
      expect(violations).toEqual([["ok"], ["read_file"]]);
    } finally {
      await guard.close();
    }
  });

  it("geminiSettings switches every built-in off", () => {
    const s = geminiSettings() as any;
    expect(s.tools.core).toEqual([]);
    expect(s.security.auth.selectedType).toBe("gemini-api-key");
    expect(s.privacy.usageStatisticsEnabled).toBe(false);
  });
});

function fs_realpath(p: string): string {
  // macOS: /var → /private/var in the child's process.cwd().
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
