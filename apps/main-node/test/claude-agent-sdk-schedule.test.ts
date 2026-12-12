// ClaudeAgentSdkHarness self-wakeups: schedule / cancel_schedule /
// list_schedules on the in-process oma_platform server, tool-for-tool with
// the codex-sdk harness. Called the way Claude Code calls them (MCP over an
// in-memory transport) through the `query` test seam.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ClaudeAgentSdkHarness,
  forgetLearnedForeignTools,
  type ClaudeAgentSdkHarnessDeps,
} from "../src/lib/claude-agent-sdk-harness.js";

type Options = Record<string, any>;
type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

const success = { type: "result", subtype: "success" };
const init = (tools: string[]) => ({ type: "system", subtype: "init", session_id: "sdk-1", tools });

function makeCtx(overrides: { agent?: object; sandbox?: object | null } = {}) {
  return {
    agent: { id: "agent-1", model: "claude-opus-5-5", ...(overrides.agent ?? {}) },
    session_id: "sess-sched",
    tenant_id: "tnt-1",
    tools: {},
    systemPrompt: "You watch deploys.",
    userMessage: { content: [{ type: "text", text: "check the deploy in 10 minutes" }] },
    runtime: {
      broadcast: () => {},
      broadcastStreamStart: async () => {},
      broadcastChunk: async () => {},
      broadcastStreamEnd: async () => {},
      abortSignal: undefined,
      sandbox: overrides.sandbox === undefined ? null : overrides.sandbox,
    },
  } as never;
}

/** Run one turn; `during` gets a connected client for oma_platform while the
 *  turn is live (after init), as Claude Code would have. */
async function runTurn(
  deps: Partial<ClaudeAgentSdkHarnessDeps>,
  during: (client: Client) => Promise<void>,
  opts: { ctx?: unknown; initTools?: string[] } = {},
): Promise<Options> {
  let seen: Options | undefined;
  const query = ((input: { options: Options }) => {
    seen = input.options;
    return (async function* () {
      yield init(opts.initTools ?? []);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await input.options.mcpServers.oma_platform.instance.connect(serverSide);
      const client = new Client({ name: "fake-claude-code", version: "1" });
      await client.connect(clientSide);
      try {
        await during(client);
      } finally {
        await client.close();
      }
      yield success;
    })();
  }) as never;
  const harness = new ClaudeAgentSdkHarness({ query, requestServiceAccess: vi.fn(), ...deps });
  await harness.run((opts.ctx ?? makeCtx()) as never);
  return seen!;
}

function wakeupDeps() {
  return {
    scheduleWakeup: vi.fn(async (_t: string, _s: string, _a: string, a: { delay_seconds?: number; cron?: string }) =>
      a.cron
        ? { id: "wk-cron", cron: a.cron, kind: "cron" as const }
        : { id: "wk-1", fire_at: "2026-12-10T12:10:00.000Z", kind: "one_shot" as const }),
    cancelWakeup: vi.fn(async () => ({ cancelled: true })),
    listWakeups: vi.fn(async () => [
      { id: "wk-1", fire_at: "2026-12-10T12:10:00.000Z", prompt: "check the deploy", kind: "one_shot" as const },
    ]),
  };
}

beforeEach(() => {
  process.env.SANDBOX_WORKDIR = mkdtempSync(path.join(tmpdir(), "claude-schedule-test-"));
  forgetLearnedForeignTools();
});
afterEach(() => vi.unstubAllEnvs());

describe("ClaudeAgentSdkHarness — oma_platform self-wakeups", () => {
  it("serves schedule, cancel_schedule and list_schedules, scoped to this tenant, session and agent", async () => {
    const deps = wakeupDeps();
    let names: string[] = [];
    const results: ToolResult[] = [];
    await runTurn(deps, async (client) => {
      names = (await client.listTools()).tools.map((t) => t.name);
      results.push((await client.callTool({
        name: "schedule",
        arguments: { delay_seconds: 600, prompt: "check the deploy" },
      })) as ToolResult);
      results.push((await client.callTool({ name: "list_schedules", arguments: {} })) as ToolResult);
      results.push((await client.callTool({ name: "cancel_schedule", arguments: { id: "wk-1" } })) as ToolResult);
    });

    expect(names).toEqual(expect.arrayContaining(["request_access", "schedule", "cancel_schedule", "list_schedules"]));
    expect(deps.scheduleWakeup).toHaveBeenCalledWith("tnt-1", "sess-sched", "agent-1", {
      delay_seconds: 600,
      at: undefined,
      cron: undefined,
      prompt: "check the deploy",
    });
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(JSON.parse(results[0]!.content[0]!.text)).toEqual({
      id: "wk-1",
      fire_at: "2026-12-10T12:10:00.000Z",
      kind: "one_shot",
    });
    expect(JSON.parse(results[1]!.content[0]!.text)).toEqual({
      schedules: [{ id: "wk-1", fire_at: "2026-12-10T12:10:00.000Z", prompt: "check the deploy", kind: "one_shot" }],
    });
    expect(deps.listWakeups).toHaveBeenCalledWith("sess-sched");
    expect(deps.cancelWakeup).toHaveBeenCalledWith("sess-sched", "wk-1");
    expect(JSON.parse(results[2]!.content[0]!.text)).toEqual({ cancelled: true });
  });

  it("returns a rejected schedule to the model as a tool error instead of failing the turn", async () => {
    const deps = wakeupDeps();
    deps.scheduleWakeup.mockRejectedValueOnce(new Error("must provide exactly one of delay_seconds | at | cron"));
    let rejected: ToolResult | undefined;
    let blank: ToolResult | undefined;
    let schemaRejected: ToolResult | undefined;
    await runTurn(deps, async (client) => {
      rejected = (await client.callTool({
        name: "schedule",
        arguments: { delay_seconds: 60, cron: "*/5 * * * *", prompt: "poll" },
      })) as ToolResult;
      blank = (await client.callTool({ name: "schedule", arguments: { delay_seconds: 60, prompt: "   " } })) as ToolResult;
      // Below the 5-second floor: refused by the input schema, never reaches the store.
      schemaRejected = (await client.callTool({
        name: "schedule",
        arguments: { delay_seconds: 1, prompt: "too soon" },
      })) as ToolResult;
    });
    expect(rejected?.isError).toBe(true);
    expect(rejected?.content[0]?.text).toBe("must provide exactly one of delay_seconds | at | cron");
    expect(blank?.isError).toBe(true);
    expect(blank?.content[0]?.text).toBe("prompt is required");
    expect(schemaRejected?.isError).toBe(true);
    expect(deps.scheduleWakeup).toHaveBeenCalledTimes(1);
  });

  it("serves none of them when the host wires no wakeup store", async () => {
    let names: string[] = [];
    await runTurn({}, async (client) => {
      names = (await client.listTools()).tools.map((t) => t.name);
    });
    expect(names).toContain("request_access");
    expect(names).not.toContain("schedule");
    expect(names).not.toContain("cancel_schedule");
    expect(names).not.toContain("list_schedules");
  });

  it("an isolated turn holds the wakeup tools to the access policy like every other in-process tool", async () => {
    vi.stubEnv("OMA_CLAUDE_ALLOWED_AGENTS", "tnt-1/agent-1");
    const deps = wakeupDeps();
    let denied: ToolResult | undefined;
    let allowed: ToolResult | undefined;
    const ctx = makeCtx({
      agent: { effective_policy: { rules: [{ selector: "schedule", effect: "deny" }, { selector: "*", effect: "allow" }] } },
    });
    // Isolated (engine restricted, no remote sandbox) applies to setup
    // sessions only; mark this one as setup so oma_platform is mounted.
    const options = await runTurn(
      { ...deps, readSessionMetadata: async () => ({ oma_setup: true }), updateAgent: vi.fn() as never },
      async (client) => {
        denied = (await client.callTool({ name: "schedule", arguments: { delay_seconds: 60, prompt: "x" } })) as ToolResult;
        allowed = (await client.callTool({ name: "list_schedules", arguments: {} })) as ToolResult;
      },
      {
        ctx,
        initTools: [
          "mcp__oma_setup__update_harness",
          "mcp__oma_platform__request_access",
          "mcp__oma_platform__schedule",
          "mcp__oma_platform__cancel_schedule",
          "mcp__oma_platform__list_schedules",
        ],
      },
    );
    expect(Object.keys(options.mcpServers).sort()).toEqual(["oma_platform", "oma_setup"]);
    expect(denied?.isError).toBe(true);
    expect(deps.scheduleWakeup).not.toHaveBeenCalled();
    expect(allowed?.isError).toBeFalsy();
    expect(deps.listWakeups).toHaveBeenCalledWith("sess-sched");
  });
});
