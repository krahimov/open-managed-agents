import { describe, it, expect } from "vitest";
import { z } from "zod";
import { tool, jsonSchema } from "ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  codexBridgeCallId,
  codexComputerTools,
  codexHomes,
  computerCodexEnv,
  HOST_REACHING_TOOLS,
  prepareIsolatedCodexHome,
} from "../src/lib/codex-computer-tools.js";
import { startMcpHttpBridge } from "../src/lib/mcp-http-bridge.js";
import { unisolatedBridgeTools } from "../src/lib/bridged-tools.js";

describe("Codex computer bridge", () => {
  it("calls remote tools with validated inputs and preserves screenshot image blocks", async () => {
    const seen: number[] = [];
    const tools = await codexComputerTools({ runtime: {}, tools: {
      computer_click: tool({ inputSchema: z.object({ x: z.number() }), execute: async ({x}) => { seen.push(x); return "clicked"; } }),
      computer_screenshot: tool({ inputSchema: z.object({}), execute: async () => "image", toModelOutput: () => ({ type: "content", value: [{ type: "image-data", data: "aGVsbG8=", mediaType: "image/png" }] }) }),
      custom_schema: tool({ inputSchema: jsonSchema({ type: "object", properties: { value: {type: "string"} } }), execute: async a => a }),
    } } as never);
    const bridge = await startMcpHttpBridge("test", tools);
    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url), { requestInit: { headers: bridge.headers } }));
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(3);
      expect((await client.callTool({ name: "computer_click", arguments: { x: 12 } })).content).toEqual([{type:"text",text:"clicked"}]);
      expect(seen).toEqual([12]);
      expect((await client.callTool({ name: "computer_click", arguments: { x: "wrong" } })).isError).toBe(true);
      expect(seen).toEqual([12]);
      expect((await client.callTool({ name: "computer_screenshot", arguments: {} })).content).toEqual([{type:"image",data:"aGVsbG8=",mimeType:"image/png"}]);
      const unauth = await fetch(bridge.url, {method:"POST",body:"{}"});
      expect(unauth.status).toBe(401);
    } finally { await client.close(); await bridge.close(); }
  });
  it("never gives the Codex child service credentials", () => {
    const env = computerCodexEnv({ PATH:"/bin", HOME:"/home/node", DAYTONA_API_KEY:"secret", OMA_CODEX_AUTH_JSON:"secret", DATABASE_PATH:"secret", OPENAI_API_KEY:"secret" }, "/data/auth");
    expect(env).toEqual({PATH:"/bin",HOME:"/home/node",CODEX_HOME:"/data/auth"});
  });
  it("rejects tools that need an approval callback", async () => {
    await expect(codexComputerTools({ runtime:{}, tools:{ dangerous: {inputSchema:z.object({}),needsApproval:true, execute:async()=>"no"} } } as never)).rejects.toThrow(/approval/);
  });
  it("rejects tools that need an approval callback unless the caller serves asks", async () => {
    const asked: unknown[] = [];
    const tools = await codexComputerTools({ runtime: {}, agent: {}, tools: {
      dangerous: { inputSchema: z.object({ id: z.string() }), needsApproval: true, execute: async () => "ran" },
      maybe: { inputSchema: z.object({ id: z.string() }), needsApproval: (i: { id: string }) => i.id === "ask", execute: async () => "ran" },
      gated: { description: "no execute", inputSchema: z.object({ id: z.string() }) },
    } } as never, { onAsk: (name, input) => { asked.push([name, input]); return { text: "wait" }; } });
    expect(tools.map((t) => t.name).sort()).toEqual(["dangerous", "gated", "maybe"]);
    const by = (n: string) => tools.find((t) => t.name === n)!;
    expect(await by("dangerous").handler({ id: "1" }, {})).toEqual({ text: "wait" });
    expect(await by("maybe").handler({ id: "run" }, {})).toEqual({ text: "ran" });
    expect(await by("maybe").handler({ id: "ask" }, {})).toEqual({ text: "wait" });
    expect(await by("gated").handler({ id: "g" }, {})).toEqual({ text: "wait" });
    expect((await by("gated").handler({ id: 7 } as never, {})).isError).toBe(true);
    expect(asked).toEqual([["dangerous", { id: "1" }], ["maybe", { id: "ask" }], ["gated", { id: "g" }]]);
  });
});

describe("bridge-owned call logging (G20)", () => {
  it("logs a write-ahead tool_use and its result under one id, which is the toolCallId", async () => {
    const events: Array<Record<string, unknown>> = [];
    const ids: string[] = [];
    const tools = await codexComputerTools({ runtime: {}, agent: {}, tools: {
      bash: tool({ inputSchema: z.object({ command: z.string() }), execute: async (_a, o) => { ids.push(o.toolCallId); return "ok"; } }),
      mcp__linear__list: tool({ inputSchema: z.object({}), execute: async () => { throw new Error("upstream down"); } }),
    } } as never, {
      log: { id: (meta) => codexBridgeCallId(meta) ?? "minted_00001", write: (e) => { events.push(e as never); }, sessionId: "sess_1" },
      refuse: (name) => (name === "blocked" ? "no" : null),
    });
    const bash = tools.find((t) => t.name === "bash")!;
    expect(await bash.handler({ command: "ls" }, { "codex/call_id": "call_abc123" })).toEqual({ text: "ok" });
    expect(ids).toEqual(["call_abc123"]);
    expect(events[0]).toMatchObject({ type: "agent.tool_use", id: "call_abc123", name: "bash", input: { command: "ls" }, idempotency_key: "sess_1:call_abc123" });
    expect(events[1]).toMatchObject({ type: "agent.tool_result", tool_use_id: "call_abc123", content: "ok" });
    const mcp = tools.find((t) => t.name === "mcp__linear__list")!;
    expect(await mcp.handler({}, {})).toEqual({ text: "upstream down", isError: true });
    expect(events[2]).toMatchObject({ type: "agent.mcp_tool_use", id: "minted_00001", mcp_server_name: "linear" });
    expect(events[3]).toMatchObject({ type: "agent.mcp_tool_result", mcp_tool_use_id: "minted_00001" });
  });

  it("a refused call is logged once and closed, and never runs", async () => {
    const events: Array<Record<string, unknown>> = [];
    let ran = 0;
    const tools = await codexComputerTools({ runtime: {}, agent: {}, tools: {
      bash: tool({ inputSchema: z.object({ command: z.string() }), execute: async () => (ran++, "ok") }),
    } } as never, { log: { id: () => "id_000001", write: (e) => { events.push(e as never); } }, refuse: () => "Denied by access policy." });
    expect(await tools[0].handler({ command: "ls" }, {})).toEqual({ text: "Denied by access policy.", isError: true });
    expect(ran).toBe(0);
    expect(events.map((e) => e.type)).toEqual(["agent.tool_use", "agent.tool_result"]);
    expect(events[1]).toMatchObject({ is_error: true, content: "Denied by access policy." });
  });

  it("D3: shell and file tools are left out through the shared helper", async () => {
    const all = Object.fromEntries(["bash", "read", "write", "edit", "glob", "grep", "web_search"].map((n) => [n, tool({ inputSchema: z.object({}), execute: async () => n })]));
    const tools = await codexComputerTools({ runtime: {}, agent: {}, tools: unisolatedBridgeTools(all) } as never);
    expect(tools.map((t) => t.name)).toEqual(["web_search"]);
    expect([...HOST_REACHING_TOOLS].every((n) => n in all)).toBe(true);
  });

  it("codexBridgeCallId reads the candidate _meta keys and rejects odd values (UNVERIFIED key)", () => {
    expect(codexBridgeCallId({ "x-codex-turn-metadata": { call_id: "call_XYZ123" } })).toBe("call_XYZ123");
    expect(codexBridgeCallId({ call_id: "call_top001" })).toBe("call_top001");
    expect(codexBridgeCallId({ call_id: "a b c d e f" })).toBeUndefined();
    expect(codexBridgeCallId({ call_id: 42 })).toBeUndefined();
    expect(codexBridgeCallId({ call_id: "x".repeat(201) })).toBeUndefined();
    expect(codexBridgeCallId({})).toBeUndefined();
  });
});

describe("G8: the auth home of an isolated Codex run", () => {
  it("single operator → the operator's own login; an allowlist or a seed → a private cache", () => {
    const env = { SANDBOX_WORKDIR: "/srv/sb", CODEX_HOME: "/home/op/.codex" };
    expect(codexHomes(env)).toEqual({ hostHome: "/home/op/.codex", authHome: "/home/op/.codex", hostAuth: true, isolatedHome: "/srv/sb/codex-isolated-home" });
    expect(codexHomes({ ...env, OMA_CODEX_ALLOWED_AGENTS: "t/a" })).toMatchObject({ authHome: "/srv/sb/codex-auth", hostAuth: false });
    expect(codexHomes({ ...env, OMA_CODEX_AUTH_JSON: "{}" })).toMatchObject({ authHome: "/srv/sb/codex-auth", hostAuth: false });
    expect(codexHomes({ ...env, OMA_CODEX_ALLOWED_AGENTS: "t/a", OMA_CODEX_HOME: "/home/op/.codex" })).toMatchObject({ authHome: "/home/op/.codex", hostAuth: true });
  });

  it("with the operator's home: no chmod, no sessions link into it; a newer rotated token is written back, an older one is not", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "codex-g8-"));
    const host = path.join(root, "host");
    const home = path.join(root, "iso");
    mkdirSync(host, { mode: 0o755 });
    chmodSync(host, 0o755);
    writeFileSync(path.join(host, "auth.json"), "host-token");
    await prepareIsolatedCodexHome(home, host, { hostAuth: true });
    expect(statSync(host).mode & 0o777).toBe(0o755);
    expect(lstatSync(path.join(home, "sessions")).isDirectory()).toBe(true);
    expect(lstatSync(path.join(home, "sessions")).isSymbolicLink()).toBe(false);
    // Codex replaced the link with an OLDER token than the operator's own.
    const { unlinkSync } = await import("node:fs");
    unlinkSync(path.join(home, "auth.json"));
    writeFileSync(path.join(home, "auth.json"), "stale");
    utimesSync(path.join(home, "auth.json"), new Date(1_000_000), new Date(1_000_000));
    await prepareIsolatedCodexHome(home, host, { hostAuth: true });
    expect(readFileSync(path.join(host, "auth.json"), "utf8")).toBe("host-token");
    expect(lstatSync(path.join(home, "auth.json")).isSymbolicLink()).toBe(true);
    // ...and a NEWER one (a refresh rotated the token): kept.
    unlinkSync(path.join(home, "auth.json"));
    writeFileSync(path.join(home, "auth.json"), "rotated");
    await prepareIsolatedCodexHome(home, host, { hostAuth: true });
    expect(readFileSync(path.join(host, "auth.json"), "utf8")).toBe("rotated");
  });
});
