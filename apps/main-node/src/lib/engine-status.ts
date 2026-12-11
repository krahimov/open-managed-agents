// Subscription engines: what this server can tell a client about them, and
// how a session on one runs without an API key.
//
// G7 — GET /v1/engines/status:
//   { claude: { enabled, allowed, logged_in, method, plan?, expires_at?, models },
//     codex:  { enabled, allowed, logged_in, method, mode, models } }
// `enabled` is the operator flag (OMA_ENABLE_CLAUDE_AGENT_SDK=1); `allowed`
// is what OMA_CLAUDE_ALLOWED_AGENTS grants the caller's workspace;
// `logged_in` / `method` / `plan` come from `claude auth status --json`, run
// in the same curated environment the harness gives Claude Code, parsed in
// memory and reduced to a whitelist. The body never carries an email, an
// organization, an account id or a token. The probe runs only where the
// engine is enabled (never on a server with it switched off) and is cached
// for 30 s. With CLAUDE_CODE_OAUTH_TOKEN in the environment no process is
// spawned: the token is what the harness signs in with (`method:
// "oauth_token"`; its validity shows only when a turn runs).
//
// The codex block follows the same rules: OMA_ENABLE_CODEX_SDK=1 and
// OMA_CODEX_ALLOWED_AGENTS; `codex login status` runs in the environment a
// bridged Codex run gets (the sanitized CODEX_HOME linked to the auth cache,
// G8), its output reduced to `logged_in` and `mode` ("chatgpt" | "api_key");
// `models` are the visible slugs of Codex's own models_cache.json (never its
// account fields). The masked API key Codex prints is never kept.
//
// G3 — a session on claude-agent-sdk or codex-sdk bills the subscription:
// the vendor CLI gets no API key (the harnesses strip it) and the engine
// must not need one either. `runsWithoutApiKey` tells index.ts to skip model
// credentials; `engineOwnedModel` stands in for the LanguageModel the
// session machine hands every harness (the SDK harness never calls it);
// `withOutcomeJudgeFallback` turns "no judge credentials" into a
// `session.warning` instead of a failed turn.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Hono } from "hono";
import type { LanguageModel } from "ai";
import type { SessionEvent } from "@open-managed-agents/shared";
import { claudeSdkApprovals, codexSdkApprovals } from "./engine-allowlist";
import { codexHomes, computerCodexEnv, prepareIsolatedCodexHome } from "./codex-computer-tools";

type Env = Record<string, string | undefined>;

// ─── Models ─────────────────────────────────────────────────────────────

/** Claude models a subscription session may be switched to when the
 *  operator does not list them (OMA_CLAUDE_SDK_MODELS). */
export const DEFAULT_CLAUDE_SDK_MODELS = ["claude-opus-5-5", "claude-sonnet-4-6"] as const;

/** The `claude-*` model ids the claude-agent-sdk engine offers here.
 *  OMA_CLAUDE_SDK_MODELS (comma-separated) replaces the default list; ids
 *  that are not `claude-*` are dropped (the harness ignores them). */
export function claudeSdkModels(env: Env = process.env): string[] {
  const raw = env.OMA_CLAUDE_SDK_MODELS;
  const list = raw === undefined
    ? [...DEFAULT_CLAUDE_SDK_MODELS]
    : raw.split(",").map((s) => s.trim()).filter((s) => /^claude-[a-z0-9.-]+$/i.test(s));
  return [...new Set(list)];
}

/** The model list of an engine, or null when this server keeps none. */
export function engineModels(harness: string, env: Env = process.env): string[] | null {
  if (harness === "claude-agent-sdk") return claudeSdkModels(env);
  if (harness === "codex-sdk") return codexSdkModels(env);
  return null;
}

/** A model id the codex-sdk harness passes to Codex (codexModelFor). */
const CODEX_MODEL_ID = /^(gpt-|o[0-9]|codex)[a-z0-9._-]{0,60}$/i;

/**
 * The model slugs Codex lists in a models_cache.json: entries whose
 * `visibility` is "list" (or unset), and only ids the harness passes on.
 * Every other field (the cache's `identity`, instructions, prices) is
 * dropped here. Unparseable: none.
 */
export function codexModelsFromCache(text: string): string[] {
  let models: unknown;
  try {
    const data = JSON.parse(text) as unknown;
    models = Array.isArray(data) ? data : (data as { models?: unknown } | null)?.models;
  } catch {
    return [];
  }
  if (!Array.isArray(models)) return [];
  const out: string[] = [];
  for (const m of models) {
    if (!m || typeof m !== "object") continue;
    const { slug, visibility } = m as { slug?: unknown; visibility?: unknown };
    if (typeof slug !== "string" || !CODEX_MODEL_ID.test(slug)) continue;
    if (visibility !== undefined && visibility !== "list") continue;
    if (!out.includes(slug)) out.push(slug);
  }
  return out;
}

const codexModelsCache = new Map<string, { at: number; models: string[] | null }>();

/**
 * The models the codex-sdk engine offers here, or null when it can't tell.
 * OMA_CODEX_SDK_MODELS (comma-separated) wins; else Codex's own
 * models_cache.json, in the sanitized home bridged runs use, then the auth
 * cache's (the operator's ~/.codex on a single-operator engine). Read at
 * most every 30 s.
 */
export function codexSdkModels(env: Env = process.env, now: number = Date.now()): string[] | null {
  const raw = env.OMA_CODEX_SDK_MODELS;
  if (raw !== undefined) {
    return [...new Set(raw.split(",").map((s) => s.trim()).filter((s) => CODEX_MODEL_ID.test(s)))];
  }
  const homes = codexHomes(env);
  const key = `${homes.isolatedHome}\u0000${homes.authHome}`;
  const hit = codexModelsCache.get(key);
  if (hit && now - hit.at < ENGINE_STATUS_TTL_MS) return hit.models;
  let models: string[] | null = null;
  for (const home of [homes.isolatedHome, homes.authHome]) {
    try {
      const found = codexModelsFromCache(readFileSync(path.join(home, "models_cache.json"), "utf8"));
      if (found.length > 0) {
        models = found;
        break;
      }
    } catch {
      // no cache in this home
    }
  }
  codexModelsCache.set(key, { at: now, models });
  return models;
}

// ─── Auth probe ─────────────────────────────────────────────────────────

export type ClaudeAuthMethod = "oauth_token" | "claude_ai" | "api_key" | "none" | "unknown";

export interface ClaudeAuthState {
  logged_in: boolean;
  method: ClaudeAuthMethod;
  /** Plan tier, e.g. "max_20x" or "pro". */
  plan?: string;
  /** When the stored login expires (ISO), if Claude Code reports it. */
  expires_at?: string;
  /** A short machine-readable reason when the probe could not run. */
  error?: "cli_not_found" | "cli_failed" | "cli_timeout" | "unparseable";
}

export type ClaudeAuthProbe = () => Promise<ClaudeAuthState>;

const SAFE_TOKEN = /^[a-z0-9_.-]{1,40}$/i;

function methodOf(raw: unknown): ClaudeAuthMethod {
  if (typeof raw !== "string") return "unknown";
  const v = raw.toLowerCase();
  if (v === "oauth_token") return "oauth_token";
  if (v === "claude.ai" || v === "claude_ai" || v === "claudeai") return "claude_ai";
  if (v === "api_key" || v === "apikey" || v === "console") return "api_key";
  if (v === "none") return "none";
  return "unknown";
}

/**
 * Reduce `claude auth status --json` output to the whitelisted fields.
 * Every other key (email, orgId, orgName, organization uuids, directories)
 * is dropped here and never leaves this function.
 */
export function parseClaudeAuthStatus(stdout: string): ClaudeAuthState {
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    data = parsed as Record<string, unknown>;
  } catch {
    return { logged_in: false, method: "unknown", error: "unparseable" };
  }
  const loggedIn = data.loggedIn === true;
  const out: ClaudeAuthState = { logged_in: loggedIn, method: loggedIn ? methodOf(data.authMethod) : "none" };
  const plan = typeof data.planTier === "string" ? data.planTier : data.subscriptionType;
  if (loggedIn && typeof plan === "string" && SAFE_TOKEN.test(plan)) out.plan = plan;
  const expires = data.loginExpiresAt;
  if (loggedIn && typeof expires === "string" && Number.isFinite(Date.parse(expires))) {
    out.expires_at = new Date(Date.parse(expires)).toISOString();
  }
  return out;
}

/**
 * The real probe: `claude auth status --json` (OMA_CLAUDE_PATH, else
 * `claude` on PATH) in `childEnv()`, the environment the harness gives
 * Claude Code. Output is parsed in memory and never logged.
 */
export function cliClaudeAuthProbe(opts: {
  env?: Env;
  childEnv: () => Record<string, string>;
  timeoutMs?: number;
}): ClaudeAuthProbe {
  const env = opts.env ?? process.env;
  return async () => {
    const childEnv = opts.childEnv();
    // The harness signs in with this token; Claude Code reports it without
    // checking it, so a spawn adds nothing.
    if (childEnv.CLAUDE_CODE_OAUTH_TOKEN) return { logged_in: true, method: "oauth_token" };
    const bin = env.OMA_CLAUDE_PATH?.trim() || "claude";
    return await new Promise<ClaudeAuthState>((resolve) => {
      execFile(
        bin,
        ["auth", "status", "--json"],
        { env: childEnv, timeout: opts.timeoutMs ?? 10_000, maxBuffer: 256 * 1024, windowsHide: true },
        (err, stdout) => {
          const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | null;
          if (e?.code === "ENOENT") return resolve({ logged_in: false, method: "unknown", error: "cli_not_found" });
          if (e?.killed || e?.signal === "SIGTERM") return resolve({ logged_in: false, method: "unknown", error: "cli_timeout" });
          // `claude auth status` exits non-zero when signed out but still
          // prints its JSON; parse whatever came out.
          const text = String(stdout ?? "").trim();
          if (!text) return resolve({ logged_in: false, method: "unknown", error: "cli_failed" });
          resolve(parseClaudeAuthStatus(text));
        },
      );
    });
  };
}

// ─── Codex auth probe ───────────────────────────────────────────────────

export type CodexAuthMode = "chatgpt" | "api_key" | "none" | "unknown";

export interface CodexAuthState {
  logged_in: boolean;
  /** How Codex is signed in: the ChatGPT plan, or an API key (bills API credits). */
  mode: CodexAuthMode;
  error?: "cli_not_found" | "cli_failed" | "cli_timeout" | "unparseable";
}

export type CodexAuthProbe = () => Promise<CodexAuthState>;

/**
 * Reduce `codex login status` output to `logged_in` and `mode`. Codex
 * prints the API key it uses, masked ("Logged in using an API key - sk-…");
 * nothing of the text but the mode leaves this function.
 */
export function parseCodexLoginStatus(output: string): CodexAuthState {
  if (/Not logged in/i.test(output)) return { logged_in: false, mode: "none" };
  if (/Logged in using ChatGPT/i.test(output)) return { logged_in: true, mode: "chatgpt" };
  if (/Logged in using an API key/i.test(output)) return { logged_in: true, mode: "api_key" };
  if (/Logged in using/i.test(output)) return { logged_in: true, mode: "unknown" };
  return { logged_in: false, mode: "unknown", error: "unparseable" };
}

/** The Codex binary the SDK runs (its vendored platform package), if found. */
export function vendoredCodexBinary(): string | undefined {
  try {
    // The SDK's package.json is not exported; find it on the lookup paths.
    const req = createRequire(import.meta.url);
    const sdkPkg = (req.resolve.paths("@openai/codex-sdk") ?? [])
      .map((dir) => path.join(dir, "@openai", "codex-sdk", "package.json"))
      .find((file) => existsSync(file));
    if (!sdkPkg) return undefined;
    const codexPkg = createRequire(realpathSync(sdkPkg)).resolve("@openai/codex/package.json");
    const triple = ({
      "darwin-arm64": "aarch64-apple-darwin", "darwin-x64": "x86_64-apple-darwin",
      "linux-arm64": "aarch64-unknown-linux-musl", "linux-x64": "x86_64-unknown-linux-musl",
    } as Record<string, string>)[`${process.platform}-${process.arch}`];
    if (!triple) return undefined;
    const platformPkg = createRequire(codexPkg).resolve(
      `@openai/codex-${process.platform}-${process.arch}/package.json`,
    );
    const bin = path.join(path.dirname(platformPkg), "vendor", triple, "bin", "codex");
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The real probe: `codex login status` (OMA_CODEX_PATH, else the SDK's own
 * binary, else `codex` on PATH) in `childEnv()`, the environment a bridged
 * Codex run gets. Output is parsed in memory and never logged.
 */
export function cliCodexAuthProbe(opts: {
  env?: Env;
  childEnv: () => Promise<Record<string, string>> | Record<string, string>;
  timeoutMs?: number;
}): CodexAuthProbe {
  const env = opts.env ?? process.env;
  return async () => {
    const childEnv = await opts.childEnv();
    const bin = env.OMA_CODEX_PATH?.trim() || vendoredCodexBinary() || "codex";
    return await new Promise<CodexAuthState>((resolve) => {
      execFile(
        bin,
        ["login", "status"],
        { env: childEnv, timeout: opts.timeoutMs ?? 10_000, maxBuffer: 64 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | null;
          if (e?.code === "ENOENT") return resolve({ logged_in: false, mode: "unknown", error: "cli_not_found" });
          if (e?.killed || e?.signal === "SIGTERM") return resolve({ logged_in: false, mode: "unknown", error: "cli_timeout" });
          // Signed out exits non-zero and still says so; Codex writes it to stderr.
          const text = `${String(stdout ?? "")}\n${String(stderr ?? "")}`.trim();
          if (!text) return resolve({ logged_in: false, mode: "unknown", error: "cli_failed" });
          resolve(parseCodexLoginStatus(text));
        },
      );
    });
  };
}

/** The environment of a bridged Codex run (G8): the sanitized CODEX_HOME,
 *  prepared, linked to the auth cache. */
export async function bridgedCodexProbeEnv(env: Env = process.env): Promise<Record<string, string>> {
  const homes = codexHomes(env);
  await prepareIsolatedCodexHome(homes.isolatedHome, homes.authHome, { hostAuth: homes.hostAuth });
  return computerCodexEnv(env as NodeJS.ProcessEnv, homes.isolatedHome);
}

// ─── Status ─────────────────────────────────────────────────────────────

export interface ClaudeEngineStatus extends ClaudeAuthState {
  /** The operator switched the engine on (OMA_ENABLE_CLAUDE_AGENT_SDK=1). */
  enabled: boolean;
  /** The caller's workspace may run agents on it (every agent, or `agents`). */
  allowed: boolean;
  /** Set when OMA_CLAUDE_ALLOWED_AGENTS approves agents of this workspace one by one. */
  agents?: string[];
  models: string[];
}

export interface CodexEngineStatus {
  /** The operator switched the engine on (OMA_ENABLE_CODEX_SDK=1). */
  enabled: boolean;
  /** The caller's workspace has agents approved for it (OMA_CODEX_ALLOWED_AGENTS). */
  allowed: boolean;
  agents?: string[];
  logged_in: boolean;
  /** Same as `mode`, under the name the claude block uses. */
  method: CodexAuthMode;
  mode: CodexAuthMode;
  error?: CodexAuthState["error"];
  models: string[];
}

export interface EngineStatusBody {
  claude: ClaudeEngineStatus;
  codex: CodexEngineStatus;
}

export const ENGINE_STATUS_TTL_MS = 30_000;

export interface EngineStatusDeps {
  env?: Env;
  claudeProbe: ClaudeAuthProbe;
  /** Default: `codex login status` in a bridged run's environment. */
  codexProbe?: CodexAuthProbe;
  /** Default: codexSdkModels(env). */
  codexModels?: () => string[] | null;
  now?: () => number;
  ttlMs?: number;
}

/** One probe, cached for `ttl`, one run at a time. */
function cachedProbe<T>(probe: () => Promise<T>, failed: T, now: () => number, ttl: number) {
  let cached: { at: number; value: T } | null = null;
  let inflight: Promise<T> | null = null;
  return {
    get(): Promise<T> {
      if (cached && now() - cached.at < ttl) return Promise.resolve(cached.value);
      if (!inflight) {
        inflight = probe()
          .catch(() => failed)
          .then((value) => {
            cached = { at: now(), value };
            return value;
          })
          .finally(() => {
            inflight = null;
          });
      }
      return inflight;
    },
    clear() {
      cached = null;
    },
  };
}

export function createEngineStatus(deps: EngineStatusDeps) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const ttl = deps.ttlMs ?? ENGINE_STATUS_TTL_MS;
  const claudeAuth = cachedProbe<ClaudeAuthState>(
    () => deps.claudeProbe(),
    { logged_in: false, method: "unknown", error: "cli_failed" },
    now,
    ttl,
  );
  const codexAuth = cachedProbe<CodexAuthState>(
    () => (deps.codexProbe ?? cliCodexAuthProbe({ env, childEnv: () => bridgedCodexProbeEnv(env) }))(),
    { logged_in: false, mode: "unknown", error: "cli_failed" },
    now,
    ttl,
  );

  async function codexStatus(tenantId: string | undefined): Promise<CodexEngineStatus> {
    const enabled = env.OMA_ENABLE_CODEX_SDK === "1";
    const approvals = codexSdkApprovals(env, tenantId);
    const allowed = enabled && (approvals.all || approvals.agents.length > 0);
    // Switched off, or nothing of this workspace may use it: no process is
    // spawned and nothing of the operator's own Codex is read.
    const auth: CodexAuthState = allowed ? await codexAuth.get() : { logged_in: false, mode: "none" };
    let models: string[] = [];
    if (allowed) {
      try {
        models = (deps.codexModels ?? (() => codexSdkModels(env)))() ?? [];
      } catch {
        models = [];
      }
    }
    return {
      enabled,
      allowed,
      ...(enabled && !approvals.all && approvals.agents.length > 0 ? { agents: approvals.agents } : {}),
      logged_in: auth.logged_in,
      method: auth.mode,
      mode: auth.mode,
      ...(auth.error ? { error: auth.error } : {}),
      models,
    };
  }

  async function status(tenantId: string | undefined): Promise<EngineStatusBody> {
    const enabled = env.OMA_ENABLE_CLAUDE_AGENT_SDK === "1";
    const approvals = claudeSdkApprovals(env, tenantId);
    const allowed = enabled && (approvals.all || approvals.agents.length > 0);
    // Switched off, or this workspace may not use it: no process is spawned
    // and nothing about the operator's own account (plan, expiry) is shown.
    const [auth, codex] = await Promise.all([
      allowed ? claudeAuth.get() : Promise.resolve<ClaudeAuthState>({ logged_in: false, method: "none" }),
      codexStatus(tenantId),
    ]);
    return {
      claude: {
        enabled,
        allowed,
        ...(enabled && !approvals.all && approvals.agents.length > 0 ? { agents: approvals.agents } : {}),
        ...auth,
        models: claudeSdkModels(env),
      },
      codex,
    };
  }

  /** Mount at /v1/engines (behind the v1 auth middleware). */
  const app = new Hono<{ Variables: { tenant_id: string } }>();
  app.get("/status", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await status(c.var.tenant_id));
  });

  return {
    status,
    app,
    /** test seam */
    clearCache: () => {
      claudeAuth.clear();
      codexAuth.clear();
    },
  };
}

// ─── G3: subscription sessions need no API key ──────────────────────────

/** The engines that drive their own model on a subscription. */
export const SUBSCRIPTION_HARNESSES: ReadonlySet<string> = new Set(["claude-agent-sdk", "codex-sdk", "acp"]);

/** True when the agent's (effective) harness bills a subscription and so
 *  must not resolve API model credentials (claude-agent-sdk, codex-sdk). */
export function runsWithoutApiKey(
  agent: { harness?: string } | null | undefined,
  env: Env = process.env,
): boolean {
  return SUBSCRIPTION_HARNESSES.has(agent?.harness ?? env.OMA_DEFAULT_HARNESS ?? "");
}

/**
 * The LanguageModel handed to an engine that drives its own model (the
 * session machine builds one for every harness). The SDK harnesses never
 * call it; anything that does gets a clear error instead of
 * a silent API-credit call.
 */
export function engineOwnedModel(harness: string): LanguageModel {
  const refuse = async (): Promise<never> => {
    throw new Error(
      `The ${harness} engine runs its own model; this session has no API model to call.`,
    );
  };
  return {
    specificationVersion: "v3",
    provider: "oma.engine",
    modelId: harness,
    supportedUrls: {},
    doGenerate: refuse,
    doStream: refuse,
  } as unknown as LanguageModel;
}

/** Thrown by a judge-model resolver that has no credentials to grade with. */
export class NoJudgeCredentialsError extends Error {
  constructor(cause?: unknown) {
    super(
      "No API credentials to grade the outcome with" +
        (cause instanceof Error && cause.message ? `: ${cause.message}` : ""),
    );
    this.name = "NoJudgeCredentialsError";
  }
}

type OutcomeRunInput = {
  appendAndPublish: (event: SessionEvent) => Promise<unknown>;
};

/**
 * Wrap an outcome runner so a missing judge (NoJudgeCredentialsError from
 * its resolver) skips grading with one durable
 * `session.warning {source:"outcome", reason:"no_judge_credentials"}`
 * instead of failing the turn. Any other error propagates unchanged.
 */
export function withOutcomeJudgeFallback<I extends OutcomeRunInput>(
  runner: (input: I) => Promise<void>,
): (input: I) => Promise<void> {
  return async (input) => {
    try {
      await runner(input);
    } catch (err) {
      if (!(err instanceof NoJudgeCredentialsError)) throw err;
      await input.appendAndPublish({
        type: "session.warning",
        source: "outcome",
        reason: "no_judge_credentials",
        message:
          "The outcome was not graded: this session runs on a subscription engine and the server has no API key for the judge.",
      } as unknown as SessionEvent);
    }
  };
}
