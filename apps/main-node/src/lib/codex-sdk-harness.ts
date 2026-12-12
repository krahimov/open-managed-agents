/**
 * CodexSdkHarness — HarnessInterface implementation that delegates the agent
 * loop to the OpenAI Codex SDK (headless Codex CLI) running on this host.
 * Node-only: the SDK spawns the codex binary, so this harness lives in
 * main-node rather than the CF-deployable apps/agent package.
 *
 * Why: the Codex SDK is the sanctioned surface for ChatGPT/Codex subscription
 * billing — after `codex login` (browser OAuth, tokens in ~/.codex/auth.json)
 * requests hit the chatgpt.com Responses endpoint and bill to the user's
 * Plus/Pro plan instead of a model-card API key, so no OpenAI API credits are
 * consumed. The OpenAI-side sibling of ClaudeAgentSdkHarness.
 *
 * Like that harness, the child owns its own context, tools, and loop — OMA
 * does not drive generateText here. Each turn:
 *   1. Extract the text of the latest user.message.
 *   2. resumeThread() with the thread id from the previous turn (in-memory
 *      map; a main-node restart starts a fresh Codex thread while OMA's own
 *      event history remains the durable transcript).
 *   3. Translate streamed ThreadEvents → SessionEvents via runtime.broadcast.
 *
 * Credential hygiene: the spawned env strips OPENAI_API_KEY / CODEX_API_KEY /
 * OPENAI_BASE_URL so the child cannot silently bill API credits —
 * subscription auth (the host's `codex login` state) is the only path left.
 *
 * Platform tools (request_access, create_ambient_rule, find_skill,
 * request_skill, schedule/cancel_schedule/list_schedules) and the setup
 * session's update_harness are served over a per-turn loopback streamable-
 * HTTP MCP bridge (mcp-http-bridge.ts) — the Codex SDK has no in-process
 * MCP transport, so the child calls back over 127.0.0.1 with a per-turn
 * bearer token and the handlers run in this process.
 *
 * Remaining gap vs the claude-agent-sdk harness (fail-closed, not silent):
 * no per-tool permission callback, so pinned access policies and always_ask
 * MCP toolsets can't be enforced → such sessions are rejected rather than
 * run open.
 * System prompt rides in <cwd>/AGENTS.md (the Codex project-doc channel);
 * attached skills are materialized under <cwd>/skills/ and referenced there.
 */

import { matchMcpServerUrl } from "./access-request-route.js";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Codex } from "@openai/codex-sdk";
import { parse as parseToml } from "smol-toml";
import type {
  CodexOptions,
  ModelReasoningEffort,
  ThreadEvent,
  ThreadItem,
  ThreadOptions,
} from "@openai/codex-sdk";
import { z } from "zod";
import type { HarnessContext } from "@open-managed-agents/agent/harness/interface";
import {
  OMA_SETUP_HARNESS,
  OMA_SETUP_KIND_HARNESS_UPDATED,
  openAiReasoningEffort,
  type ContentBlock,
  type ReasoningLevel,
  type SessionEvent,
} from "@open-managed-agents/api-types";
import type { AgentConfig } from "@open-managed-agents/shared";
import { evaluatePolicy, generateId, mcpServerMayAsk } from "@open-managed-agents/shared";
import type { HarnessPatch, McpTarget } from "./claude-agent-sdk-harness.js";
import { startMcpHttpBridge, type BridgeTool, type McpHttpBridge } from "./mcp-http-bridge.js";
import {
  codexBridgeCallId,
  codexComputerTools,
  codexHomes,
  computerCodexEnv,
  COMPUTER_CODEX_FEATURES,
  prepareIsolatedCodexHome,
} from "./codex-computer-tools.js";
import { bridgeServedTools } from "./bridged-tools.js";
import {
  APPROVAL_PENDING_REFUSAL,
  APPROVAL_PLACEHOLDER,
  DeferredApprovals,
  approvalOutcomePrompt,
  approvalOutcomes,
  deferredApprovalsEnabled,
} from "./deferred-approvals.js";
import { buildTranscriptDigest } from "./transcript-digest.js";
import { codexSdkAllowed } from "./engine-allowlist.js";
import { sandboxIsolationRequired } from "./sandbox-isolation.js";
import {
  buildSetupPrompt,
  harnessView,
  runEnableMemory,
  ENABLE_MEMORY_TOOL_DESCRIPTION,
} from "./setup-harness.js";
import type { EnableMemoryResult } from "./agent-memory-mode.js";
import {
  materializeMemory,
  writeBackMemory,
  type MaterializedMemory,
  type SdkMemoryPort,
} from "./sdk-harness-memory.js";

/** OMA session id → Codex thread id, for resume continuity across turns.
 *  Also kept in the session's metadata (VENDOR_SESSION_KEY) when the deps
 *  can read and patch it, so an engine restart resumes the same thread. */
const codexThreads = new Map<string, string>();

/** Session metadata key holding the vendor's session id (V3 design G9);
 *  shared with the claude-agent-sdk harness, told apart by `harness`. */
export const VENDOR_SESSION_KEY = "_oma_vendor_session";
const VENDOR_HARNESS = "codex-sdk";
const VENDOR_THREAD_ID = /^[A-Za-z0-9_-]{8,128}$/;
/** Codex could not find the thread it was asked to resume (codex 0.153 messages). */
const UNKNOWN_THREAD = /no rollout found|No saved session found|thread not found|Session not found for thread_id/i;

/** The Codex thread id this harness stored for the session, if any. Another
 *  engine's entry (a G6 switch) or a malformed one counts as none. */
export function storedCodexThread(meta: Record<string, unknown> | null | undefined): string | undefined {
  const v = meta?.[VENDOR_SESSION_KEY] as { harness?: unknown; session_id?: unknown } | null | undefined;
  if (!v || typeof v !== "object" || v.harness !== VENDOR_HARNESS) return undefined;
  return typeof v.session_id === "string" && VENDOR_THREAD_ID.test(v.session_id) ? v.session_id : undefined;
}

/** The loopback bridge's MCP server name, as Codex sees it. */
const BRIDGE_SERVER = "oma_platform";
/** How long a bridged call still running when the turn ends gets to stop. */
const TOOL_DRAIN_MS = 2_000;

/** Test seam: an engine restart (no in-memory threads). */
export function forgetCodexThreads(): void {
  codexThreads.clear();
}

/** OMA session id → last harness view broadcast from THAT session's
 *  update_harness calls (setup sessions). Same rationale as the
 *  claude-agent-sdk harness's map: ctx.agent is the frozen session snapshot,
 *  so after the first edit this keeps the true "before" for diff rendering. */
const lastHarnessViews = new Map<string, Record<string, unknown>>();

/** Structural slice of the Codex class the harness uses — injectable so
 *  tests can script the event stream without spawning the codex binary. */
export interface CodexLike {
  startThread(options?: ThreadOptions): CodexThreadLike;
  resumeThread(id: string, options?: ThreadOptions): CodexThreadLike;
}
export interface CodexThreadLike {
  runStreamed(
    input: string,
    turnOptions?: { signal?: AbortSignal },
  ): Promise<{ events: AsyncGenerator<ThreadEvent> | AsyncIterable<ThreadEvent> }>;
}

export interface CodexSdkHarnessDeps {
  /** Same resolution the OMA MCP proxy uses (vault credentials, composio api
   *  keys, inline tokens); resolved servers are passed to the codex child as
   *  streamable-HTTP MCP servers via `-c mcp_servers.<name>...`. */
  resolveMcpTarget?: (
    tenantId: string,
    sessionId: string,
    serverName: string,
  ) => Promise<McpTarget | null>;
  /** Resolve the agent's skill refs to SKILL.md documents. Codex has no
   *  native skills channel, so they are materialized under <cwd>/skills/ and
   *  indexed from AGENTS.md. */
  resolveSkills?: (
    tenantId: string,
    refs: Array<{ skill_id: string; type: string }> | undefined,
  ) => Promise<Array<{ name: string; content: string }>>;
  memory?: SdkMemoryPort;
  /** Used to detect setup sessions (metadata.oma_setup), and to read the
   *  stored Codex thread id (G9). */
  readSessionMetadata?: (
    tenantId: string,
    sessionId: string,
  ) => Promise<Record<string, unknown> | null>;
  /** Per-key merge into a session's metadata (drop a key by passing null):
   *  keeps the Codex thread id with the session (G9). */
  patchSessionMetadata?: (
    tenantId: string,
    sessionId: string,
    patch: Record<string, unknown>,
  ) => Promise<void>;
  /** Apply a setup session's refined harness to its agent (enables setup
   *  sessions on this harness via the oma_setup bridge tool). */
  updateAgent?: (
    tenantId: string,
    agentId: string,
    patch: HarnessPatch,
  ) => Promise<AgentConfig>;
  /** Agent-initiated credential request (`request_access` bridge tool) —
   *  same event pipeline as the DefaultHarness / claude-agent-sdk hooks. */
  requestServiceAccess?: (
    tenantId: string,
    sessionId: string,
    args: { service: string; reason: string; mcp_server_url?: string },
  ) => Promise<{ request_id: string; status: string; note?: string }>;
  /** Standing ambient rule on the session's agent (`create_ambient_rule`). */
  createAmbientRule?: (
    tenantId: string,
    sessionId: string,
    agentId: string,
    args: {
      name: string;
      description?: string;
      cron: string;
      timezone?: string;
      prompt: string;
      wake_mode?: "observe" | "decide" | "act" | "escalate";
    },
  ) => Promise<{ id: string; next_wake_at?: string; memory_note?: string }>;
  /** Turn on the agent's memory (setup sessions' `enable_memory`). */
  enableMemory?: (
    tenantId: string,
    sessionId: string,
    agentId: string,
  ) => Promise<EnableMemoryResult>;
  /** Skill discovery (`find_skill`). */
  findSkills?: (
    tenantId: string,
    query: string,
  ) => Promise<Array<{ name: string; description: string; installed: boolean; source?: string }>>;
  /** Skill acquisition request (`request_skill`). */
  requestSkill?: (
    tenantId: string,
    agentId: string,
    sessionId: string,
    args: { skill_name: string; reason: string },
  ) => Promise<{ request_id: string; status: string; note?: string }>;
  /** Self-scheduling (`schedule` / `cancel_schedule` / `list_schedules`) —
   *  backed by NodeSessionWakeups; the fired wakeup enqueues a synthetic
   *  user message that runs a normal turn on this harness. */
  scheduleWakeup?: (
    tenantId: string,
    sessionId: string,
    agentId: string,
    args: { delay_seconds?: number; at?: string; cron?: string; prompt: string },
  ) => Promise<{ id: string; fire_at?: string; cron?: string; kind: "one_shot" | "cron" }>;
  cancelWakeup?: (sessionId: string, id: string) => Promise<{ cancelled: boolean }>;
  listWakeups?: (
    sessionId: string,
  ) => Promise<Array<{ id: string; fire_at?: string; cron?: string; prompt: string; kind: "one_shot" | "cron" }>>;
  /** Usage analytics tap — called once per turn.completed with the turn's
   *  token buckets (input_tokens = uncached portion). Best-effort. */
  recordUsage?: (
    tenantId: string,
    sessionId: string,
    agentId: string,
    u: {
      model: string;
      costUsd?: number;
      usage: {
        input_tokens: number;
        cached_input_tokens?: number;
        cache_write_input_tokens?: number;
        output_tokens: number;
        reasoning_tokens?: number;
      };
    },
  ) => Promise<void> | void;
  /** Test seam: build the Codex client. Defaults to `new Codex(options)`. */
  createCodex?: (options: CodexOptions) => CodexLike;
}

function workdirFor(sessionId: string): string {
  const root = process.env.SANDBOX_WORKDIR ?? "./data/sandboxes";
  return path.resolve(root, "codex-sdk", sessionId);
}

/** process.env minus every var that could route billing to API credits. */
export function curatedCodexEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (k === "OPENAI_API_KEY" || k === "CODEX_API_KEY" || k === "OPENAI_BASE_URL") continue;
    env[k] = v;
  }
  return env;
}

/** The latest user message's text; "" for the machine's RESUME message. */
function textOfUserMessage(ctx: HarnessContext): string {
  const blocks = ctx.userMessage?.content ?? [];
  return blocks
    .map((b) => (b.type === "text" ? b.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

/** The session's event log as the runtime loaded it for this turn. */
function turnEvents(runtime: HarnessContext["runtime"]): SessionEvent[] {
  const history = (runtime as { history?: { getEvents?: () => SessionEvent[] } }).history;
  try {
    return history?.getEvents?.() ?? [];
  } catch {
    return [];
  }
}

// ─── G12: usage limits ─────────────────────────────────────────────────

/** Codex usage-limit errors become `session.warning {source:"rate_limit"}`
 *  only with OMA_CODEX_USAGE_LIMIT_WARNINGS=1: the classifier is a heuristic
 *  over error text, not yet checked against a captured real error. */
export function codexUsageLimitWarningsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.OMA_CODEX_USAGE_LIMIT_WARNINGS === "1";
}

export interface CodexUsageLimit {
  status: "rejected";
  rateLimitType: "usage_limit";
  /** Epoch seconds (as Claude's rate_limit_event reports it), when the text says. */
  resetsAt?: number;
}

const UNIT_SECONDS: Record<string, number> = { s: 1, sec: 1, second: 1, ms: 0.001, m: 60, min: 60, minute: 60, h: 3600, hr: 3600, hour: 3600, d: 86400, day: 86400 };

/**
 * A Codex error message that says the ChatGPT plan's usage limit was hit
 * ("You've hit your usage limit. … Try again at 3:40 PM." in codex 0.153's
 * strings), or null. HEURISTIC, UNVERIFIED against a real error. A reset
 * time is read from "try again in <n> <unit>" or "try again at <time>"
 * (an absolute date, or a clock time taken as the next one, local time).
 */
export function classifyCodexUsageLimit(message: string, now: number = Date.now()): CodexUsageLimit | null {
  if (!/usage limit|usage_limit_reached|UsageLimitExceeded/i.test(message)) return null;
  const out: CodexUsageLimit = { status: "rejected", rateLimitType: "usage_limit" };
  const rel = /try again in\s*(\d+(?:\.\d+)?)\s*(ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b/i.exec(message);
  if (rel) {
    const unit = rel[2].toLowerCase();
    const secs = Number(rel[1]) * (UNIT_SECONDS[unit] ?? UNIT_SECONDS[unit.replace(/s$/, "")] ?? 0);
    if (secs > 0) out.resetsAt = Math.round(now / 1000 + secs);
    return out;
  }
  const at = /try again at\s+([^\n]+?)\s*(?:\.\s|\.$|$)/i.exec(message);
  if (at) {
    const text = at[1].trim();
    const absolute = Date.parse(text);
    if (Number.isFinite(absolute) && /\d{4}|[A-Za-z]{3}\s+\d/.test(text)) {
      out.resetsAt = Math.round(absolute / 1000);
      return out;
    }
    const clock = /^(\d{1,2}):(\d{2})\s*([AaPp][Mm])?/.exec(text);
    if (clock) {
      let hours = Number(clock[1]) % (clock[3] ? 12 : 24);
      if (clock[3]?.toLowerCase() === "pm") hours += 12;
      const d = new Date(now);
      d.setHours(hours, Number(clock[2]), 0, 0);
      if (d.getTime() <= now) d.setDate(d.getDate() + 1);
      out.resetsAt = Math.round(d.getTime() / 1000);
    }
  }
  return out;
}

/** Bare OpenAI model ids pass through; custom model-card ids mean nothing to
 *  the Codex CLI, so fall back to its subscription default. */
export function codexModelFor(model: unknown): string | undefined {
  return typeof model === "string" && /^(gpt-|o[0-9]|codex)/i.test(model) ? model : undefined;
}

/** reasoning_level → codex effort via the shared OpenAI mapping (same
 *  table as the DefaultHarness: max → the model's highest effort, unset →
 *  medium). The subscription default model (no card model) is a current
 *  gpt-5.x codex model, which takes xhigh. */
export function codexReasoningEffort(
  model: string | undefined,
  level: ReasoningLevel | undefined,
): ModelReasoningEffort {
  return openAiReasoningEffort(model ?? "gpt-5.5", level);
}

/** Codex's system-wide config layers (loaded whatever CODEX_HOME is). */
export const CODEX_SYSTEM_CONFIG_FILES = ["/etc/codex/config.toml", "/etc/codex/managed_config.toml"];

/** A server name a `-c mcp_servers.<name>.enabled=false` override can
 *  address: codex splits override keys on "." and does not unquote, so a
 *  name like "a.b" (legal as a quoted TOML key) can't be switched off. */
const OVERRIDABLE_SERVER_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * The MCP server names one codex config.toml document declares, in any TOML
 * form: `[mcp_servers.x]` tables, `[mcp_servers]` followed by inline tables
 * (`x = { command = "node" }`), dotted keys (`mcp_servers.x.command = …`),
 * quoted names. Parsed with a real TOML parser; a document it rejects
 * (codex would refuse it too) falls back to a lenient line scan, so a parse
 * quirk never hides a server.
 */
export function mcpServerNamesInToml(text: string): string[] {
  try {
    const servers = parseToml(text).mcp_servers;
    return servers && typeof servers === "object" && !Array.isArray(servers) ? Object.keys(servers) : [];
  } catch {
    const names = new Set<string>();
    let inServersTable = false;
    for (const line of text.split(/\r?\n/)) {
      const header = /^\s*\[\s*([^\]]+?)\s*\]/.exec(line);
      if (header) {
        const sub = /^mcp_servers\s*\.\s*("([^"]+)"|'([^']+)'|[A-Za-z0-9_-]+)/.exec(header[1]!);
        if (sub) names.add(sub[2] ?? sub[3] ?? sub[1]!);
        inServersTable = header[1] === "mcp_servers";
        continue;
      }
      const dotted = /^\s*mcp_servers\s*\.\s*("([^"]+)"|'([^']+)'|[A-Za-z0-9_-]+)\s*[.=]/.exec(line);
      if (dotted) names.add(dotted[2] ?? dotted[3] ?? dotted[1]!);
      else if (inServersTable) {
        const key = /^\s*("([^"]+)"|'([^']+)'|[A-Za-z0-9_-]+)\s*[.=]/.exec(line);
        if (key) names.add(key[2] ?? key[3] ?? key[1]!);
      }
    }
    return [...names];
  }
}

/**
 * Every config.toml a codex child started with CODEX_HOME=`home` and cwd
 * `cwd` may load (other than our own --config overrides): the home's own
 * config and legacy managed config, the system layers, and — when the home
 * may trust project directories — each `.codex/config.toml` from `cwd` up
 * to the filesystem root (codex loads the trusted ones). A sanitized home
 * (see prepareIsolatedCodexHome) trusts no project, so pass no cwd for it.
 */
export function codexConfigSources(opts: {
  home: string;
  cwd?: string;
  systemFiles?: string[];
}): string[] {
  const files = [
    path.join(opts.home, "config.toml"),
    path.join(opts.home, "managed_config.toml"),
    ...(opts.systemFiles ?? CODEX_SYSTEM_CONFIG_FILES),
  ];
  if (opts.cwd) {
    let dir = path.resolve(opts.cwd);
    for (;;) {
      files.push(path.join(dir, ".codex", "config.toml"));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return [...new Set(files)];
}

/** The MCP server names declared across `files`. A missing or unreadable
 *  file declares none. */
export async function codexMcpServerNames(files: string[]): Promise<string[]> {
  const names = new Set<string>();
  for (const file of new Set(files)) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    for (const name of mcpServerNamesInToml(text)) names.add(name);
  }
  return [...names];
}

/**
 * The MCP server names declared in each of `homes`' config.toml (default:
 * the host's CODEX_HOME, else ~/.codex). A missing or unreadable file
 * declares none.
 */
export async function hostCodexMcpServerNames(
  homes: string[] = [codexHomes(process.env).hostHome],
): Promise<string[]> {
  return codexMcpServerNames(homes.map((home) => path.join(home, "config.toml")));
}

export { ISOLATED_CODEX_CONFIG_TOML, prepareIsolatedCodexHome } from "./codex-computer-tools.js";

type SandboxLike = { sandboxCapabilities?: () => { scope?: string } | undefined } | null | undefined;

/**
 * Where a codex-sdk session's tools run. "sandbox" (bridged): Codex's own
 * shell, patch and image tools are off and its only tools are the
 * session's prepared ones (ctx.tools), served over the loopback bridge and
 * run on the session sandbox. Used for an agent computer, for an agent with
 * `_oma.sdk_tools: "bridged"` (G19), and for every session, always, under
 * OMA_REQUIRE_ISOLATED_SANDBOX=1 (run() refuses a working turn that has no
 * sandbox; there is no fallback to host tools). Otherwise "host".
 */
export function codexSdkToolsOn(
  sandbox: SandboxLike,
  env: Record<string, string | undefined> = process.env,
  agent?: { sdk_tools?: unknown } | null,
): "host" | "sandbox" {
  if (sandboxIsolationRequired(env)) return "sandbox";
  if (agent?.sdk_tools === "bridged") return "sandbox";
  return sandbox?.sandboxCapabilities?.()?.scope === "agent" ? "sandbox" : "host";
}

/**
 * The session sandbox keeps the agent's commands off this host: the operator
 * requires isolation (only isolated providers then build), or the executor
 * reports capabilities (Daytona, the one that does). A bridged session on
 * anything else (the subprocess sandbox) gets no shell or file tools (D3).
 */
export function codexSandboxIsolated(
  sandbox: SandboxLike,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return sandboxIsolationRequired(env) || typeof sandbox?.sandboxCapabilities === "function";
}

function sandboxModeFromEnv(): "read-only" | "workspace-write" | "danger-full-access" {
  const v = process.env.OMA_CODEX_SANDBOX_MODE;
  return v === "read-only" || v === "danger-full-access" ? v : "workspace-write";
}

/**
 * An MCP call's result as stored: its text, and — when the tool returned
 * pictures (a computer_screenshot / browser_screenshot through oma_platform)
 * — the pictures too, as wire image blocks, the same shape DefaultHarness
 * stores, so the console can show what the agent saw. Text-only results
 * stay the plain string they always were.
 */
export function contentOfMcpResult(item: Extract<ThreadItem, { type: "mcp_tool_call" }>): string | ContentBlock[] {
  const text = textOfMcpResult(item);
  if (item.error) return text;
  const images: ContentBlock[] = [];
  for (const b of item.result?.content ?? []) {
    const part = b as { type?: unknown; data?: unknown; mimeType?: unknown };
    if (part?.type === "image" && typeof part.data === "string" && part.data && typeof part.mimeType === "string") {
      images.push({ type: "image", source: { type: "base64", media_type: part.mimeType, data: part.data } } as ContentBlock);
    }
  }
  if (images.length === 0) return text;
  return [...(text && text !== "(no output)" ? [{ type: "text", text } as ContentBlock] : []), ...images];
}

function textOfMcpResult(item: Extract<ThreadItem, { type: "mcp_tool_call" }>): string {
  if (item.error) return `error: ${item.error.message}`;
  const blocks = item.result?.content ?? [];
  const text = blocks
    .map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text?: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
  if (text) return text;
  if (item.result?.structured_content !== undefined && item.result.structured_content !== null) {
    return JSON.stringify(item.result.structured_content);
  }
  return "(no output)";
}

export class CodexSdkHarness {
  #deps: CodexSdkHarnessDeps;

  constructor(deps: CodexSdkHarnessDeps = {}) {
    this.#deps = deps;
  }

  /** agent.mcp_servers → codex `mcp_servers` config with vault-resolved auth. */
  async #mcpConfigFor(
    ctx: HarnessContext,
    sessionId: string,
  ): Promise<Record<string, { url: string; http_headers: Record<string, string> }> | undefined> {
    const resolve = this.#deps.resolveMcpTarget;
    const servers = ctx.agent.mcp_servers ?? [];
    const tenantId = ctx.tenant_id;
    if (!resolve || !tenantId || servers.length === 0) return undefined;

    const out: Record<string, { url: string; http_headers: Record<string, string> }> = {};
    for (const server of servers) {
      if (!server?.name) continue;
      try {
        const target = await resolve(tenantId, sessionId, server.name);
        if (!target) continue;
        const auth = target.upstreamAuthHeader ?? {
          name: "Authorization",
          value: `Bearer ${target.upstreamToken}`,
        };
        out[server.name] = {
          url: target.upstreamUrl,
          // Opt-in session identity, exactly as the resolver decided it for
          // this URL (see McpTarget.sessionContextHeaders), then auth.
          http_headers: {
            ...(target.sessionContextHeaders ?? {}),
            [auth.name]: auth.value,
          },
        };
      } catch {
        // Unresolvable server (no vault credential, archived, …) — skip; the
        // child simply won't see this server's tools.
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /** Platform + setup tools served to the codex child over the loopback MCP
   *  bridge. Mirrors the claude-agent-sdk harness's in-process oma_setup /
   *  oma_platform servers tool-for-tool, plus the schedule trio. */
  #bridgeToolsFor(
    ctx: HarnessContext,
    runtime: HarnessContext["runtime"],
    sessionId: string,
    isSetup: boolean,
  ): BridgeTool[] {
    const tenantId = ctx.tenant_id ?? "default";
    const agentId = ctx.agent.id;
    const deps = this.#deps;
    const tools: BridgeTool[] = [];

    if (isSetup && deps.updateAgent) {
      tools.push({
        name: "update_harness",
        description:
          "Change fields on your own harness (your agent configuration). Call after each meaningful answer so the live config on the user's screen stays in sync. Pass only the fields you want to change.",
        inputSchema: {
          name: z.string().optional(),
          description: z.string().optional(),
          model: z.string().optional(),
          system: z.string().optional(),
          mcp_servers: z.array(z.any()).optional(),
          skills: z.array(z.any()).optional(),
        },
        handler: async (args) => {
          const patch: HarnessPatch = {};
          const changed: string[] = [];
          for (const key of ["name", "description", "model", "system", "mcp_servers", "skills"] as const) {
            const value = args[key];
            if (value !== undefined) {
              (patch as Record<string, unknown>)[key] = value;
              changed.push(key);
            }
          }
          if (changed.length === 0) return { text: "No changes applied." };
          const before = lastHarnessViews.get(sessionId) ?? harnessView(ctx.agent);
          const updated = await deps.updateAgent!(tenantId, agentId, patch);
          const after = harnessView(updated);
          lastHarnessViews.set(sessionId, after);
          runtime.broadcast({
            type: "agent.message",
            id: generateId(),
            content: [],
            metadata: {
              harness: OMA_SETUP_HARNESS,
              kind: OMA_SETUP_KIND_HARNESS_UPDATED,
              harness_config: after,
              // Previous values for the changed fields — the console renders
              // the update as a red/green diff card from these two views.
              harness_previous: before,
              changed,
            },
          } as SessionEvent);
          return { text: `Updated: ${changed.join(", ")}.` };
        },
      });
    }

    if (isSetup && deps.enableMemory) {
      tools.push({
        name: "enable_memory",
        description: ENABLE_MEMORY_TOOL_DESCRIPTION,
        inputSchema: {},
        handler: async () => ({
          text: await runEnableMemory(() => deps.enableMemory!(tenantId, sessionId, agentId)),
        }),
      });
    }

    if (deps.requestServiceAccess) {
      tools.push({
        name: "request_access",
        description:
          "Ask the user to connect an external service you need but don't have access to (no connected " +
          "account / credential) — e.g. Gmail, GitHub, Notion, HubSpot. Posts a connect card to the user's " +
          "session view; they authenticate with one click and you receive a message when access is granted. " +
          "Call this the moment a task needs a service you can't reach instead of giving up or asking the " +
          "user to paste secrets in chat. Never ask for API keys or passwords in the conversation.",
        inputSchema: {
          service: z
            .string()
            .describe('Service/toolkit slug, lowercase (e.g. "gmail", "github", "notion", "hubspot")'),
          reason: z
            .string()
            .describe('One line shown to the user: what you need it for (e.g. "to read this week\'s invoices")'),
        },
        handler: async (args) => {
          const a = args as { service?: string; reason?: string };
          if (!a.service?.trim()) return { text: "service is required", isError: true };
          // Requested service that names one of the agent's own URL MCP
          // servers → the card runs vault MCP OAuth against that URL rather
          // than the Composio connected-account flow.
          const matchedUrl = matchMcpServerUrl(ctx.agent.mcp_servers, a.service);
          const result = await deps.requestServiceAccess!(tenantId, sessionId, {
            service: a.service,
            reason: a.reason?.trim() || "The agent needs this service for the current task.",
            ...(matchedUrl ? { mcp_server_url: matchedUrl } : {}),
          });
          return { text: JSON.stringify(result) };
        },
      });
    }

    if (deps.createAmbientRule) {
      tools.push({
        name: "create_ambient_rule",
        description:
          "Create a standing ambient rule on THIS agent: on the given cron, the platform starts a FRESH " +
          "session of this agent and injects `prompt` as the opening user message. Ambient rules outlive " +
          "this conversation — use them when the user asks for a recurring job. Confirm the cadence and " +
          "the task with the user before creating one.",
        inputSchema: {
          name: z.string().describe('Short human-readable rule name, e.g. "Daily PR triage"'),
          description: z.string().optional().describe("One-line summary shown in the console"),
          cron: z.string().describe('5-field cron cadence (e.g. "0 9 * * *" = 9:00 daily)'),
          timezone: z.string().optional().describe('IANA timezone for the cron (e.g. "America/Los_Angeles"). Defaults to UTC.'),
          prompt: z.string().describe("Opening user message for each spawned session — the standing task, written to future-you"),
          wake_mode: z
            .enum(["observe", "decide", "act", "escalate"])
            .optional()
            .describe("act = do the task; decide (default) = assess then act if warranted; observe = log only; escalate = flag a human"),
        },
        handler: async (args) => {
          const a = args as {
            name?: string; description?: string; cron?: string;
            timezone?: string; prompt?: string;
            wake_mode?: "observe" | "decide" | "act" | "escalate";
          };
          if (!a.name?.trim() || !a.cron?.trim() || !a.prompt?.trim()) {
            return { text: "name, cron, and prompt are required", isError: true };
          }
          const result = await deps.createAmbientRule!(tenantId, sessionId, agentId, {
            name: a.name,
            description: a.description,
            cron: a.cron,
            timezone: a.timezone,
            prompt: a.prompt,
            wake_mode: a.wake_mode,
          });
          return { text: JSON.stringify(result) };
        },
      });
    }

    if (deps.findSkills) {
      tools.push({
        name: "find_skill",
        description:
          "Search available skills (installed + curated catalog) by keyword. A skill is a SKILL.md " +
          "playbook that teaches you how to do a class of task well. Use when a task would benefit from " +
          "domain expertise you don't currently have loaded — then call request_skill.",
        inputSchema: {
          query: z.string().describe('Keywords, e.g. "spreadsheet excel" or "pdf"'),
        },
        handler: async (args) => {
          const a = args as { query?: string };
          if (!a.query?.trim()) return { text: "query is required", isError: true };
          const skills = await deps.findSkills!(tenantId, a.query);
          return { text: JSON.stringify({ skills }) };
        },
      });
    }

    if (deps.requestSkill) {
      tools.push({
        name: "request_skill",
        description:
          "Ask the user to attach a skill to you (use find_skill first to discover the right name). " +
          "Posts an attach card to the user's session view; on approval the skill is attached to your " +
          "config. Continue other work or end your turn while you wait.",
        inputSchema: {
          skill_name: z.string().describe('Skill name from find_skill (e.g. "xlsx")'),
          reason: z.string().describe("One line shown to the user: why you need it"),
        },
        handler: async (args) => {
          const a = args as { skill_name?: string; reason?: string };
          if (!a.skill_name?.trim()) return { text: "skill_name is required", isError: true };
          const result = await deps.requestSkill!(tenantId, agentId, sessionId, {
            skill_name: a.skill_name,
            reason: a.reason?.trim() || "The agent needs this skill for the current task.",
          });
          return { text: JSON.stringify(result) };
        },
      });
    }

    if (deps.scheduleWakeup) {
      tools.push({
        name: "schedule",
        description:
          "Schedule a future wake-up of THIS session: at the given time (or on the given cron), the " +
          "platform injects `prompt` as a new user message and you run a normal turn on it. Use for " +
          "self-scheduled follow-ups (\"check the deploy in 10 minutes\", \"poll until the PR is merged\"). " +
          "Pass exactly one of delay_seconds, at, or cron.",
        inputSchema: {
          delay_seconds: z.number().int().min(5).max(604800).optional()
            .describe("Fire once, N seconds from now (5s – 7 days)"),
          at: z.string().optional().describe("Fire once at this ISO-8601 datetime"),
          cron: z.string().optional().describe('Fire repeatedly on this 5-field cron (e.g. "*/15 * * * *")'),
          prompt: z.string().min(1).max(4000)
            .describe("The message future-you receives when the wake-up fires — the task, written to future-you"),
        },
        handler: async (args) => {
          const a = args as { delay_seconds?: number; at?: string; cron?: string; prompt?: string };
          if (!a.prompt?.trim()) return { text: "prompt is required", isError: true };
          const result = await deps.scheduleWakeup!(tenantId, sessionId, agentId, {
            delay_seconds: a.delay_seconds,
            at: a.at,
            cron: a.cron,
            prompt: a.prompt,
          });
          return { text: JSON.stringify(result) };
        },
      });
      if (deps.cancelWakeup) {
        tools.push({
          name: "cancel_schedule",
          description: "Cancel a pending wake-up created with the schedule tool.",
          inputSchema: { id: z.string().describe("Schedule id returned by the schedule tool") },
          handler: async (args) => {
            const a = args as { id?: string };
            if (!a.id?.trim()) return { text: "id is required", isError: true };
            return { text: JSON.stringify(await deps.cancelWakeup!(sessionId, a.id)) };
          },
        });
      }
      if (deps.listWakeups) {
        tools.push({
          name: "list_schedules",
          description: "List this session's pending wake-ups.",
          inputSchema: {},
          handler: async () => ({ text: JSON.stringify({ schedules: await deps.listWakeups!(sessionId) }) }),
        });
      }
    }

    return tools;
  }

  /** `opts.noResume`: start a new Codex thread (the stored one could not be
   *  resumed) and seed it from the session log. */
  async run(ctx: HarnessContext, opts: { noResume?: boolean } = {}): Promise<void> {
    const runtime = ctx.runtime;
    const sessionId = ctx.session_id ?? "unknown-session";
    const tenantId = ctx.tenant_id ?? "default";
    /** An agent computer (a persistent, agent-scoped Daytona box). */
    const agentComputer = ctx.runtime.sandbox?.sandboxCapabilities?.().scope === "agent";
    /** Bridged: every tool is the session's, through the bridge; none of Codex's own. */
    const computer = codexSdkToolsOn(ctx.runtime.sandbox, process.env, ctx.agent) === "sandbox";
    /** The session sandbox keeps commands off this host (else no shell/file tools, D3). */
    const sandboxIsolated = codexSandboxIsolated(ctx.runtime.sandbox);
    const isolationRequired = sandboxIsolationRequired(process.env);
    const cwd = workdirFor(sessionId);
    await mkdir(cwd, { recursive: true });

    const fail = (message: string): never => {
      runtime.broadcast({ type: "session.error", error: message } as SessionEvent);
      throw new Error(message);
    };

    // Optional operator restriction for subscription-backed runs. Bind both
    // tenant and agent, and require bridged tools (an agent computer, an
    // isolated sandbox, or `_oma.sdk_tools: "bridged"`, whose shell and file
    // tools are dropped when its sandbox is not isolated): never Codex's own
    // shell on this host. (engine-allowlist.ts: the same parse the console's
    // engine list uses.)
    if (process.env.OMA_CODEX_ALLOWED_AGENTS !== undefined) {
      if (!codexSdkAllowed(process.env, ctx.tenant_id, ctx.agent.id) || !computer) {
        fail("Codex subscription access is restricted to operator-approved agents with a cloud computer or bridged tools.");
      }
    }

    // Setup sessions (the agent's first session, refining its own harness)
    // run the focused config-designer conversation. The oma_setup toolset is
    // served over the loopback MCP bridge since the Codex SDK has no
    // in-process transport.
    const sessionMeta = await this.#deps.readSessionMetadata?.(tenantId, sessionId);
    const isSetup = sessionMeta?.["oma_setup"] === true && !!this.#deps.updateAgent;
    /** A working session whose tools are the session's, bridged (and logged by the bridge). */
    const bridgedWork = computer && !isSetup;
    // Host isolation (OMA_REQUIRE_ISOLATED_SANDBOX=1): tools only ever run in
    // the session's own isolated sandbox. A working turn without one is
    // refused rather than handed this host.
    if (isolationRequired) {
      if (!computer) fail("OMA_REQUIRE_ISOLATED_SANDBOX=1: the codex-sdk harness refuses host tools.");
      if (!isSetup && typeof ctx.runtime.sandbox?.exec !== "function") {
        fail(
          "OMA_REQUIRE_ISOLATED_SANDBOX=1: this session has no isolated sandbox for the agent's tools, " +
            "and the codex-sdk harness never runs them on this host. Give the agent a cloud environment.",
        );
      }
    }
    // Hosted setup uses the operator-configured private cache even though
    // its planning-only runtime has no computer. Keep local CLI login behavior
    // when a self-hosted operator has not configured a separate auth cache.
    const isolated = computer || (isSetup && Boolean(process.env.OMA_CODEX_HOME || process.env.OMA_CODEX_AUTH_JSON));

    // No per-tool permission callback in the Codex SDK, so a pinned access
    // policy cannot be enforced on Codex's own tools. Fail closed instead of
    // running the session more open than the operator ratified (G4). A
    // bridged working session is the exception: its tools are ctx.tools,
    // which buildTools already shaped by the policy (deny removed, ask
    // without execute), and the bridge re-checks every call below.
    const policy = ctx.agent.effective_policy;
    const hasPolicy = !!policy?.rules?.length;
    if (hasPolicy && !bridgedWork) {
      fail(
        "This agent has a pinned access policy, which the codex-sdk harness cannot enforce on Codex's own tools. " +
          "Use bridged tools (_oma.sdk_tools \"bridged\" or a cloud computer), the default or claude-agent-sdk harness, or remove the policy.",
      );
    }
    // Same for toolset permission policies — but only where one applies to
    // a tool this harness exposes: the agent's MCP servers, judged by each
    // server's own mcp_toolset (or the built-in default it inherits when
    // it declares none). Codex's own shell/patch tools aren't OMA
    // built-ins, so an always_ask on the built-in toolset alone never
    // governed them and doesn't fail the session. Setup sessions only
    // expose the platform's oma_setup tools, which no toolset governs.
    // Bridged sessions never mount the agent's servers in codex: they get
    // ctx.tools over the bridge, where buildTools already stripped execute
    // from ask-gated tools; those are approved through the session machine
    // (OMA_SDK_DEFERRED_APPROVALS=1, G5) or left out.
    const askingServers = (isSetup || computer)
      ? []
      : (ctx.agent.mcp_servers ?? []).map((s) => s.name).filter((name) => mcpServerMayAsk(ctx.agent.tools, name));
    if (askingServers.length > 0) {
      fail(
        `MCP server${askingServers.length > 1 ? "s" : ""} ${askingServers.join(", ")} ` +
          `${askingServers.length > 1 ? "have" : "has"} tools set to always_ask, which the codex-sdk harness cannot ask for. ` +
          "Use the default harness (it asks before running those tools), or set them to always_allow.",
      );
    }

    // Vendor context (G9): the Codex thread of the previous turn. Where the
    // session's metadata can hold it, it is the authority (an engine switch,
    // G6, clears it there; this process's entry would otherwise resume a
    // thread that missed the other engine's turns). With none, the first
    // turn is seeded with a digest of the event log.
    const durableThreadIds = !!this.#deps.readSessionMetadata && !!this.#deps.patchSessionMetadata;
    const storedThreadId = opts.noResume ? undefined : storedCodexThread(sessionMeta);
    const threadIdPath = path.join(cwd, ".codex-thread-id");
    const resumeId = opts.noResume
      ? undefined
      : durableThreadIds
        ? storedThreadId
        : (codexThreads.get(sessionId) ??
            (isolated ? (await readFile(threadIdPath, "utf8").catch(() => undefined))?.trim() || undefined : undefined) ??
            storedThreadId);
    const events = turnEvents(runtime);
    const userText = textOfUserMessage(ctx);
    // Pending approvals the model was told to wait on, and what came of them
    // (G5): on the machine's RESUME turn, or when the user moved on instead.
    const outcomes = bridgedWork ? approvalOutcomes(events) : [];
    const digest = resumeId
      ? null
      : buildTranscriptDigest(events, { excludeIds: [(ctx.userMessage as { id?: string } | undefined)?.id] });
    const prompt = [
      digest,
      outcomes.length > 0 ? approvalOutcomePrompt(outcomes) : null,
      userText || (outcomes.length > 0 ? "Continue the task with this information." : "(empty message)"),
    ]
      .filter(Boolean)
      .join("\n\n");

    // Materialize attached skills under <cwd>/skills/<name>/SKILL.md and
    // index them from AGENTS.md. Idempotent per turn (overwrite) so skill
    // edits apply on the next turn.
    const skillNames: string[] = [];
    if (!computer && !isSetup && this.#deps.resolveSkills && ctx.tenant_id) {
      try {
        const skills = await this.#deps.resolveSkills(ctx.tenant_id, ctx.agent.skills);
        for (const s of skills) {
          const dir = path.join(cwd, "skills", s.name);
          await mkdir(dir, { recursive: true });
          await writeFile(path.join(dir, "SKILL.md"), s.content, "utf8");
          skillNames.push(s.name);
        }
      } catch {
        // missing/broken skills must not block the turn
      }
    }

    // Materialize attached memory stores — shared bridge with the
    // claude-agent-sdk harness (see sdk-harness-memory.ts).
    let materializedMemory: MaterializedMemory = {
      manifest: new Map(),
      storeByName: new Map(),
      guidance: "",
    };
    if (!computer && !isSetup && this.#deps.memory && ctx.tenant_id) {
      try {
        materializedMemory = await materializeMemory(this.#deps.memory, ctx.tenant_id, sessionId, cwd);
      } catch (err) {
        runtime.broadcast?.({
          type: "session.warning",
          source: "memory",
          message: `memory materialization failed: ${err instanceof Error ? err.message : String(err)}`,
        } as SessionEvent);
      }
    }

    // The OMA system prompt rides in <cwd>/AGENTS.md — the Codex CLI's
    // project-doc channel (ThreadOptions has no systemPrompt equivalent).
    // Rewritten every turn so agent edits apply on the next turn.
    const skillsGuidance =
      skillNames.length > 0
        ? [
            "Skills (task playbooks) attached to you — read the SKILL.md before doing work in its domain:",
            ...skillNames.map((n) => `  - ./skills/${n}/SKILL.md`),
          ].join("\n")
        : "";
    // Observed live: the codex child sees the HOST OPERATOR's personal
    // ~/.codex skills/AGENTS.md and follows them — e.g. an `openma` skill
    // taught an agent to hunt for the `oma` CLI (absent in the workdir)
    // instead of calling its oma_platform MCP tools. Draw the boundary
    // explicitly; skills.enabled=false below trims the catalog too.
    const platformNotes = [
      "Platform notes:",
      "- Anything under ~/.codex (skills, instructions, memories) is the host operator's",
      "  personal setup, NOT part of this platform — ignore it.",
      "- There is no `oma` CLI here. Platform actions (schedules/wake-ups, ambient rules,",
      "  service access, skills) go through your oma_platform MCP tools.",
    ].join("\n");
    const agentsMd = isSetup
      ? (ctx.systemPrompt || buildSetupPrompt(ctx.agent))
      : [ctx.systemPrompt, materializedMemory.guidance, skillsGuidance, platformNotes]
          .filter(Boolean)
          .join("\n\n");
    if (agentsMd) await writeFile(path.join(cwd, "AGENTS.md"), agentsMd, "utf8");

    // ── Bridged tools (G19/G20/G5) ──
    // A bridged working session's tools are the session's own (ctx.tools),
    // served over the loopback bridge. The bridge is the single source of
    // call ids and logs every call itself (platform name, validated input,
    // one id: Codex's own from `_meta` when usable, else a new one), so the
    // stream's mcp_tool_call items for the bridge are skipped. Ask-gated
    // tools are recorded for the user's approval (OMA_SDK_DEFERRED_APPROVALS=1)
    // and run by the session machine once allowed; their placeholder result
    // is never logged.
    const approvals = new DeferredApprovals({
      broadcast: (e) => runtime.broadcast(e),
      pending: runtime.pendingConfirmations,
    });
    /** Calls are served from the start of the codex run to the end of its stream. */
    let acceptingCalls = true;
    const outstandingCalls = new Set<Promise<unknown>>();
    const turnAbort = new AbortController();
    const onParentAbort = () => turnAbort.abort();
    if (runtime.abortSignal?.aborted) turnAbort.abort();
    else runtime.abortSignal?.addEventListener("abort", onParentAbort, { once: true });
    const usedIds = new Set(
      events.map((e) => (e as { id?: unknown }).id).filter((id): id is string => typeof id === "string"),
    );
    const callId = (meta: Record<string, unknown>): string => {
      if (process.env.OMA_CODEX_LOG_BRIDGE_META === "1") {
        // Spike aid (G20): which `_meta` keys Codex sends. Keys only.
        console.info(`[codex-sdk] bridge tools/call _meta keys: ${Object.keys(meta).join(", ") || "(none)"}`);
      }
      const vendorId = codexBridgeCallId(meta);
      const id = vendorId && !usedIds.has(vendorId) ? vendorId : generateId();
      usedIds.add(id);
      return id;
    };
    const writeEvent = async (e: SessionEvent) => {
      if (runtime.persist) await runtime.persist(e);
      else runtime.broadcast(e);
    };
    let bridgeTools: BridgeTool[];
    if (bridgedWork) {
      // On a sandbox that is not isolated from this host: no shell or file
      // tool, and nothing else that reaches the sandbox (bridged-tools.ts).
      const sessionTools = bridgeServedTools(ctx.tools as Record<string, unknown> | undefined, sandboxIsolated);
      const served = await codexComputerTools({ ...ctx, tools: sessionTools } as HarnessContext, {
        label: "The codex-sdk harness",
        signal: turnAbort.signal,
        log: { id: callId, write: writeEvent, sessionId },
        refuse: (name, kind) => {
          if (!acceptingCalls) return "This tool is not available: the turn has ended.";
          if (hasPolicy) {
            const decision = evaluatePolicy(policy, name);
            if (kind === "run" ? decision.effect !== "allow" : decision.effect === "deny") {
              return "Denied by access policy. This tool is not available in this session.";
            }
          }
          // An approval is pending: the model was told to end its turn.
          if (approvals.asked.size > 0) return APPROVAL_PENDING_REFUSAL;
          return null;
        },
        onAsk: deferredApprovalsEnabled()
          ? (name, input, meta) => {
              const vendorId = codexBridgeCallId(meta);
              approvals.fromBridge(name, input, vendorId && approvals.asked.has(vendorId) ? vendorId : callId(meta));
              return { text: APPROVAL_PLACEHOLDER };
            }
          : undefined,
      }).catch((err) => fail(err instanceof Error ? err.message : String(err)));
      bridgeTools = served.map((t) => ({
        ...t,
        handler: async (args, meta) => {
          const call = t.handler(args, meta);
          outstandingCalls.add(call);
          try {
            return await call;
          } finally {
            outstandingCalls.delete(call);
          }
        },
      }));
    } else {
      bridgeTools = this.#bridgeToolsFor(ctx, runtime, sessionId, isSetup);
    }
    const bridge: McpHttpBridge | null =
      bridgeTools.length > 0 ? await startMcpHttpBridge(BRIDGE_SERVER, bridgeTools) : null;

    /** The stream reached Codex's turn (a resume failure after this is a real failure). */
    let turnStarted = false;
    let resumeFailed = false;
    try {
    // Setup: the bridge is the ONLY MCP surface (mirrors strictMcpConfig on
    // the claude harness); working sessions get the agent's servers too.
    // default_tools_approval_mode "approve" (verified against codex 0.149 —
    // "auto" is not accepted): with approvalPolicy "never" any tool codex
    // classifies as approval-needing would otherwise auto-FAIL with
    // "MCP tool call requires approval, but approval policy is never".
    const agentMcpServers = (isSetup || computer) ? undefined : await this.#mcpConfigFor(ctx, sessionId);
    const omaServers = Object.fromEntries(
      Object.entries({
        ...(agentMcpServers ?? {}),
        ...(bridge ? { [BRIDGE_SERVER]: { url: bridge.url, http_headers: bridge.headers } } : {}),
      }).map(([name, server]) => [name, { ...server, default_tools_approval_mode: "approve" }]),
    );
    // Host MCP servers from the operator's ~/.codex/config.toml (ChatGPT-app
    // browser control, playwright, computer-use, …) otherwise merge into
    // every agent session — observed live: an agent used the operator's
    // browser-control REPL to try to drive their signed-in Chrome. Ambient
    // sessions run unattended, so that's off by default; set
    // OMA_CODEX_INHERIT_HOST_MCP=1 to opt back in (host sessions only).
    //
    // An isolated session (an agent computer, a bridged agent, or any
    // session under OMA_REQUIRE_ISOLATED_SANDBOX=1) never reads the host's
    // codex config at all: its CODEX_HOME is a sanitized home holding only a
    // generated config.toml and a link to the auth cache's auth.json (see
    // prepareIsolatedCodexHome; G8). Only the system layers remain, and any
    // server they declare is switched off below.
    //
    // Every config source is parsed as TOML (inline tables, dotted keys and
    // [mcp_servers.x] tables alike). A declared server whose name a --config
    // override can't address is refused rather than inherited.
    // The auth cache (codexHomes): OMA_CODEX_HOME, else the operator's own
    // ~/.codex on a single-operator engine, else a private cache seeded once
    // from OMA_CODEX_AUTH_JSON so CLI token refresh survives deploys. Never
    // copy these credentials into Daytona.
    const homes = codexHomes(process.env);
    const authHome = homes.authHome;
    const isolatedHome = homes.isolatedHome;
    const hostServerNames =
      !isolated && process.env.OMA_CODEX_INHERIT_HOST_MCP === "1"
        ? []
        : await codexMcpServerNames(
            isolated
              ? codexConfigSources({ home: isolatedHome })
              : codexConfigSources({ home: homes.hostHome, cwd }),
          );
    const unaddressable = hostServerNames.filter((n) => !(n in omaServers) && !OVERRIDABLE_SERVER_NAME.test(n));
    if (unaddressable.length > 0) {
      // Inside the try: the catch below broadcasts session.error.
      throw new Error(
        `A codex config file on this host declares MCP server${unaddressable.length > 1 ? "s" : ""} ` +
          `${unaddressable.map((n) => JSON.stringify(n)).join(", ")}, which the codex-sdk harness cannot switch off ` +
          "(codex --config keys cannot quote a name), so the session is refused rather than handed it. " +
          "Rename the server to letters, digits, _ and -.",
      );
    }
    const mcpServers: Record<string, Record<string, string | boolean | Record<string, string>>> = {
      ...Object.fromEntries(
        hostServerNames
          .filter((n) => !(n in omaServers))
          .map((n) => [n, { enabled: false }]),
      ),
      ...omaServers,
    };
    if (isolated) {
      // The operator's own home is never created, re-permissioned or seeded.
      if (!homes.hostAuth) {
        await mkdir(authHome, { recursive: true, mode: 0o700 });
        await chmod(authHome, 0o700);
        if (process.env.OMA_CODEX_AUTH_JSON) {
          try { await writeFile(path.join(authHome, "auth.json"), process.env.OMA_CODEX_AUTH_JSON, { mode: 0o600, flag: "wx" }); }
          catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
        }
      }
      await prepareIsolatedCodexHome(isolatedHome, authHome, { hostAuth: homes.hostAuth });
    }
    const toolsNote = agentComputer
      ? "All files, shell commands, browser actions and desktop actions use the oma_platform MCP tools. They run on your persistent cloud Linux computer."
      : sandboxIsolated
        ? "All files and shell commands use the oma_platform MCP tools. They run on your isolated cloud Linux sandbox."
        : "Your only tools are the oma_platform MCP tools. This session has no shell and no file tools.";
    const codexOptions: CodexOptions = {
      env: isolated ? computerCodexEnv(process.env, isolatedHome) : curatedCodexEnv(),
      // Escape hatch when the vendored @openai/codex platform binary is
      // unavailable (e.g. its optional dependency failed to download).
      ...(process.env.OMA_CODEX_PATH ? { codexPathOverride: process.env.OMA_CODEX_PATH } : {}),
      config: {
        // Keep the host operator's personal ~/.codex skill catalog out of
        // agent sessions (see the platformNotes rationale above). OMA skills
        // are unaffected — they ride <cwd>/skills + AGENTS.md.
        skills: { enabled: false },
        // The session workdir is the project root: Codex reads AGENTS.md from
        // the git root down, so a workdir inside a checkout (the engine's own
        // repo when SANDBOX_WORKDIR is unset) would load that repo's docs into
        // every agent thread. The session's own <cwd>/AGENTS.md still loads.
        project_root_markers: [],
        ...(isolated ? {
          features: COMPUTER_CODEX_FEATURES,
          forced_login_method: "chatgpt",
          developer_instructions: isSetup
            ? (ctx.systemPrompt || buildSetupPrompt(ctx.agent))
            : toolsNote +
              " Local shell and image tools are disabled; the local process has a read-only sandbox. Do not use local apply_patch." +
              (agentComputer || sandboxIsolated ? " Your workspace is /workspace on the remote computer. " : " ") +
              ctx.systemPrompt,
        } : {}),
        ...(Object.keys(mcpServers).length > 0 ? { mcp_servers: mcpServers } : {}),
      },
    };
    const codex: CodexLike = this.#deps.createCodex
      ? this.#deps.createCodex(codexOptions)
      : new Codex(codexOptions);

    const threadOptions: ThreadOptions = {
      model: codexModelFor(ctx.agent.model),
      modelReasoningEffort: codexReasoningEffort(
        codexModelFor(ctx.agent.model),
        ctx.agent.reasoning_level,
      ),
      workingDirectory: cwd,
      skipGitRepoCheck: true,
      // Headless: no confirmation round-trip on this path; the child is
      // scoped to a per-session workdir by the CLI's own sandbox. Setup is a
      // pure config conversation — no file/shell writes by design.
      approvalPolicy: "never",
      sandboxMode: (isSetup || computer) ? "read-only" : sandboxModeFromEnv(),
      networkAccessEnabled: true,
      // Codex's default web search runs against a cached index — freshly
      // deployed pages come back "not indexed" (observed live with a
      // days-old vercel.app site) and the agent has to hand-fetch via the
      // JS repl. Live mode searches the actual web.
      webSearchMode: isolated ? "disabled" : "live",
    };
    const thread = resumeId
      ? codex.resumeThread(resumeId, threadOptions)
      : codex.startThread(threadOptions);
    let persistedThreadId = storedThreadId;

    // codex item ids ("item_0", "item_1", …) restart every turn, so they'd
    // collide in the durable event log — mint OMA ids and pair tool_use /
    // tool_result through this per-turn map instead.
    const omaIdByItem = new Map<string, string>();
    const omaIdFor = (item: ThreadItem): string => {
      let id = omaIdByItem.get(item.id);
      if (!id) {
        id = generateId();
        omaIdByItem.set(item.id, id);
      }
      return id;
    };
    const toolUseStarted = new Set<string>();
    const broadcastToolUse = (item: ThreadItem, name: string, input: Record<string, unknown>) => {
      if (toolUseStarted.has(item.id)) return;
      toolUseStarted.add(item.id);
      runtime.broadcast({
        type: "agent.tool_use",
        id: omaIdFor(item),
        name,
        input,
      } as SessionEvent);
    };
    const broadcastToolResult = (item: ThreadItem, content: string | ContentBlock[]) => {
      runtime.broadcast({
        type: "agent.tool_result",
        tool_use_id: omaIdFor(item),
        content,
      } as SessionEvent);
    };

    const handleItem = (event: "started" | "updated" | "completed", item: ThreadItem) => {
      switch (item.type) {
        case "agent_message":
          // No token-level deltas from codex exec — the full text arrives on
          // item.completed, so the message lands as one block.
          if (event === "completed" && item.text.trim()) {
            runtime.broadcast({
              type: "agent.message",
              id: omaIdFor(item),
              content: [{ type: "text", text: item.text }],
            } as SessionEvent);
          }
          break;
        case "reasoning":
          if (event === "completed" && item.text.trim()) {
            runtime.broadcast({
              type: "agent.thinking",
              id: omaIdFor(item),
              text: item.text,
            } as SessionEvent);
          }
          break;
        case "command_execution":
          broadcastToolUse(item, "shell", { command: item.command });
          if (event === "completed") {
            const exit = item.exit_code !== undefined ? item.exit_code : "unknown";
            broadcastToolResult(
              item,
              (item.aggregated_output || "(no output)") +
                (item.status === "failed" || (typeof exit === "number" && exit !== 0)
                  ? `\n[exit code ${exit}]`
                  : ""),
            );
          }
          break;
        case "mcp_tool_call":
          // G20: a bridged session's bridge logged this call itself
          // (platform-shaped, under one id); an ask call's placeholder
          // result must never be logged.
          if (bridgedWork && item.server === BRIDGE_SERVER) break;
          broadcastToolUse(item, `mcp__${item.server}__${item.tool}`, {
            arguments: item.arguments ?? {},
          });
          if (event === "completed") broadcastToolResult(item, contentOfMcpResult(item));
          break;
        case "file_change":
          if (event === "completed") {
            broadcastToolUse(item, "apply_patch", { changes: item.changes });
            broadcastToolResult(
              item,
              `${item.status}: ${item.changes.map((c) => `${c.kind} ${c.path}`).join(", ")}`,
            );
          }
          break;
        case "web_search":
          if (event === "completed") {
            broadcastToolUse(item, "web_search", { query: item.query });
            // Codex feeds search results straight into the model's context
            // and never exposes them on the item — say so instead of a bare
            // "completed" that reads like the search returned nothing.
            broadcastToolResult(item, "results returned to the model (codex does not expose them)");
          }
          break;
        case "error":
          runtime.broadcast({
            type: "session.warning",
            source: "codex",
            message: item.message,
          } as SessionEvent);
          break;
        case "todo_list":
          break; // internal plan bookkeeping — not part of the OMA transcript
      }
    };

      const { events: stream } = await thread.runStreamed(prompt, {
        signal: runtime.abortSignal,
      });
      for await (const event of stream) {
        switch (event.type) {
          case "thread.started": {
            const threadId = event.thread_id;
            codexThreads.set(sessionId, threadId);
            if (isolated) await writeFile(threadIdPath, threadId, { mode: 0o600 });
            // Kept with the session (G9), so a restarted engine resumes it.
            if (threadId !== persistedThreadId && VENDOR_THREAD_ID.test(threadId) && durableThreadIds) {
              persistedThreadId = threadId;
              await this.#deps
                .patchSessionMetadata!(tenantId, sessionId, {
                  [VENDOR_SESSION_KEY]: { harness: VENDOR_HARNESS, session_id: threadId },
                })
                .catch(() => {});
            }
            break;
          }
          case "item.started":
            turnStarted = true;
            handleItem("started", event.item);
            break;
          case "item.updated":
            turnStarted = true;
            handleItem("updated", event.item);
            break;
          case "item.completed":
            turnStarted = true;
            handleItem("completed", event.item);
            break;
          case "turn.failed":
            throw new Error(`codex-sdk turn failed: ${event.error.message}`);
          case "error":
            throw new Error(`codex-sdk stream error: ${event.message}`);
          case "turn.completed": {
            const dep = this.#deps.recordUsage;
            if (dep && event.usage) {
              const us = event.usage;
              void Promise.resolve(
                dep(tenantId, sessionId, ctx.agent.id, {
                  model: threadOptions.model ?? "codex-default",
                  usage: {
                    input_tokens: Math.max(0, us.input_tokens - us.cached_input_tokens),
                    cached_input_tokens: us.cached_input_tokens,
                    cache_write_input_tokens: us.cache_write_input_tokens,
                    output_tokens: us.output_tokens,
                    reasoning_tokens: us.reasoning_output_tokens,
                  },
                }),
              ).catch(() => {});
            }
            break;
          }
          case "turn.started":
            turnStarted = true;
            break;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (resumeId && !turnStarted && UNKNOWN_THREAD.test(message) && !runtime.abortSignal?.aborted) {
        // The stored thread is gone (G9): start a fresh one from the log.
        resumeFailed = true;
      } else {
        // G12 (flagged, heuristic): a plan usage limit becomes the same
        // warning Claude's rate_limit_event gives, ahead of the error.
        const limit = codexUsageLimitWarningsEnabled() ? classifyCodexUsageLimit(message) : null;
        if (limit) {
          const resetIso = limit.resetsAt !== undefined ? new Date(limit.resetsAt * 1000).toISOString() : undefined;
          runtime.broadcast({
            type: "session.warning",
            source: "rate_limit",
            message: `ChatGPT plan usage limit reached${resetIso ? `; it resets at ${resetIso}` : ""}.`,
            details: {
              harness: VENDOR_HARNESS,
              status: limit.status,
              rateLimitType: limit.rateLimitType,
              ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
              classifier: "heuristic",
            },
          } as SessionEvent);
        }
        runtime.broadcast({ type: "session.error", error: message } as SessionEvent);
        throw err;
      }
    } finally {
      // No new bridged call from here on. One still running (the turn failed
      // or was stopped under it) is cancelled and given a moment to stop
      // before the bridge goes, so it cannot outlive the turn.
      acceptingCalls = false;
      if (outstandingCalls.size > 0) {
        turnAbort.abort();
        await Promise.race([
          Promise.allSettled([...outstandingCalls]),
          new Promise((resolve) => setTimeout(resolve, TOOL_DRAIN_MS)),
        ]);
      }
      if (bridge) await bridge.close().catch(() => {});
      runtime.abortSignal?.removeEventListener("abort", onParentAbort);
    }

    if (resumeFailed) {
      codexThreads.delete(sessionId);
      await writeFile(threadIdPath, "", { mode: 0o600 }).catch(() => {});
      if (storedThreadId && this.#deps.patchSessionMetadata) {
        await this.#deps.patchSessionMetadata(tenantId, sessionId, { [VENDOR_SESSION_KEY]: null }).catch(() => {});
      }
      runtime.broadcast({
        type: "session.warning",
        source: "vendor_session",
        message: "Codex's saved thread could not be resumed; continuing from the session log.",
      } as SessionEvent);
      return this.run(ctx, { noResume: true });
    }

    // Turn finished cleanly (the catch above re-throws) — sync any memory
    // edits back to their stores. Best-effort: a write-back failure must not
    // fail the turn the agent already completed.
    if (!computer && !isSetup && this.#deps.memory && ctx.tenant_id) {
      await writeBackMemory(this.#deps.memory, ctx.tenant_id, sessionId, cwd, materializedMemory)
        .then(({ saved, conflicts }) => {
          if (saved > 0 || conflicts.length > 0) {
            runtime.broadcast?.({
              type: "session.warning",
              source: "memory",
              message:
                `memory sync: ${saved} file(s) saved` +
                (conflicts.length > 0
                  ? `; ${conflicts.length} kept remote copy on conflict (${conflicts.slice(0, 3).join(", ")}${conflicts.length > 3 ? "…" : ""})`
                  : ""),
            } as SessionEvent);
          }
        })
        .catch(() => {});
    }
  }
}
