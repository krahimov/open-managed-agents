import { asSchema } from "ai";
import { chmod, copyFile, lstat, mkdir, readlink, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";
import type { HarnessContext } from "@open-managed-agents/agent/harness/interface";
import { toolCallEvents, toolResultEvents } from "@open-managed-agents/agent/harness/default-loop";
import { classifyTool, idempotencyKeyFor } from "@open-managed-agents/session-runtime/tool-classification";
import type { SessionEvent } from "@open-managed-agents/api-types";
import type { BridgeTool } from "./mcp-http-bridge.js";
import { askGatedTools } from "./deferred-approvals.js";

type BridgeResult = Awaited<ReturnType<BridgeTool["handler"]>>;
type Meta = Record<string, unknown>;

/**
 * G20: the bridge logs every call it gets itself, platform-shaped (the
 * platform's tool name, the validated input, one id), the way the
 * DefaultHarness logs it: a write-ahead `agent.tool_use` (or
 * `agent.mcp_tool_use`) before the tool runs and its result right after.
 * The id is also the call's `toolCallId`, so the Idempotency-Key is
 * `<session>:<id>` here and after an approval alike.
 */
export interface BridgeCallLogger {
  /** The call's id: the vendor's, from `_meta`, when usable; else a new one. */
  id: (meta: Meta) => string;
  /** Durable append (runtime.persist), else the broadcast path. */
  write: (event: SessionEvent) => Promise<void> | void;
  sessionId?: string;
}

export interface CodexComputerToolsOptions {
  /** Names the caller in the one error. */
  label?: string;
  /** Replaces the session's abort signal for the tools' execution. */
  signal?: AbortSignal;
  /** G20: the bridge logs the calls (see BridgeCallLogger). */
  log?: BridgeCallLogger;
  /**
   * G5: ask-gated tools (no `execute`, or `needsApproval`) are served, and a
   * call is handed here instead of running. Its return goes to the vendor
   * (the placeholder). Unset: ask-gated tools are left out and a tool with
   * `needsApproval` is refused at build time, as before.
   */
  onAsk?: (name: string, input: Record<string, unknown>, meta: Meta) => Promise<BridgeResult> | BridgeResult;
  /** Per call: a refusal text (turn closed, policy, approval pending), or null. */
  refuse?: (name: string, kind: "run" | "ask") => string | null;
  /** D3: tools to leave out (shell and files on a sandbox that is not isolated). */
  omit?: (name: string) => boolean;
}

/** Shell and file tools: on a sandbox that is not isolated they act on this host. */
export const HOST_REACHING_TOOLS: ReadonlySet<string> = new Set(["bash", "read", "write", "edit", "glob", "grep"]);

/**
 * The vendor's id for a bridged Codex call, when its `_meta` carries one we
 * can use. UNVERIFIED: which key Codex 0.153 puts there is not confirmed
 * (spike: one logged `tools/call`, OMA_CODEX_LOG_BRIDGE_META=1 prints the
 * keys). Correctness does not depend on it: with none, the bridge mints one.
 */
export function codexBridgeCallId(meta: Meta | undefined): string | undefined {
  if (!meta) return undefined;
  const turn = meta["x-codex-turn-metadata"];
  const nested = turn && typeof turn === "object" && !Array.isArray(turn) ? (turn as Meta) : {};
  for (const v of [meta["codex/call_id"], meta["codex/callId"], meta.call_id, meta.callId, nested.call_id, nested.callId]) {
    if (typeof v === "string" && /^[A-Za-z0-9_.:-]{6,200}$/.test(v)) return v;
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTool = { description?: string; inputSchema?: any; parameters?: any; execute?: any; needsApproval?: any; toModelOutput?: any };

async function needsApprovalFor(t: AnyTool, input: unknown, toolCallId: string): Promise<boolean> {
  const na = t.needsApproval;
  if (na === true) return true;
  if (typeof na !== "function") return false;
  try {
    return (await na(input, { toolCallId, messages: [] })) === true;
  } catch {
    return true; // can't tell: ask rather than run
  }
}

function toBridgeContent(result: { type: string; value: unknown } | null, output: unknown): BridgeResult {
  if (result?.type === "content" && Array.isArray(result.value)) {
    const content: ContentBlock[] = (result.value as Array<{ type: string; text?: string; data?: string; mediaType?: string }>).map((part) => {
      if (part.type === "image-data") return { type: "image", data: part.data!, mimeType: part.mediaType! };
      if (part.type === "text") return { type: "text", text: part.text ?? "" };
      return { type: "text", text: "Unsupported non-image attachment; use the file tools to read its content." };
    });
    return { content };
  }
  return { text: result?.type === "text" ? String(result.value) : typeof output === "string" ? output : JSON.stringify(output) ?? "(no output)" };
}

/**
 * Keep model execution on the host and every computer operation on the session sandbox.
 * `label` names the caller in the one error, and `signal` replaces the session's abort
 * signal for the tools' execution (the claude-agent-sdk harness serves the same tools to
 * Claude Code when its own tools are off, and cancels them with its turn).
 */
export async function codexComputerTools(
  ctx: HarnessContext,
  opts: CodexComputerToolsOptions = {},
): Promise<BridgeTool[]> {
  const label = opts.label ?? "Codex computer tools";
  const abortSignal = opts.signal ?? ctx.runtime.abortSignal;
  const log = opts.log;
  const omit = opts.omit ?? (() => false);
  const tools = Object.entries((ctx.tools ?? {}) as Record<string, AnyTool>).filter(([name]) => !omit(name));

  const logUse = async (id: string, name: string, input: unknown) => {
    if (!log) return;
    for (const e of toolCallEvents({ toolCallId: id, toolName: name, input }, {
      idempotency_key: idempotencyKeyFor(log.sessionId, id),
      execution_class: classifyTool(name, { hasExecute: true }),
    })) await log.write(e);
  };
  const logResult = async (id: string, name: string, part: { output?: unknown; error?: unknown }) => {
    if (!log) return;
    for (const e of toolResultEvents({
      type: "error" in part ? "tool-error" : "tool-result",
      toolCallId: id,
      toolName: name,
      ...part,
    })) await log.write(e);
  };
  /** A call that does not run (refused, malformed): logged once, closed at once. */
  const closed = async (meta: Meta, name: string, input: unknown, text: string): Promise<BridgeResult> => {
    if (log) {
      const id = log.id(meta);
      await logUse(id, name, input);
      await logResult(id, name, { error: text });
    }
    return { text, isError: true };
  };
  const ask = async (name: string, input: Record<string, unknown>, meta: Meta): Promise<BridgeResult> => {
    const refusal = opts.refuse?.(name, "ask");
    if (refusal) return closed(meta, name, input, refusal);
    return opts.onAsk!(name, input, meta);
  };

  const runnable = await Promise.all(tools.filter(([, t]) => typeof t.execute === "function").map(async ([name, t]): Promise<BridgeTool> => {
    const schema = asSchema(t.inputSchema ?? t.parameters);
    if (t.needsApproval && !opts.onAsk) throw new Error(`${label} cannot enforce approval for ${name}; use the default harness.`);
    return {
      name, description: t.description ?? name, inputSchema: {},
      jsonSchema: await schema.jsonSchema as Record<string, unknown>,
      handler: async (input: Record<string, unknown>, meta: Meta = {}) => {
        const validated = schema.validate ? await schema.validate(input) : { success: true as const, value: input };
        if (!validated.success) return closed(meta, name, input, `Invalid arguments for ${name}: ${validated.error}`);
        const value = validated.value as Record<string, unknown>;
        if (opts.onAsk && t.needsApproval && await needsApprovalFor(t, value, "pending")) return ask(name, value, meta);
        const refusal = opts.refuse?.(name, "run");
        if (refusal) return closed(meta, name, value, refusal);
        const toolCallId = log ? log.id(meta) : crypto.randomUUID();
        await logUse(toolCallId, name, value);
        let output: unknown;
        try {
          output = await t.execute(value, { toolCallId, messages: [], abortSignal });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await logResult(toolCallId, name, { error: message });
          if (log) return { text: message, isError: true };
          throw err;
        }
        const result = t.toModelOutput ? await t.toModelOutput({ toolCallId, input, output }) : null;
        await logResult(toolCallId, name, { output: result?.type === "content" ? result : output });
        return toBridgeContent(result, output);
      },
    };
  }));
  if (!opts.onAsk) return runnable;

  // G5: ask-gated tools (what buildTools hands over without an execute).
  const asks = await askGatedTools(
    Object.fromEntries(tools) as Record<string, AnyTool>,
    ctx.agent?.tools as unknown[] | undefined,
  );
  return [
    ...runnable,
    ...asks.map((t): BridgeTool => ({
      name: t.name,
      description: t.description,
      inputSchema: {},
      jsonSchema: t.jsonSchema,
      handler: async (input, meta = {}) => {
        const validated = await t.validate(input);
        if (!validated.success) return closed(meta, t.name, input, `Invalid arguments for ${t.name}: ${validated.error}`);
        return ask(t.name, input, meta);
      },
    })),
  ];
}

/** No application secrets are inherited by the model subprocess. */
export function computerCodexEnv(base: NodeJS.ProcessEnv, authHome: string): Record<string, string> {
  const out: Record<string, string> = { CODEX_HOME: authHome };
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (base[key]) out[key] = base[key]!;
  }
  return out;
}

export const COMPUTER_CODEX_FEATURES = {
  shell_tool: false, unified_exec: false, view_image: false,
  multi_agent: false, multi_agent_v2: false, plugins: false, hooks: false,
  apps: false, browser_use: false, computer_use: false, in_app_browser: false,
  image_generation: false, memories: false, shell_snapshot: false,
  skill_search: false, skill_mcp_dependency_install: false,
  code_mode: false, code_mode_host: true, tool_suggest: false,
};

// ─── G8: where an isolated Codex run signs in ─────────────────────────────

type EnvLike = Record<string, string | undefined>;

export interface CodexHomes {
  /** The operator's own Codex home (CODEX_HOME, else ~/.codex). */
  hostHome: string;
  /** Where the login (auth.json) lives. */
  authHome: string;
  /** authHome is the operator's own home: never chmod, seed or write into it
   *  (except a rotated token, see prepareIsolatedCodexHome). */
  hostAuth: boolean;
  /** The sanitized CODEX_HOME isolated runs get: a generated config.toml
   *  and a link to authHome/auth.json, nothing else of the host's. */
  isolatedHome: string;
}

/**
 * G8. OMA_CODEX_HOME names the auth cache. Without it, a single-operator
 * engine (no OMA_CODEX_ALLOWED_AGENTS, no OMA_CODEX_AUTH_JSON seed) signs in
 * with the operator's own `codex login` (~/.codex); a hosted one keeps a
 * private cache under SANDBOX_WORKDIR, seeded from OMA_CODEX_AUTH_JSON.
 * Either way the run's CODEX_HOME is the sanitized isolatedHome, so the
 * host's config.toml (and its MCP servers) never loads.
 */
export function codexHomes(env: EnvLike = process.env): CodexHomes {
  const sandboxRoot = env.SANDBOX_WORKDIR ?? "./data/sandboxes";
  const hostHome = path.resolve(env.CODEX_HOME ?? path.join(env.HOME ?? homedir(), ".codex"));
  const singleOperator = env.OMA_CODEX_ALLOWED_AGENTS === undefined && !env.OMA_CODEX_AUTH_JSON;
  const authHome = env.OMA_CODEX_HOME
    ? path.resolve(env.OMA_CODEX_HOME)
    : singleOperator ? hostHome : path.resolve(sandboxRoot, "codex-auth");
  return { hostHome, authHome, hostAuth: authHome === hostHome, isolatedHome: path.resolve(sandboxRoot, "codex-isolated-home") };
}

/** The config.toml of a sanitized codex home: no MCP servers (the turn's
 *  authorized ones arrive as --config overrides, so no credential is ever
 *  written here), no trusted projects (so no project .codex/config.toml
 *  loads), and file-backed auth so the auth.json link is what codex uses. */
export const ISOLATED_CODEX_CONFIG_TOML = [
  "# Generated by OMA for isolated codex-sdk sessions; rewritten every turn.",
  "# The host's own config.toml is never read. The turn's MCP servers arrive",
  "# as --config overrides, so this file declares none.",
  'cli_auth_credentials_store = "file"',
  "# The session workdir is its own project root: AGENTS.md files of an",
  "# enclosing git checkout (the engine's own repo in dev) never load.",
  "project_root_markers = []",
  "",
].join("\n");

/**
 * Prepare `home` as a sanitized CODEX_HOME for an isolated session:
 *   - config.toml is ISOLATED_CODEX_CONFIG_TOML, so neither the host's
 *     config nor the auth cache's config.toml (the host's ~/.codex when an
 *     operator points OMA_CODEX_HOME there) is ever loaded;
 *   - auth.json is a symlink to `authHome`/auth.json, so a token refresh
 *     writes through to the real cache. If codex ever replaced the link
 *     with a regular file, that file holds the newest tokens: it is copied
 *     back to the cache (only when it is newer than the cache's) before the
 *     link is restored;
 *   - sessions/ links to `authHome`/sessions, so threads started when the
 *     auth cache itself was CODEX_HOME still resume. Not with `hostAuth`:
 *     bot threads then stay in `home`, out of the operator's own history,
 *     and nothing is created or re-permissioned in the operator's home.
 */
export async function prepareIsolatedCodexHome(
  home: string,
  authHome: string,
  opts: { hostAuth?: boolean } = {},
): Promise<void> {
  if (path.resolve(home) === path.resolve(authHome)) {
    throw new Error("OMA_CODEX_HOME must not be the isolated codex home itself");
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  if (!opts.hostAuth) await mkdir(authHome, { recursive: true, mode: 0o700 });

  const configPath = path.join(home, "config.toml");
  const tmp = `${configPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, ISOLATED_CODEX_CONFIG_TOML, { mode: 0o600 });
  await rename(tmp, configPath);

  const authTarget = path.join(authHome, "auth.json");
  const authLink = path.join(home, "auth.json");
  const linked = await lstat(authLink).catch(() => null);
  if (linked?.isSymbolicLink()) {
    if ((await readlink(authLink)) !== authTarget) {
      await unlink(authLink);
      await symlink(authTarget, authLink);
    }
  } else {
    if (linked) {
      const cached = await stat(authTarget).catch(() => null);
      if (!cached || linked.mtimeMs >= cached.mtimeMs) {
        await copyFile(authLink, authTarget);
        await chmod(authTarget, 0o600);
      }
      await unlink(authLink);
    }
    await symlink(authTarget, authLink);
  }

  const sessionsLink = path.join(home, "sessions");
  if (!(await lstat(sessionsLink).catch(() => null))) {
    if (opts.hostAuth) {
      await mkdir(sessionsLink, { recursive: true, mode: 0o700 });
    } else {
      const sessionsTarget = path.join(authHome, "sessions");
      await mkdir(sessionsTarget, { recursive: true, mode: 0o700 });
      await symlink(sessionsTarget, sessionsLink);
    }
  }
}
