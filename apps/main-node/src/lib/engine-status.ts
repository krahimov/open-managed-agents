// Subscription engines: what this server can tell a client about them, and
// how a session on one runs without an API key.
//
// G7 — GET /v1/engines/status (claude only for now):
//   { claude: { enabled, allowed, logged_in, method, plan?, expires_at?, models } }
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
// G3 — a session on claude-agent-sdk bills the subscription: Claude Code
// gets no ANTHROPIC_API_KEY (the harness strips it) and the engine must not
// need one either. `runsWithoutApiKey` tells index.ts to skip model
// credentials; `engineOwnedModel` stands in for the LanguageModel the
// session machine hands every harness (the SDK harness never calls it);
// `withOutcomeJudgeFallback` turns "no judge credentials" into a
// `session.warning` instead of a failed turn.

import { execFile } from "node:child_process";
import { Hono } from "hono";
import type { LanguageModel } from "ai";
import type { SessionEvent } from "@open-managed-agents/shared";
import { claudeSdkApprovals } from "./engine-allowlist";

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
  return harness === "claude-agent-sdk" ? claudeSdkModels(env) : null;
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

export interface EngineStatusBody {
  claude: ClaudeEngineStatus;
}

export const ENGINE_STATUS_TTL_MS = 30_000;

export interface EngineStatusDeps {
  env?: Env;
  claudeProbe: ClaudeAuthProbe;
  now?: () => number;
  ttlMs?: number;
}

export function createEngineStatus(deps: EngineStatusDeps) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const ttl = deps.ttlMs ?? ENGINE_STATUS_TTL_MS;
  let cached: { at: number; value: ClaudeAuthState } | null = null;
  let inflight: Promise<ClaudeAuthState> | null = null;

  async function claudeAuth(): Promise<ClaudeAuthState> {
    if (cached && now() - cached.at < ttl) return cached.value;
    if (!inflight) {
      inflight = deps
        .claudeProbe()
        .catch((): ClaudeAuthState => ({ logged_in: false, method: "unknown", error: "cli_failed" }))
        .then((value) => {
          cached = { at: now(), value };
          return value;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  async function status(tenantId: string | undefined): Promise<EngineStatusBody> {
    const enabled = env.OMA_ENABLE_CLAUDE_AGENT_SDK === "1";
    const approvals = claudeSdkApprovals(env, tenantId);
    const allowed = enabled && (approvals.all || approvals.agents.length > 0);
    // Switched off, or this workspace may not use it: no process is spawned
    // and nothing about the operator's own account (plan, expiry) is shown.
    const auth: ClaudeAuthState = allowed ? await claudeAuth() : { logged_in: false, method: "none" };
    return {
      claude: {
        enabled,
        allowed,
        ...(enabled && !approvals.all && approvals.agents.length > 0 ? { agents: approvals.agents } : {}),
        ...auth,
        models: claudeSdkModels(env),
      },
    };
  }

  /** Mount at /v1/engines (behind the v1 auth middleware). */
  const app = new Hono<{ Variables: { tenant_id: string } }>();
  app.get("/status", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await status(c.var.tenant_id));
  });

  return { status, app, /** test seam */ clearCache: () => { cached = null; } };
}

// ─── G3: subscription sessions need no API key ──────────────────────────

/** True when the agent's (effective) harness bills a subscription and so
 *  must not resolve API model credentials (claude-agent-sdk). */
export function runsWithoutApiKey(
  agent: { harness?: string } | null | undefined,
  env: Env = process.env,
): boolean {
  return (agent?.harness ?? env.OMA_DEFAULT_HARNESS) === "claude-agent-sdk";
}

/**
 * The LanguageModel handed to an engine that drives its own model (the
 * session machine builds one for every harness). The claude-agent-sdk
 * harness never calls it; anything that does gets a clear error instead of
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
