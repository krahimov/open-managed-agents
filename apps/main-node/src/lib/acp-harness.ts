/**
 * AcpHarness — `harness: "acp"`: an ACP agent (Gemini CLI) is the model loop
 * and nothing else; every tool is an engine tool. Aurra V3 design §4, G14.
 *
 * Off unless the operator sets BOTH `OMA_ENABLE_ACP=1` and
 * `OMA_ACP_ALLOWED_AGENTS` (comma-separated `tenant_id/agent_id`, or
 * `tenant_id/*`). Unset allowlist = nobody: unlike the Claude engine there
 * is no unrestricted mode.
 *
 * Which ACP agent: `agent.acp_agent` (the `_oma.acp_agent` wire key, once
 * plumbed), else `agent.metadata.acp_agent`, else "gemini". Only "gemini"
 * runs today; "antigravity" waits for Google's written terms (D10/G16).
 *
 * What the child gets (spike 2026-12-11, Gemini CLI 0.25.0, see the report
 * in the PR): Gemini CLI's built-in tools are switched off by its own
 * settings (`tools.core: []` registers none; `tools.exclude` names them
 * too), in a per-agent GEMINI_CLI_HOME (= HOME) that holds only the settings
 * we write, so no user settings, MCP servers, extensions, hooks, skills or
 * GEMINI.md reach it. Its only tools are the session's own, served over the
 * loopback MCP bridge (`startMcpHttpBridge`, passed as an ACP
 * `mcpServers: [{ type: "http" }]` entry); they run in the session's
 * sandbox, policy-checked, and the bridge logs each call DefaultHarness-shaped.
 *
 * Fail closed, twice over:
 *   1. Permission requests: Gemini asks before running some built-ins
 *      (shell, edits). Anything that is not one of our MCP tools is refused
 *      (`reject_once`). Read-only built-ins (read_file, glob, …) do NOT ask
 *      in ACP mode, which is why (2) exists.
 *   2. Model guard: the child talks to the Gemini API only through a
 *      loopback proxy (GOOGLE_GEMINI_BASE_URL). The proxy refuses any model
 *      request that declares a tool this session does not serve, before it
 *      leaves the machine — so if a Gemini CLI update brings a built-in
 *      back, the model never sees it and the turn stops. The proxy also
 *      holds the API key: the child gets a per-child stand-in key, never the
 *      real one, and the proxy reads token usage off the responses.
 *
 * The child's environment is built from an allowlist (acpChildEnv): no
 * ambient vendor key (ANTHROPIC_*, OPENAI_*, GEMINI_API_KEY, GOOGLE_*,
 * CLAUDE_CODE_OAUTH_TOKEN …), no database URL, no platform secret.
 *
 * One warm child per session: the Gemini CLI process (and its in-memory
 * conversation) stays up between turns, idles out after OMA_ACP_IDLE_MS.
 * A new child resumes the stored ACP session (`_oma_vendor_session`) with
 * `session/load` where the agent supports it (Gemini CLI 0.25 does not);
 * otherwise, or when the load fails, its first turn is seeded with the
 * transcript digest of the session log (G9).
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { asSchema } from "ai";
import type { ContentBlock as McpContentBlock } from "@modelcontextprotocol/sdk/types.js";
import {
  AcpRuntimeImpl,
  type AcpSession,
  type AgentSpec,
  type PermissionDecision,
  type PermissionRequest,
  type Spawner,
} from "@open-managed-agents/acp-runtime";
import { NodeSpawner } from "@open-managed-agents/acp-runtime/node-spawner";
import type { HarnessContext } from "@open-managed-agents/agent/harness/interface";
import { toolCallEvents, toolResultEvents } from "@open-managed-agents/agent/harness/default-loop";
import type { SessionEvent } from "@open-managed-agents/api-types";
import { evaluatePolicy, generateId } from "@open-managed-agents/shared";
import { classifyTool, idempotencyKeyFor } from "@open-managed-agents/session-runtime/tool-classification";
import { AcpTranslator } from "./acp-translate.js";
import { startMcpHttpBridge, type BridgeTool, type McpHttpBridge } from "./mcp-http-bridge.js";
import {
  APPROVAL_PENDING_REFUSAL,
  APPROVAL_PLACEHOLDER,
  DeferredApprovals,
  approvalOutcomePrompt,
  approvalOutcomes,
  deferredApprovalsEnabled,
} from "./deferred-approvals.js";
import { buildTranscriptDigest } from "./transcript-digest.js";
import { parseEngineAllowlist, type EngineApprovals } from "./engine-allowlist.js";
import { sandboxIsolationRequired } from "./sandbox-isolation.js";
import { inlineSkillsBlock } from "./claude-agent-sdk-harness.js";
import { bridgeServedTools } from "./bridged-tools.js";

type EnvLike = Record<string, string | undefined>;

export const ACP_HARNESS = "acp";
/** ACP agents this harness can run. */
export const ACP_AGENTS = ["gemini", "antigravity"] as const;
export type AcpAgentKind = (typeof ACP_AGENTS)[number];
/** The MCP server the session's tools ride under. */
export const ACP_TOOLS_SERVER = "oma";
/** Session metadata key holding the vendor's session id (G9), shared with the SDK harnesses. */
export const VENDOR_SESSION_KEY = "_oma_vendor_session";
const VENDOR_SESSION_ID = /^[A-Za-z0-9_.:-]{6,200}$/;
/** A model id Gemini CLI may be given (also what the model guard's path accepts). */
const GEMINI_MODEL_ID = /^gemini-[A-Za-z0-9_.-]+$/;
/** Shell and file tools: on a sandbox that is not isolated they act on this host (D3).
 *  The one list lives in bridged-tools.ts, shared by every SDK harness. */
export { HOST_REACHING_TOOLS } from "./bridged-tools.js";
export const GEMINI_API_UPSTREAM = "https://generativelanguage.googleapis.com";

// ── Operator gate ─────────────────────────────────────────────────────────

/** OMA_ENABLE_ACP=1 AND an allowlist is set (an unset allowlist approves nobody). */
export function acpEnabled(env: EnvLike = process.env): boolean {
  return env.OMA_ENABLE_ACP === "1" && env.OMA_ACP_ALLOWED_AGENTS !== undefined;
}

/** What OMA_ACP_ALLOWED_AGENTS grants one workspace (for server_features). */
export function acpApprovals(env: EnvLike, tenantId: string | undefined): EngineApprovals {
  const entries = parseEngineAllowlist(env.OMA_ACP_ALLOWED_AGENTS) ?? [];
  const mine = tenantId ? entries.filter((e) => e.tenant === tenantId) : [];
  return {
    all: mine.some((e) => e.agent === "*"),
    agents: [...new Set(mine.filter((e) => e.agent !== "*").map((e) => e.agent))],
  };
}

export function acpAllowed(env: EnvLike, tenantId: string | undefined, agentId: string | undefined): boolean {
  if (!acpEnabled(env)) return false;
  if (!tenantId || !agentId || agentId === "*") return false;
  const approvals = acpApprovals(env, tenantId);
  return approvals.all || approvals.agents.includes(agentId);
}

/** The ACP agent an agent config names; "gemini" when it names none. */
export function acpAgentOf(agent: { acp_agent?: unknown; metadata?: Record<string, unknown> | null }): string {
  const raw = agent.acp_agent ?? agent.metadata?.acp_agent;
  return typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : "gemini";
}

// ── Child environment ─────────────────────────────────────────────────────

/** The only variables a child inherits from this process. */
const INHERITED_ENV = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"];

/**
 * The child's whole environment: an allowlist of this process's variables
 * plus `extra`. Nothing else is inherited — not a vendor key, a database
 * URL or a platform secret — whatever this process holds.
 */
export function acpChildEnv(base: EnvLike, extra: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of INHERITED_ENV) if (base[key]) out[key] = base[key]!;
  return { ...out, ...extra };
}

// ── Gemini CLI ────────────────────────────────────────────────────────────

/** Gemini CLI 0.25 built-ins (tool names), excluded by name on top of `tools.core: []`. */
export const GEMINI_BUILTIN_TOOLS = [
  "list_directory", "read_file", "read_many_files", "search_file_content", "glob", "replace", "write_file",
  "web_fetch", "run_shell_command", "save_memory", "google_web_search", "write_todos", "activate_skill",
  "delegate_to_agent", "codebase_investigator", "cli_help",
] as const;

/**
 * settings.json for an isolated Gemini CLI home: no built-ins, no telemetry,
 * nothing from disk. `served`: the session's own tool names as Gemini sees
 * them — `tools.exclude` also matches MCP tools, so a built-in name the
 * session serves itself (web_fetch, glob) is not excluded by name; `core: []`
 * keeps the built-in off and the model guard checks what is declared.
 */
export function geminiSettings(opts: { model?: string; serverName?: string; served?: ReadonlySet<string> } = {}): Record<string, unknown> {
  return {
    security: { auth: { selectedType: "gemini-api-key" }, folderTrust: { enabled: false } },
    tools: { core: [], exclude: GEMINI_BUILTIN_TOOLS.filter((name) => !opts.served?.has(name)) },
    mcp: { allowed: [opts.serverName ?? ACP_TOOLS_SERVER] },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
    general: { disableAutoUpdate: true, disableUpdateNag: true, checkpointing: { enabled: false } },
    // No GEMINI.md (or any context file) is ever loaded.
    context: { fileName: ["OMA-NO-CONTEXT-FILE.md"], discoveryMaxDirs: 1, loadMemoryFromIncludeDirectories: false },
    experimental: {
      enableAgents: false,
      skills: false,
      codebaseInvestigatorSettings: { enabled: false },
      cliHelpAgentSettings: { enabled: false },
    },
    useWriteTodos: false,
    hooks: { enabled: false },
    ...(opts.model ? { model: { name: opts.model } } : {}),
  };
}

/** Gemini's name for an MCP tool (gemini-cli-core generateValidName). */
export function geminiToolName(name: string): string {
  let valid = name.replace(/[^a-zA-Z0-9_.-]/g, "_");
  if (valid.length > 63) valid = valid.slice(0, 28) + "___" + valid.slice(-32);
  return valid;
}

const acpArgsCache = new Map<string, Promise<string[]>>();

/**
 * The ACP flag of the installed Gemini CLI: `--acp` on current releases,
 * `--experimental-acp` before the rename (0.25 on the dev Mac). Read from
 * `--help`, with an empty environment, once per binary.
 */
export function geminiAcpArgs(command: string, env: EnvLike = process.env): Promise<string[]> {
  let cached = acpArgsCache.get(command);
  if (!cached) {
    cached = new Promise<string[]>((resolve, reject) => {
      const child = spawn(command, ["--help"], {
        env: acpChildEnv(env, { HOME: env.TMPDIR ?? "/tmp", GEMINI_CLI_NO_RELAUNCH: "true" }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", () => {});
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", () => {
        clearTimeout(timer);
        if (/(^|\s)--acp\b/m.test(out)) resolve(["--acp"]);
        else if (/--experimental-acp\b/.test(out)) resolve(["--experimental-acp"]);
        else reject(new Error(`${command} has no ACP mode (no --acp or --experimental-acp in its --help)`));
      });
    });
    cached.catch(() => acpArgsCache.delete(command));
    acpArgsCache.set(command, cached);
  }
  return cached;
}

// ── Model guard ───────────────────────────────────────────────────────────

const GEMINI_API_PATH = /^\/v1(?:beta|alpha)?\/models\/([A-Za-z0-9_.-]+):(generateContent|streamGenerateContent|countTokens)$/;
const MAX_MODEL_REQUEST_BYTES = 32 * 1024 * 1024;

export interface ModelUsage {
  model: string;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
}

export interface GeminiGuard {
  /** GOOGLE_GEMINI_BASE_URL for the child. */
  url: string;
  /** The stand-in key the child sends (GEMINI_API_KEY). Not a Google key. */
  childKey: string;
  close(): Promise<void>;
}

/** The function declarations in a Gemini request's `tools`, and any non-function tool. */
export function declaredTools(body: unknown): { functions: string[]; declarations: Array<{ name: string; description?: unknown }>; other: string[] } {
  const functions: string[] = [];
  const declarations: Array<{ name: string; description?: unknown }> = [];
  const other: string[] = [];
  const tools = (body as { tools?: unknown })?.tools;
  if (tools === undefined || tools === null) return { functions, declarations, other };
  if (!Array.isArray(tools)) return { functions, declarations, other: ["(malformed tools)"] };
  for (const t of tools) {
    if (!t || typeof t !== "object") {
      other.push("(malformed tool)");
      continue;
    }
    for (const [key, value] of Object.entries(t as Record<string, unknown>)) {
      if (key === "functionDeclarations" && Array.isArray(value)) {
        for (const d of value) {
          const name = typeof (d as { name?: unknown })?.name === "string" ? (d as { name: string }).name : "(unnamed)";
          functions.push(name);
          declarations.push({ name, description: (d as { description?: unknown })?.description });
        }
      } else {
        other.push(key);
      }
    }
  }
  return { functions, declarations, other };
}

/**
 * Loopback proxy between the child and the Gemini API (see file header).
 * Accepts only the child's stand-in key and the model endpoints; refuses a
 * request that declares any tool `allowed` rejects; forwards the rest with
 * the real key and streams the response back.
 */
export async function startGeminiGuard(opts: {
  apiKey: string;
  /** Is this declaration one of the session's own tools? Gemini passes an MCP
   *  tool's description through unchanged, so name AND description must
   *  match: a built-in that shares a served tool's name (web_fetch, glob)
   *  still fails. */
  allowed: (geminiName: string, description: unknown) => boolean;
  onViolation: (names: string[]) => void;
  onUsage?: (usage: ModelUsage) => void;
  upstream?: string;
  fetchImpl?: typeof fetch;
}): Promise<GeminiGuard> {
  const childKey = `oma-acp-${randomBytes(18).toString("hex")}`;
  const upstream = (opts.upstream ?? GEMINI_API_UPSTREAM).replace(/\/+$/, "");
  const doFetch = opts.fetchImpl ?? fetch;
  const reply = (res: http.ServerResponse, status: number, message: string) => {
    if (res.headersSent) return void res.end();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: status, message, status: status === 400 ? "FAILED_PRECONDITION" : "PERMISSION_DENIED" } }));
  };
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://guard");
      const sentKey = req.headers["x-goog-api-key"] ?? url.searchParams.get("key");
      if (sentKey !== childKey) return reply(res, 401, "unauthorized");
      const match = GEMINI_API_PATH.exec(url.pathname);
      if (req.method !== "POST" || !match) return reply(res, 403, "This endpoint is not available to this session.");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_MODEL_REQUEST_BYTES) return reply(res, 413, "request too large");
        chunks.push(c as Buffer);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return reply(res, 400, "malformed request");
      }
      const { declarations, other } = declaredTools(body);
      const foreign = [...other, ...declarations.filter((d) => !opts.allowed(d.name, d.description)).map((d) => d.name)];
      if (foreign.length > 0) {
        opts.onViolation(foreign);
        return reply(
          res,
          400,
          `Refused by the engine: tools outside this session's own (${foreign.slice(0, 5).join(", ")}). Nothing was sent to the model.`,
        );
      }
      url.searchParams.delete("key");
      const upstreamRes = await doFetch(`${upstream}${url.pathname}${url.search}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": opts.apiKey,
          ...(typeof req.headers["x-goog-api-client"] === "string" ? { "x-goog-api-client": req.headers["x-goog-api-client"] } : {}),
          ...(typeof req.headers["user-agent"] === "string" ? { "user-agent": req.headers["user-agent"] } : {}),
        },
        body: raw,
      });
      res.writeHead(upstreamRes.status, {
        "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
      });
      let usage: Record<string, unknown> | null = null;
      let tail = "";
      const decoder = new TextDecoder();
      const take = (text: string) => {
        // Every SSE `data:` line (or the whole JSON body) may carry usageMetadata; the last wins.
        for (const line of text.split("\n")) {
          const json = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
          if (!json.startsWith("{")) continue;
          try {
            const u = (JSON.parse(json) as { usageMetadata?: Record<string, unknown> }).usageMetadata;
            if (u) usage = u;
          } catch {
            /* partial line */
          }
        }
      };
      if (upstreamRes.body) {
        const reader = upstreamRes.body.getReader();
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          res.write(value);
          tail += decoder.decode(value, { stream: true });
          const nl = tail.lastIndexOf("\n");
          if (nl >= 0) {
            take(tail.slice(0, nl));
            tail = tail.slice(nl + 1);
          }
          if (tail.length > 4 * 1024 * 1024) tail = "";
        }
      }
      take(tail);
      res.end();
      const u = usage as Record<string, unknown> | null;
      if (u && opts.onUsage && match[2] !== "countTokens") {
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
        const prompt = num(u.promptTokenCount);
        const cached = num(u.cachedContentTokenCount);
        const thoughts = num(u.thoughtsTokenCount);
        opts.onUsage({
          model: match[1],
          input_tokens: Math.max(0, prompt - cached),
          cached_input_tokens: cached,
          output_tokens: num(u.candidatesTokenCount) + thoughts,
          reasoning_tokens: thoughts,
        });
      }
    })().catch(() => reply(res, 502, "upstream error"));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    childKey,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

// ── Served tools ──────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyTool = { description?: string; inputSchema?: any; parameters?: any; execute?: any; needsApproval?: any; toModelOutput?: any };

interface ServedTool {
  name: string;
  description: string;
  jsonSchema: Record<string, unknown>;
  /** run: executes on the session's sandbox; ask: recorded for the user's approval (G5). */
  kind: "run" | "ask";
  validate: (input: unknown) => Promise<{ success: true; value: unknown } | { success: false; error: unknown }>;
  tool: AnyTool;
}

/**
 * The session's tools as this harness serves them. Ask-gated tools (no
 * `execute`, or `needsApproval`) are served only with deferred approvals
 * on; client-side custom tools never are; on a sandbox that is not isolated
 * the shell and file tools are left out and web_fetch is served only in its
 * sandbox-free form (D3, P1: bridged-tools.ts).
 */
export async function servedTools(
  tools: Record<string, AnyTool> | undefined,
  opts: { agentTools?: ReadonlyArray<unknown>; isolatedSandbox: boolean; approvals: boolean },
): Promise<ServedTool[]> {
  const custom = new Set(
    (opts.agentTools ?? [])
      .filter((t): t is { type: string; name: string } => !!t && typeof t === "object" && (t as any).type === "custom" && typeof (t as any).name === "string")
      .map((t) => t.name),
  );
  const out: ServedTool[] = [];
  // Not isolated: no shell or file tool, nothing else that reaches the
  // sandbox (bridged-tools.ts, the one list for every SDK harness).
  for (const [name, t] of Object.entries(bridgeServedTools(tools, opts.isolatedSandbox))) {
    if (!t || typeof t !== "object" || custom.has(name)) continue;
    const runs = typeof t.execute === "function" && !t.needsApproval;
    if (!runs && !opts.approvals) continue;
    const schema = t.inputSchema ?? t.parameters;
    if (!schema) continue;
    const parsed = asSchema(schema);
    out.push({
      name,
      description: t.description ?? name,
      jsonSchema: (await parsed.jsonSchema) as Record<string, unknown>,
      kind: runs ? "run" : "ask",
      validate: async (input) => {
        if (!parsed.validate) return { success: true, value: input };
        const r = await parsed.validate(input);
        return r.success ? { success: true, value: r.value } : { success: false, error: r.error };
      },
      tool: t,
    });
  }
  return out;
}

/** A tool's model-facing output as MCP content (images kept). */
async function mcpContentOf(t: AnyTool, toolCallId: string, input: unknown, output: unknown): Promise<McpContentBlock[]> {
  const result = t.toModelOutput ? await t.toModelOutput({ toolCallId, input, output }) : null;
  if (result?.type === "content" && Array.isArray(result.value)) {
    return result.value.map((part: { type: string; text?: string; data?: string; mediaType?: string }) => {
      if (part.type === "image-data" && part.data && part.mediaType) return { type: "image", data: part.data, mimeType: part.mediaType };
      if (part.type === "text") return { type: "text", text: part.text ?? "" };
      return { type: "text", text: "Unsupported non-image attachment; use the file tools to read its content." };
    }) as McpContentBlock[];
  }
  const text =
    result?.type === "text" && typeof result.value === "string"
      ? result.value
      : typeof output === "string"
        ? output
        : (JSON.stringify(output) ?? "(no output)");
  return [{ type: "text", text }];
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ── Warm children ─────────────────────────────────────────────────────────

interface TurnState {
  ctx: HarnessContext;
  sessionId: string;
  tenantId: string;
  tools: Map<string, ServedTool>;
  translator: AcpTranslator;
  approvals: DeferredApprovals;
  abort: AbortController;
  accepting: boolean;
  outstanding: Set<Promise<unknown>>;
  builtinRefusals: string[];
  write: (e: SessionEvent) => Promise<void> | void;
}

interface WarmChild {
  key: string;
  fingerprint: string;
  acpAgent: string;
  session: AcpSession;
  bridge: McpHttpBridge;
  guard: GeminiGuard;
  /** Gemini names of the served tools → platform name. */
  geminiNames: Map<string, string>;
  turn: TurnState | null;
  violation: string[] | null;
  lastUsed: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** First turn of this child: seed it unless the ACP session was loaded. */
  fresh: boolean;
  /** A stored vendor session the child tried and failed to load. */
  loadFailed: boolean;
}

const children = new Map<string, WarmChild>();

async function disposeChild(child: WarmChild): Promise<void> {
  if (children.get(child.key) === child) children.delete(child.key);
  if (child.idleTimer) clearTimeout(child.idleTimer);
  await child.session.dispose().catch(() => {});
  await child.bridge.close().catch(() => {});
  await child.guard.close().catch(() => {});
}

/** Kill every warm child (engine shutdown, tests). */
export async function disposeAcpChildren(): Promise<void> {
  await Promise.all([...children.values()].map((c) => disposeChild(c)));
}

/** Test seam: how many warm children are up. */
export function acpChildCount(): number {
  return children.size;
}

let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // A child must not outlive the engine.
  process.once("exit", () => {
    for (const c of children.values()) void c.session.dispose();
  });
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const safeSegment = (s: string) => `${s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64)}-${sha(s).slice(0, 8)}`;

export interface AcpCredential {
  apiKey: string;
  /** The model id Gemini CLI sends; else the agent's model when it is a `gemini-*` id. */
  model?: string;
}

export interface AcpHarnessDeps {
  /**
   * The engine's Gemini API key for this agent (an engine vault or a model
   * card). A card may also name the model it sends (`model`, e.g. the card's
   * `model` for a handle like "gemini-fast"). Without one, OMA_ACP_GEMINI_API_KEY.
   */
  resolveCredential?: (
    tenantId: string,
    agent: { id: string; model?: unknown },
    acpAgent: string,
  ) => Promise<AcpCredential | string | null>;
  readSessionMetadata?: (tenantId: string, sessionId: string) => Promise<Record<string, unknown> | null>;
  patchSessionMetadata?: (tenantId: string, sessionId: string, patch: Record<string, unknown>) => Promise<void>;
  resolveSkills?: (
    tenantId: string,
    refs: Array<{ skill_id: string; type: string }> | undefined,
  ) => Promise<Array<{ name: string; content: string }>>;
  recordUsage?: (
    tenantId: string,
    sessionId: string,
    agentId: string,
    u: { model: string; usage: { input_tokens: number; cached_input_tokens: number; output_tokens: number; reasoning_tokens: number } },
  ) => Promise<void> | void;
  /** Test seams. */
  spawner?: Spawner;
  /** Replaces the Gemini CLI command and its ACP flag (e.g. a mock agent). */
  agentCommand?: (acpAgent: string) => Promise<{ command: string; args: string[] }> | { command: string; args: string[] };
  /** Where the model guard forwards (default: the Gemini API). */
  modelUpstream?: string;
  env?: EnvLike;
}

const SANDBOX_NOTE =
  `All of your tools are the tools of the "${ACP_TOOLS_SERVER}" MCP server. Shell commands, files and the browser ` +
  "run on your cloud sandbox, not on the machine running this conversation; paths are the sandbox's. " +
  "You have no other tools.";

export class AcpHarness {
  #deps: AcpHarnessDeps;

  constructor(deps: AcpHarnessDeps = {}) {
    this.#deps = deps;
  }

  get #env(): EnvLike {
    return this.#deps.env ?? process.env;
  }

  async run(ctx: HarnessContext): Promise<void> {
    const runtime = ctx.runtime;
    const env = this.#env;
    const sessionId = ctx.session_id ?? "unknown-session";
    const tenantId = ctx.tenant_id ?? "default";
    const agentId = ctx.agent.id ?? "";
    const fail = (message: string): never => {
      runtime.broadcast({ type: "session.error", error: message } as SessionEvent);
      throw new Error(message);
    };

    if (!acpEnabled(env)) {
      fail(
        "This server has the ACP engine switched off. Choose another engine in the agent's settings. " +
          "(An operator enables it with OMA_ENABLE_ACP=1 and OMA_ACP_ALLOWED_AGENTS.)",
      );
    }
    if (!acpAllowed(env, tenantId, agentId)) {
      fail("This agent is not approved for the ACP engine on this server.");
    }
    const acpAgent = acpAgentOf(ctx.agent as { acp_agent?: unknown; metadata?: Record<string, unknown> });
    if (acpAgent === "antigravity") {
      fail("Antigravity is not available to bots: it waits for Google's written terms and runs only for tasks you start.");
    }
    if (acpAgent !== "gemini") fail(`Unknown ACP agent "${acpAgent}".`);

    const isolatedSandbox = sandboxIsolationRequired(env) || typeof runtime.sandbox?.sandboxCapabilities === "function";
    if (sandboxIsolationRequired(env) && typeof runtime.sandbox?.exec !== "function") {
      fail(
        "OMA_REQUIRE_ISOLATED_SANDBOX=1: this session has no isolated sandbox for the agent's tools, " +
          "and the ACP engine never runs them on this host. Give the agent a cloud environment.",
      );
    }

    let resolved: AcpCredential | string | null = null;
    try {
      resolved = (await this.#deps.resolveCredential?.(tenantId, { id: agentId, model: ctx.agent.model }, acpAgent)) ?? null;
    } catch (err) {
      fail(`The Gemini API key for this agent could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
    const credential: AcpCredential | null =
      typeof resolved === "string" ? { apiKey: resolved } : resolved?.apiKey ? resolved : null;
    const apiKey = credential?.apiKey || env.OMA_ACP_GEMINI_API_KEY || null;
    if (!apiKey) fail("No Gemini API key for this agent. Add one to use Gemini.");

    const meta = await this.#deps.readSessionMetadata?.(tenantId, sessionId).catch(() => null);
    const stored = storedAcpSession(meta, acpAgent);
    const durableIds = !!this.#deps.readSessionMetadata && !!this.#deps.patchSessionMetadata;

    // Tools for this turn.
    const tools = await servedTools(ctx.tools as Record<string, AnyTool>, {
      agentTools: ctx.agent.tools as unknown[] | undefined,
      isolatedSandbox,
      approvals: deferredApprovalsEnabled(env),
    });
    const geminiNames = new Map<string, string>();
    for (const t of tools) {
      const g = geminiToolName(t.name);
      const twin = geminiNames.get(g);
      if (twin !== undefined) fail(`Two of this agent's tools, "${twin}" and "${t.name}", have the same name in Gemini CLI. Rename or remove one.`);
      geminiNames.set(g, t.name);
    }

    let systemPrompt = [ctx.systemPrompt, SANDBOX_NOTE].filter(Boolean).join("\n\n");
    if (env.OMA_DEFAULT_LOAD_SKILLS === "1" && this.#deps.resolveSkills && (ctx.agent.skills?.length ?? 0) > 0) {
      try {
        const block = inlineSkillsBlock(await this.#deps.resolveSkills(tenantId, ctx.agent.skills));
        if (block) systemPrompt += `\n\n${block}`;
      } catch (err) {
        runtime.broadcast({
          type: "session.warning",
          source: "skills",
          message: `Attached skills could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
        } as SessionEvent);
      }
    }

    const modelId = credential?.model ?? (typeof ctx.agent.model === "string" ? ctx.agent.model : ctx.agent.model?.id);
    const model = typeof modelId === "string" && GEMINI_MODEL_ID.test(modelId) ? modelId : undefined;
    const fingerprint = sha(
      JSON.stringify({
        acpAgent,
        model,
        system: sha(systemPrompt),
        key: sha(apiKey!),
        tools: tools.map((t) => [t.name, t.kind, t.description, t.jsonSchema]),
      }),
    );

    const key = `${tenantId}/${sessionId}`;
    let child = children.get(key);
    // A child is reused only if nothing about it changed and, where the
    // session's metadata is the authority, it is still the session's
    // conversation (another engine's turn in between clears or replaces it).
    if (
      child &&
      (child.fingerprint !== fingerprint ||
        !child.session.isAlive() ||
        child.violation !== null ||
        (durableIds && stored !== child.session.acpSessionId))
    ) {
      await disposeChild(child);
      child = undefined;
    }
    if (child?.turn) fail("This session already has a turn running on the ACP engine.");
    if (!child) {
      child = await this.#startChild({
        key, fingerprint, acpAgent, tenantId, agentId, sessionId, apiKey: apiKey!, model, systemPrompt, tools,
        geminiNames, resumeId: stored, ctx,
      }).catch((err) => fail(`The ACP engine could not start: ${err instanceof Error ? err.message : String(err)}`));
      if (child.session.acpSessionId !== stored && this.#deps.patchSessionMetadata) {
        await this.#deps
          .patchSessionMetadata(tenantId, sessionId, {
            [VENDOR_SESSION_KEY]: { harness: ACP_HARNESS, acp_agent: acpAgent, session_id: child.session.acpSessionId },
          })
          .catch(() => {});
      }
    }
    if (child.idleTimer) clearTimeout(child.idleTimer);

    // The prompt: a transcript digest for a child without the conversation,
    // what came of pending approvals (G5), then the user's message.
    const events = turnEvents(runtime);
    const outcomes = approvalOutcomes(events);
    const seed = child.fresh && !child.session.resumed;
    const digest = seed
      ? buildTranscriptDigest(events, { excludeIds: [(ctx.userMessage as { id?: string } | undefined)?.id] })
      : null;
    if (child.fresh && child.loadFailed) {
      runtime.broadcast({
        type: "session.warning",
        source: "vendor_session",
        message: "Gemini CLI's saved conversation could not be resumed; continuing from the session log.",
      } as SessionEvent);
    }
    child.fresh = false;
    const userText = (ctx.userMessage?.content ?? [])
      .map((b) => (b.type === "text" ? b.text : ""))
      .filter(Boolean)
      .join("\n\n");
    const prompt = [
      digest,
      outcomes.length > 0 ? approvalOutcomePrompt(outcomes) : null,
      userText || (outcomes.length > 0 ? "Continue the task with this information." : "(empty message)"),
    ]
      .filter(Boolean)
      .join("\n\n");

    const abort = new AbortController();
    const onParentAbort = () => abort.abort();
    if (runtime.abortSignal?.aborted) abort.abort();
    else runtime.abortSignal?.addEventListener("abort", onParentAbort, { once: true });
    const translator = new AcpTranslator(runtime, { bridgedTools: true });
    const turn: TurnState = {
      ctx,
      sessionId,
      tenantId,
      tools: new Map(tools.map((t) => [t.name, t])),
      translator,
      approvals: new DeferredApprovals({ broadcast: (e) => runtime.broadcast(e), pending: runtime.pendingConfirmations }),
      abort,
      accepting: true,
      outstanding: new Set(),
      builtinRefusals: [],
      write: runtime.persist ? (e) => runtime.persist!(e) : (e) => runtime.broadcast(e),
    };
    child.turn = turn;

    let stopReason: string | undefined;
    let promptError: string | null = null;
    let consumeError: unknown = null;
    try {
      for await (const ev of child.session.prompt(prompt, { abortSignal: abort.signal })) {
        const e = ev as { type?: string; update?: unknown; stopReason?: string; error?: string };
        if (e?.update) {
          // Not awaited: the update joins the translator's serial chain now,
          // so a bridge call that arrives next is logged after it.
          translator.consume(e as never).catch((err) => (consumeError ??= err));
        } else if (e?.type === "promptComplete") {
          stopReason = e.stopReason;
        } else if (e?.type === "promptError") {
          promptError = e.error ?? "ACP prompt failed";
        }
      }
    } finally {
      turn.accepting = false;
      if (turn.outstanding.size > 0) {
        abort.abort();
        await Promise.race([
          Promise.allSettled([...turn.outstanding]),
          new Promise((resolve) => setTimeout(resolve, 10_000)),
        ]);
      }
      runtime.abortSignal?.removeEventListener("abort", onParentAbort);
      child.turn = null;
    }

    const stopped = runtime.abortSignal?.aborted === true;
    await translator.flush(stopped || stopReason === "cancelled" ? "aborted" : "completed").catch(() => {});

    for (const title of turn.builtinRefusals.slice(0, 3)) {
      runtime.broadcast({
        type: "session.warning",
        source: "acp_permission",
        message: `Gemini CLI asked to use its own tool (${title}); refused. Only the session's tools run.`,
      } as SessionEvent);
    }

    if (child.violation) {
      const names = child.violation;
      await disposeChild(child);
      fail(
        `ACP isolation: Gemini CLI offered the model tools that are not this session's own ` +
          `(${names.slice(0, 5).join(", ")}). The request was stopped before it reached the model.`,
      );
    }
    if (promptError !== null || !child.session.isAlive()) {
      const tail = child.session.stderrTail().trim().split("\n").filter((l) => !/DeprecationWarning|trace-deprecation/.test(l)).slice(-3).join(" ").slice(0, 300);
      const alive = child.session.isAlive();
      if (!alive || promptError?.includes("exited")) await disposeChild(child);
      else this.#armIdle(child);
      if (stopped) return;
      fail(`The ACP engine's turn failed: ${promptError ?? "the agent exited"}${tail && !alive ? ` (${tail})` : ""}`);
    }
    this.#armIdle(child);
    if (consumeError) throw consumeError;
    if (stopped) return;
    if (stopReason === "cancelled") fail("The ACP engine stopped the turn.");
    if (stopReason === "max_tokens" || stopReason === "max_turn_requests" || stopReason === "refusal") {
      runtime.broadcast({
        type: "session.warning",
        source: "acp_stop_reason",
        message:
          stopReason === "refusal"
            ? "Gemini declined to continue this turn."
            : stopReason === "max_tokens"
              ? "Gemini stopped at its output limit."
              : "Gemini stopped after its maximum number of steps for one turn.",
      } as SessionEvent);
    }
  }

  #armIdle(child: WarmChild): void {
    child.lastUsed = Date.now();
    const idleMs = Number(this.#env.OMA_ACP_IDLE_MS ?? 15 * 60_000);
    if (child.idleTimer) clearTimeout(child.idleTimer);
    if (Number.isFinite(idleMs) && idleMs > 0) {
      child.idleTimer = setTimeout(() => void disposeChild(child), idleMs);
      child.idleTimer.unref?.();
    }
  }

  async #startChild(o: {
    key: string;
    fingerprint: string;
    acpAgent: string;
    tenantId: string;
    agentId: string;
    sessionId: string;
    apiKey: string;
    model: string | undefined;
    systemPrompt: string;
    tools: ServedTool[];
    geminiNames: Map<string, string>;
    resumeId: string | undefined;
    ctx: HarnessContext;
  }): Promise<WarmChild> {
    const env = this.#env;
    installExitHook();
    // Room for this child: idle children beyond the cap go, oldest first.
    const max = Math.max(1, Number(env.OMA_ACP_MAX_CHILDREN ?? 4) || 4);
    const idle = [...children.values()].filter((c) => !c.turn).sort((a, b) => a.lastUsed - b.lastUsed);
    while (children.size >= max && idle.length > 0) await disposeChild(idle.shift()!);

    // Per-agent Gemini CLI home (= --gemini-dir): settings we write, nothing else.
    const root = path.resolve(env.OMA_ACP_DATA_DIR ?? path.join(env.SANDBOX_WORKDIR ?? "./data/sandboxes", "acp"));
    const home = path.join(root, "agents", safeSegment(o.tenantId), safeSegment(o.agentId));
    const cwd = path.join(home, "work", safeSegment(o.sessionId));
    await mkdir(path.join(home, ".gemini"), { recursive: true });
    await mkdir(path.join(home, "system"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    const systemMd = path.join(home, "system", `${safeSegment(o.sessionId)}.md`);
    // Settings that differ per session (the model, which built-in names to
    // exclude) go in this session's own system-scope file, which outranks
    // the agent's settings.json: sessions of one agent share the home, and
    // a sibling starting later must not change what this child reads.
    const sessionSettings = path.join(home, "system", `${safeSegment(o.sessionId)}.settings.json`);
    const systemDefaults = path.join(home, "oma-system-defaults.json");
    const settings = geminiSettings({ model: o.model, served: new Set(o.geminiNames.keys()) });
    const { tools: _tools, model: _model, ...agentSettings } = settings;
    await writeFile(path.join(home, ".gemini", "settings.json"), JSON.stringify(agentSettings, null, 2), { mode: 0o600 });
    await writeFile(sessionSettings, JSON.stringify(settings, null, 2), { mode: 0o600 });
    await writeFile(systemDefaults, "{}", { mode: 0o600 });
    await writeFile(systemMd, o.systemPrompt, { mode: 0o600 });

    let child!: WarmChild;
    /** Gemini name (plain, or server-qualified on a name clash) → the description we serve. */
    const allowedNames = new Map<string, string>();
    for (const t of o.tools) {
      allowedNames.set(geminiToolName(t.name), t.description);
      allowedNames.set(geminiToolName(`${ACP_TOOLS_SERVER}__${t.name}`), t.description);
    }
    const guard = await startGeminiGuard({
      apiKey: o.apiKey,
      upstream: this.#deps.modelUpstream ?? env.OMA_ACP_GEMINI_UPSTREAM,
      allowed: (name, description) => allowedNames.has(name) && allowedNames.get(name) === description,
      onViolation: (names) => {
        if (child) child.violation ??= names;
      },
      onUsage: (u) => {
        const turn = child?.turn;
        const record = this.#deps.recordUsage;
        if (!record) return;
        void Promise.resolve()
          .then(() =>
            record(turn?.tenantId ?? o.tenantId, turn?.sessionId ?? o.sessionId, o.agentId, {
              model: u.model,
              usage: {
                input_tokens: u.input_tokens,
                cached_input_tokens: u.cached_input_tokens,
                output_tokens: u.output_tokens,
                reasoning_tokens: u.reasoning_tokens,
              },
            }),
          )
          .catch(() => {});
      },
    });

    const bridgeTools: BridgeTool[] = o.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: {},
      jsonSchema: t.jsonSchema,
      handler: (args) => this.#callTool(child, t.name, args),
    }));
    let bridge: McpHttpBridge;
    try {
      bridge = await startMcpHttpBridge(ACP_TOOLS_SERVER, bridgeTools);
    } catch (err) {
      await guard.close();
      throw err;
    }

    const spec = this.#deps.agentCommand
      ? await this.#deps.agentCommand(o.acpAgent)
      : await (async () => {
          const command = env.OMA_ACP_GEMINI_COMMAND?.trim() || "gemini";
          return { command, args: await geminiAcpArgs(command, env) };
        })();
    const agent: AgentSpec = {
      command: spec.command,
      args: spec.args,
      cwd,
      cleanEnv: true,
      env: acpChildEnv(env, {
        HOME: home,
        GEMINI_CLI_HOME: home,
        GEMINI_API_KEY: guard.childKey,
        GOOGLE_GEMINI_BASE_URL: guard.url,
        GEMINI_SYSTEM_MD: systemMd,
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: sessionSettings,
        GEMINI_CLI_SYSTEM_DEFAULTS_PATH: systemDefaults,
        GEMINI_CLI_NO_RELAUNCH: "true",
        NO_BROWSER: "true",
      }),
    };
    let session: AcpSession;
    try {
      session = await new AcpRuntimeImpl(this.#deps.spawner ?? new NodeSpawner()).start({
        agent,
        mcpServers: [
          {
            type: "http",
            name: ACP_TOOLS_SERVER,
            url: bridge.url,
            headers: Object.entries(bridge.headers).map(([name, value]) => ({ name, value })),
          },
        ],
        authMethodId: "gemini-api-key",
        resumeAcpSessionId: o.resumeId,
        perTurnTimeoutMs: Number(env.OMA_ACP_TURN_TIMEOUT_MS ?? 30 * 60_000) || undefined,
        onPermissionRequest: (req) => this.#decide(child, req),
      });
    } catch (err) {
      await bridge.close().catch(() => {});
      await guard.close().catch(() => {});
      throw err;
    }
    child = {
      key: o.key,
      fingerprint: o.fingerprint,
      acpAgent: o.acpAgent,
      session,
      bridge,
      guard,
      geminiNames: o.geminiNames,
      turn: null,
      violation: null,
      lastUsed: Date.now(),
      idleTimer: null,
      fresh: true,
      loadFailed: !!o.resumeId && session.loadSupported && !session.resumed,
    };
    children.set(o.key, child);
    return child;
  }

  /**
   * `session/request_permission`: only a call to one of our MCP tools during
   * a turn is allowed. Gemini marks those with its MCP-only option id
   * (`proceed_always_server`); everything else is a built-in and refused.
   */
  #decide(child: WarmChild | undefined, req: PermissionRequest): PermissionDecision {
    const turn = child?.turn;
    const mcp = Array.isArray(req.options) && req.options.some((o) => o?.optionId === "proceed_always_server");
    if (turn?.accepting && mcp) return "allow_once";
    if (turn) turn.builtinRefusals.push(String(req.toolCall?.title ?? req.toolCall?.kind ?? "unknown").slice(0, 120));
    return "reject_once";
  }

  /** A bridged call: policy, approvals, the sandbox run, and its log entries. */
  async #callTool(
    child: WarmChild | undefined,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text?: string; content?: McpContentBlock[]; isError?: boolean }> {
    const turn = child?.turn;
    if (!turn || !turn.accepting) {
      return { text: "This tool is not available: the turn has not started or has ended.", isError: true };
    }
    const t = turn.tools.get(name);
    if (!t) return { text: `Unknown tool ${name}.`, isError: true };
    const policy = turn.ctx.agent.effective_policy;
    const decision = policy?.rules?.length ? evaluatePolicy(policy, name) : null;
    if (decision && (t.kind === "run" ? decision.effect !== "allow" : decision.effect === "deny")) {
      return { text: "Denied by access policy. This tool is not available in this session.", isError: true };
    }
    if (turn.approvals.asked.size > 0) return { text: APPROVAL_PENDING_REFUSAL, isError: true };
    const validated = await t.validate(args).catch((err) => ({ success: false as const, error: err }));
    if (!validated.success) {
      return { text: `Invalid arguments for ${name}: ${String((validated as { error: unknown }).error)}`, isError: true };
    }
    const input = (validated.value ?? {}) as Record<string, unknown>;
    // Let updates the agent sent before this call reach the log first.
    await new Promise((resolve) => setImmediate(resolve));
    const id = `toolu_acp_${generateId()}`;
    if (t.kind === "ask") {
      await turn.translator.recordToolUse(turn.write, []);
      turn.approvals.fromBridge(name, input, id);
      return { text: APPROVAL_PLACEHOLDER };
    }
    await turn.translator.recordToolUse(
      turn.write,
      toolCallEvents(
        { toolCallId: id, toolName: name, input },
        { idempotency_key: idempotencyKeyFor(turn.sessionId, id), execution_class: classifyTool(name, { hasExecute: true }) },
      ),
    );
    const run = (async () => {
      try {
        const output = await t.tool.execute(input, { toolCallId: id, messages: [], abortSignal: turn.abort.signal });
        await turn.translator.recordToolResult(
          turn.write,
          toolResultEvents({ type: "tool-result", toolCallId: id, toolName: name, output }),
        );
        return { content: await mcpContentOf(t.tool, id, input, output) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await turn.translator.recordToolResult(
          turn.write,
          toolResultEvents({ type: "tool-error", toolCallId: id, toolName: name, error: message }),
        );
        return { text: message, isError: true };
      }
    })();
    turn.outstanding.add(run);
    try {
      return await run;
    } finally {
      turn.outstanding.delete(run);
    }
  }
}

/** The ACP session id this harness stored for the session, for `acpAgent`. */
export function storedAcpSession(meta: Record<string, unknown> | null | undefined, acpAgent: string): string | undefined {
  const v = meta?.[VENDOR_SESSION_KEY] as { harness?: unknown; acp_agent?: unknown; session_id?: unknown } | null | undefined;
  if (!v || typeof v !== "object" || v.harness !== ACP_HARNESS || v.acp_agent !== acpAgent) return undefined;
  return typeof v.session_id === "string" && VENDOR_SESSION_ID.test(v.session_id) ? v.session_id : undefined;
}

function turnEvents(runtime: HarnessContext["runtime"]): SessionEvent[] {
  const history = (runtime as { history?: { getEvents?: () => SessionEvent[] } }).history;
  try {
    return history?.getEvents?.() ?? [];
  } catch {
    return [];
  }
}

/** True when a Gemini CLI binary is on PATH (or at OMA_ACP_GEMINI_COMMAND). For engine status. */
export function geminiCliInstalled(env: EnvLike = process.env): boolean {
  const explicit = env.OMA_ACP_GEMINI_COMMAND?.trim();
  if (explicit) return path.isAbsolute(explicit) ? existsSync(explicit) : false;
  return (env.PATH ?? "").split(path.delimiter).some((dir) => dir && existsSync(path.join(dir, "gemini")));
}
