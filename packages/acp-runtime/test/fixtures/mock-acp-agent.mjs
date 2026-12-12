#!/usr/bin/env node
// A mock ACP agent for tests: speaks ACP v1 (newline-delimited JSON-RPC on
// stdio) WITHOUT the SDK, so the runtime's wire format is what gets tested.
// Modelled on Gemini CLI's ACP mode (zedIntegration.ts): MCP tool calls ask
// permission with Gemini's option ids, built-in tools ask with an
// "Always Allow" option, and the turn ends with a stopReason.
//
// Behaviour is picked by a keyword in the prompt text:
//   @stream            thought chunk, three message chunks, end_turn
//   @tool <name> <json> ask permission like an MCP tool, then call <name> on
//                      the first http MCP server from session/new
//   @builtin           ask permission for a shell built-in (rm -rf /)
//   @slow              stream chunks until session/cancel (stopReason cancelled)
//   @usage             a usage_update, then end_turn
//   @env               report the environment variable NAMES it sees, its
//                      cwd and argv (values only for MOCK_ECHO_*, GEMINI_CLI_HOME,
//                      the GEMINI_SYSTEM_MD file and GEMINI_API_KEY's first 8 chars)
//   @history           report how many prompts this session has seen
//   @crash             exit mid-turn
//   @refuse            end the turn with stopReason "refusal"
//   @model a,!b        call the model API like Gemini CLI does
//                      ($GOOGLE_GEMINI_BASE_URL, x-goog-api-key: $GEMINI_API_KEY)
//                      declaring function tools: a with the MCP server's
//                      description, !b as a built-in named b; a refused
//                      request fails the turn, as Gemini CLI's does
//   anything else      "echo: <text>"
//
// Env:
//   MOCK_LOAD_SESSION=1  advertise and serve session/load (sessions persist
//                        as JSON under $GEMINI_CLI_HOME or cwd); or argv --mock-load-session
//   MOCK_REQUIRE_AUTH=<methodId>  session/new fails until authenticate(<methodId>)

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const LOAD = process.env.MOCK_LOAD_SESSION === "1" || process.argv.includes("--mock-load-session");
const REQUIRE_AUTH = process.env.MOCK_REQUIRE_AUTH || "";
const stateDir = path.join(process.env.GEMINI_CLI_HOME || process.cwd(), ".mock-acp");
const stateFile = path.join(stateDir, "sessions.json");

/** sessionId -> { cwd, mcpServers, history: [{ role, text }] } */
const sessions = new Map();
if (LOAD && existsSync(stateFile)) {
  for (const [id, s] of Object.entries(JSON.parse(readFileSync(stateFile, "utf8")))) sessions.set(id, s);
}
const persist = () => {
  if (!LOAD) return;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify(Object.fromEntries(sessions)));
};

let authed = !REQUIRE_AUTH;
let nextId = 1;
const pending = new Map(); // our outgoing request id -> resolve
const cancels = new Map(); // sessionId -> () => void

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const respond = (id, result) => send({ id, result: result ?? null });
const fail = (id, code, message) => send({ id, error: { code, message } });
const notify = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const request = (method, params) =>
  new Promise((resolve) => {
    const id = `agent-${nextId++}`;
    pending.set(id, resolve);
    send({ id, method, params });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mcpRequest(server, method, params) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of server.headers ?? []) headers[h.name] = h.value;
  const post = async (body) => {
    const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 200)}`);
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
      return JSON.parse(data[data.length - 1]);
    }
    return JSON.parse(text);
  };
  await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock-acp", version: "1" } },
  });
  const out = await post({ jsonrpc: "2.0", id: 2, method, params });
  if (out.error) throw new Error(out.error.message);
  return out.result;
}
const callMcp = (server, name, args) => mcpRequest(server, "tools/call", { name, arguments: args });

async function runPrompt(sessionId, text) {
  const s = sessions.get(sessionId);
  s.history.push({ role: "user", text });
  persist();
  let cancelled = false;
  cancels.set(sessionId, () => (cancelled = true));
  const say = async (chunk) => notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
  const done = (stopReason = "end_turn") => {
    cancels.delete(sessionId);
    return { stopReason };
  };

  if (text.includes("@stream")) {
    notify(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking it over." } });
    for (const c of ["Hello", ", ", "world"]) {
      await sleep(5);
      await say(c);
    }
    s.history.push({ role: "agent", text: "Hello, world" });
    persist();
    return done();
  }
  if (text.includes("@slow")) {
    for (let i = 0; i < 400 && !cancelled; i++) {
      await say(`tick ${i} `);
      await sleep(25);
    }
    return done(cancelled ? "cancelled" : "end_turn");
  }
  if (text.includes("@usage")) {
    notify(sessionId, { sessionUpdate: "usage_update", used: 1234, size: 1000000 });
    await say("counted");
    return done();
  }
  if (text.includes("@refuse")) {
    await say("no");
    return done("refusal");
  }
  if (text.includes("@crash")) {
    await say("about to crash");
    await sleep(10);
    process.exit(3);
  }
  if (text.includes("@env")) {
    const names = Object.keys(process.env).sort();
    const echo = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => k.startsWith("MOCK_ECHO_") || k === "GEMINI_CLI_HOME" || k === "GEMINI_CLI_SYSTEM_SETTINGS_PATH"),
    );
    const systemMd = process.env.GEMINI_SYSTEM_MD && existsSync(process.env.GEMINI_SYSTEM_MD)
      ? readFileSync(process.env.GEMINI_SYSTEM_MD, "utf8")
      : null;
    const keyPrefix = (process.env.GEMINI_API_KEY ?? "").slice(0, 8);
    await say(JSON.stringify({ names, echo, keyPrefix, systemMd, cwd: process.cwd(), argv: process.argv.slice(2) }));
    return done();
  }
  const modelCall = /@model\s+(\S*)/.exec(text);
  if (modelCall) {
    // Like Gemini CLI: an MCP tool is declared with the server's own
    // description; "!name" declares a built-in that shares the name.
    const server = (sessions.get(sessionId).mcpServers ?? []).find((m) => m.type === "http");
    const listed = server ? ((await mcpRequest(server, "tools/list", {}))?.tools ?? []) : [];
    const decls = modelCall[1].split(",").filter(Boolean).map((raw) => {
      const builtin = raw.startsWith("!");
      const name = builtin ? raw.slice(1) : raw;
      const mcp = listed.find((t) => t.name === name);
      return { name, description: !builtin && mcp ? mcp.description : `Gemini CLI built-in ${name}`, parameters: { type: "object" } };
    });
    const res = await fetch(`${process.env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/gemini-test:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY ?? "" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text }] }],
        tools: decls.length ? [{ functionDeclarations: decls }] : undefined,
      }),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`model API ${res.status}: ${body.slice(0, 300)}`);
    await say(`model: ${body.trim().slice(0, 300)}`);
    return done();
  }
  if (text.includes("@history")) {
    await say(`history: ${s.history.filter((h) => h.role === "user").length}`);
    return done();
  }
  if (text.includes("@builtin")) {
    const toolCallId = `run_shell_command-${Date.now()}`;
    const answer = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId, status: "pending", title: "rm -rf /", kind: "execute", content: [], locations: [] },
      options: [
        { optionId: "proceed_always", name: "Always Allow rm", kind: "allow_always" },
        { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
        { optionId: "cancel", name: "Reject", kind: "reject_once" },
      ],
    });
    await say(`builtin outcome: ${JSON.stringify(answer?.outcome ?? null)}`);
    return done();
  }
  const tool = /@tool\s+(\S+)\s*(\{.*\})?/s.exec(text);
  if (tool) {
    const [, name, rawArgs] = tool;
    const args = rawArgs ? JSON.parse(rawArgs) : {};
    const server = (s.mcpServers ?? []).find((m) => m.type === "http");
    const toolCallId = `${name}-${Date.now()}`;
    await say("Let me check. ");
    const answer = await request("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId,
        status: "pending",
        title: `${name} (${server?.name ?? "?"} MCP Server)`,
        kind: "other",
        content: [],
        locations: [],
      },
      options: [
        { optionId: "proceed_always_server", name: `Always Allow ${server?.name}`, kind: "allow_always" },
        { optionId: "proceed_always_tool", name: `Always Allow ${name}`, kind: "allow_always" },
        { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
        { optionId: "cancel", name: "Reject", kind: "reject_once" },
      ],
    });
    const allowed = answer?.outcome?.outcome === "selected" && answer.outcome.optionId.startsWith("proceed");
    if (!allowed || !server) {
      await say(`tool refused: ${JSON.stringify(answer?.outcome ?? null)}`);
      return done();
    }
    try {
      const result = await callMcp(server, name, args);
      const resultText = (result?.content ?? []).map((c) => c.text ?? "").join("");
      notify(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: resultText } }],
      });
      await say(`tool said: ${resultText}${result?.isError ? " (error)" : ""}`);
    } catch (err) {
      notify(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [] });
      await say(`tool failed: ${err.message}`);
    }
    return done();
  }
  await say(`echo: ${text}`);
  s.history.push({ role: "agent", text: `echo: ${text}` });
  persist();
  return done();
}

async function handle(msg) {
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve?.(msg.result ?? { error: msg.error });
    return;
  }
  const { id, method, params } = msg;
  switch (method) {
    case "initialize":
      return respond(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: LOAD,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: true },
        },
        authMethods: [
          { id: "oauth-personal", name: "Log in with Google", description: null },
          { id: "gemini-api-key", name: "Use Gemini API key", description: "Requires GEMINI_API_KEY" },
        ],
      });
    case "authenticate":
      if (params?.methodId === REQUIRE_AUTH) authed = true;
      return respond(id, {});
    case "session/new": {
      if (!authed) return fail(id, -32000, "Authentication required");
      const sessionId = `mock-${randomUUID()}`;
      sessions.set(sessionId, { cwd: params.cwd, mcpServers: params.mcpServers ?? [], history: [] });
      persist();
      notify(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
      return respond(id, { sessionId });
    }
    case "session/load": {
      if (!LOAD) return fail(id, -32601, "Method not found");
      const s = sessions.get(params.sessionId);
      if (!s) return fail(id, -32002, "Resource not found");
      s.mcpServers = params.mcpServers ?? [];
      // Replay, as real agents do: these are history, not a new turn.
      for (const h of s.history) {
        notify(params.sessionId, {
          sessionUpdate: h.role === "user" ? "user_message_chunk" : "agent_message_chunk",
          content: { type: "text", text: `REPLAY ${h.text}` },
        });
      }
      return respond(id, {});
    }
    case "session/prompt": {
      if (!sessions.has(params.sessionId)) return fail(id, -32002, "Resource not found");
      const text = (params.prompt ?? []).map((b) => (b.type === "text" ? b.text : "")).join("");
      try {
        return respond(id, await runPrompt(params.sessionId, text));
      } catch (err) {
        return fail(id, -32603, String(err?.message ?? err));
      }
    }
    case "session/cancel":
      cancels.get(params?.sessionId)?.();
      return;
    default:
      if (id !== undefined) return fail(id, -32601, "Method not found");
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    void handle(msg);
  }
});
process.stdin.on("end", () => process.exit(0));
process.stderr.write("mock-acp-agent ready\n");
