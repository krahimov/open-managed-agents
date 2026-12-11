// G7 engine status (claude) and the G3 no-API-key helpers.
//
// The status body must never carry an email, an organization or a token;
// `claude auth status` runs only where the engine is enabled, in the
// harness's curated env, and is cached for 30 s. A subscription session
// needs no API key: its model is a stand-in that refuses calls, and a
// missing outcome judge becomes a session.warning instead of a failed turn.

import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { SessionEvent } from "@open-managed-agents/shared";
import {
  bridgedCodexProbeEnv,
  claudeSdkModels,
  cliClaudeAuthProbe,
  codexModelsFromCache,
  codexSdkModels,
  engineModels,
  parseCodexLoginStatus,
  createEngineStatus,
  engineOwnedModel,
  NoJudgeCredentialsError,
  parseClaudeAuthStatus,
  runsWithoutApiKey,
  withOutcomeJudgeFallback,
  type ClaudeAuthState,
} from "../src/lib/engine-status";
import { createNodeOutcomeRunner } from "../src/lib/node-outcome";

const EMAIL = "someone@example.test";
const ORG_UUID = "0f0f0f0f-1111-2222-3333-444444444444";
const STATUS_JSON = JSON.stringify({
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  email: EMAIL,
  orgId: ORG_UUID,
  orgName: "Example Org",
  subscriptionType: "max",
  planTier: "max_20x",
  loginExpiresAt: "2026-12-17T20:58:55.534Z",
  storedLoginOrganizationUuid: ORG_UUID,
  configDirectory: "/Users/someone/.claude",
});

function fakeCli(stdout: string, exitCode = 0): string {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const bin = join(dir, "claude");
  const payload = join(dir, "out.json");
  writeFileSync(payload, stdout);
  writeFileSync(bin, `#!/bin/sh\n[ "$1 $2 $3" = "auth status --json" ] || exit 9\ncat "${payload}"\nexit ${exitCode}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function noIdentifiers(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain(ORG_UUID);
  expect(text).not.toContain("Example Org");
  expect(text).not.toContain("/Users/");
}

describe("parseClaudeAuthStatus", () => {
  it("keeps only the whitelisted fields", () => {
    const out = parseClaudeAuthStatus(STATUS_JSON);
    expect(out).toEqual({
      logged_in: true,
      method: "claude_ai",
      plan: "max_20x",
      expires_at: "2026-12-17T20:58:55.534Z",
    });
    noIdentifiers(out);
  });

  it("signed out, token sign-in and junk", () => {
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: false, email: EMAIL }))).toEqual({
      logged_in: false,
      method: "none",
    });
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, authMethod: "oauth_token" }))).toEqual({
      logged_in: true,
      method: "oauth_token",
    });
    expect(parseClaudeAuthStatus("not json")).toEqual({ logged_in: false, method: "unknown", error: "unparseable" });
    // A plan value that is not a plain token is dropped, not echoed.
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, planTier: EMAIL })).plan).toBeUndefined();
  });
});

describe("cliClaudeAuthProbe", () => {
  it("runs `claude auth status --json` in the child env and strips identifiers", async () => {
    const bin = fakeCli(STATUS_JSON);
    const probe = cliClaudeAuthProbe({ env: { OMA_CLAUDE_PATH: bin }, childEnv: () => ({ PATH: "/usr/bin:/bin" }) });
    const out = await probe();
    expect(out).toMatchObject({ logged_in: true, method: "claude_ai", plan: "max_20x" });
    noIdentifiers(out);
  });

  it("parses the JSON a signed-out CLI prints with a non-zero exit", async () => {
    const bin = fakeCli(JSON.stringify({ loggedIn: false }), 1);
    const probe = cliClaudeAuthProbe({ env: { OMA_CLAUDE_PATH: bin }, childEnv: () => ({ PATH: "/usr/bin:/bin" }) });
    expect(await probe()).toEqual({ logged_in: false, method: "none" });
  });

  it("does not spawn when the harness signs in with CLAUDE_CODE_OAUTH_TOKEN", async () => {
    const probe = cliClaudeAuthProbe({
      env: { OMA_CLAUDE_PATH: "/nonexistent/claude" },
      childEnv: () => ({ CLAUDE_CODE_OAUTH_TOKEN: "tok-never-printed" }),
    });
    const out = await probe();
    expect(out).toEqual({ logged_in: true, method: "oauth_token" });
    expect(JSON.stringify(out)).not.toContain("tok-never-printed");
  });

  it("reports a missing CLI", async () => {
    const probe = cliClaudeAuthProbe({ env: { OMA_CLAUDE_PATH: "/nonexistent/claude" }, childEnv: () => ({}) });
    expect(await probe()).toEqual({ logged_in: false, method: "unknown", error: "cli_not_found" });
  });
});

describe("createEngineStatus", () => {
  const signedIn: ClaudeAuthState = { logged_in: true, method: "claude_ai", plan: "max_20x" };

  it("switched off: no probe, enabled=false", async () => {
    let calls = 0;
    const s = createEngineStatus({ env: {}, claudeProbe: async () => (calls++, signedIn) });
    const body = await s.status("default");
    expect(calls).toBe(0);
    expect(body.claude).toMatchObject({ enabled: false, allowed: false, logged_in: false, method: "none" });
    expect(body.claude.models).toEqual(claudeSdkModels({}));
  });

  it("caches the probe for 30 s", async () => {
    let calls = 0;
    let now = 1_000;
    const s = createEngineStatus({
      env: { OMA_ENABLE_CLAUDE_AGENT_SDK: "1" },
      claudeProbe: async () => (calls++, signedIn),
      now: () => now,
    });
    await Promise.all([s.status("default"), s.status("default")]);
    expect(calls).toBe(1);
    now += 29_000;
    await s.status("default");
    expect(calls).toBe(1);
    now += 2_000;
    const body = await s.status("default");
    expect(calls).toBe(2);
    expect(body.claude).toMatchObject({ enabled: true, allowed: true, logged_in: true, plan: "max_20x" });
  });

  it("allowed follows OMA_CLAUDE_ALLOWED_AGENTS for the caller's workspace", async () => {
    const probe = async () => signedIn;
    const other = createEngineStatus({
      env: { OMA_ENABLE_CLAUDE_AGENT_SDK: "1", OMA_CLAUDE_ALLOWED_AGENTS: "other/*" },
      claudeProbe: probe,
    });
    expect((await other.status("default")).claude.allowed).toBe(false);
    // Not allowed: nothing about the operator's own account.
    const hidden = (await other.status("default")).claude as unknown as Record<string, unknown>;
    expect(hidden).toMatchObject({ logged_in: false, method: "none" });
    expect(hidden).not.toHaveProperty("plan");
    expect(hidden).not.toHaveProperty("expires_at");
    const some = createEngineStatus({
      env: { OMA_ENABLE_CLAUDE_AGENT_SDK: "1", OMA_CLAUDE_ALLOWED_AGENTS: "default/agent_1" },
      claudeProbe: probe,
    });
    expect((await some.status("default")).claude).toMatchObject({ allowed: true, agents: ["agent_1"] });
    const all = createEngineStatus({
      env: { OMA_ENABLE_CLAUDE_AGENT_SDK: "1", OMA_CLAUDE_ALLOWED_AGENTS: "default/*" },
      claudeProbe: probe,
    });
    const body = (await all.status("default")).claude;
    expect(body.allowed).toBe(true);
    expect(body.agents).toBeUndefined();
  });

  it("GET /v1/engines/status answers the body with no identifiers", async () => {
    const bin = fakeCli(STATUS_JSON);
    const s = createEngineStatus({
      env: { OMA_ENABLE_CLAUDE_AGENT_SDK: "1", OMA_CLAUDE_SDK_MODELS: "claude-opus-5-5, gpt-x ,claude-sonnet-4-6" },
      claudeProbe: cliClaudeAuthProbe({ env: { OMA_CLAUDE_PATH: bin }, childEnv: () => ({ PATH: "/usr/bin:/bin" }) }),
    });
    const app = new Hono<{ Variables: { tenant_id: string } }>();
    app.use("*", async (c, next) => {
      c.set("tenant_id", "default");
      await next();
    });
    app.route("/v1/engines", s.app);
    const res = await app.request("/v1/engines/status");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual({
      claude: {
        enabled: true,
        allowed: true,
        logged_in: true,
        method: "claude_ai",
        plan: "max_20x",
        expires_at: "2026-12-17T20:58:55.534Z",
        models: ["claude-opus-5-5", "claude-sonnet-4-6"],
      },
      // Codex switched off here: nothing probed or read.
      codex: { enabled: false, allowed: false, logged_in: false, method: "none", mode: "none", models: [] },
    });
    noIdentifiers(body);
  });
});

describe("G3: subscription sessions need no API key", () => {
  it("runsWithoutApiKey follows the effective harness", () => {
    expect(runsWithoutApiKey({ harness: "claude-agent-sdk" }, {})).toBe(true);
    expect(runsWithoutApiKey({}, { OMA_DEFAULT_HARNESS: "claude-agent-sdk" })).toBe(true);
    expect(runsWithoutApiKey({ harness: "default" }, { OMA_DEFAULT_HARNESS: "claude-agent-sdk" })).toBe(false);
    // Codex bills the ChatGPT plan the same way.
    expect(runsWithoutApiKey({ harness: "codex-sdk" }, {})).toBe(true);
    expect(runsWithoutApiKey({}, { OMA_DEFAULT_HARNESS: "codex-sdk" })).toBe(true);
    expect(runsWithoutApiKey({}, {})).toBe(false);
  });

  it("the stand-in model refuses every call", async () => {
    const model = engineOwnedModel("claude-agent-sdk") as unknown as {
      modelId: string;
      doGenerate: () => Promise<unknown>;
      doStream: () => Promise<unknown>;
    };
    expect(model.modelId).toBe("claude-agent-sdk");
    await expect(model.doGenerate()).rejects.toThrow(/runs its own model/);
    await expect(model.doStream()).rejects.toThrow(/runs its own model/);
  });

  function outcomeInput() {
    const appended: SessionEvent[] = [];
    const events = [
      { type: "user.message", content: [{ type: "text", text: "do it" }] },
      { type: "user.define_outcome", outcome_id: "out_1", description: "a file exists" },
    ] as unknown as SessionEvent[];
    return {
      appended,
      input: {
        agent: { id: "agent_1", harness: "claude-agent-sdk" },
        tenantId: "default",
        sessionId: "sess_1",
        eventLog: {
          getEvents: () => events,
          getEventsAsync: async () => events,
          getLastEventSeqAsync: async () => 1,
        },
        abortSignal: new AbortController().signal,
        appendAndPublish: async (ev: SessionEvent) => {
          appended.push(ev);
          return ev;
        },
        publish: () => {},
        runHarnessTurn: async () => ({ waiting: false }),
      } as never,
    };
  }

  it("a judge without credentials skips grading with a session.warning", async () => {
    const runner = withOutcomeJudgeFallback(
      createNodeOutcomeRunner({
        resolveJudgeModel: async () => {
          throw new NoJudgeCredentialsError(new Error("No model card and no ANTHROPIC_API_KEY"));
        },
        loadRubricFile: async () => null,
        runExec: async () => ({ exit_code: 0, output: "" }),
      }),
    );
    const { input, appended } = outcomeInput();
    await expect(runner(input)).resolves.toBeUndefined();
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ type: "session.warning", source: "outcome", reason: "no_judge_credentials" });
  });

  it("other judge errors still surface", async () => {
    const runner = withOutcomeJudgeFallback(async () => {
      throw new Error("boom");
    });
    const { input } = outcomeInput();
    await expect(runner(input)).rejects.toThrow("boom");
  });
});

// ─── G7 codex block ───────────────────────────────────────────────────────

describe("G7: codex engine status", () => {
  const MASKED_KEY = "sk-proj-***ABCD";
  const MODELS_CACHE = JSON.stringify({
    fetched_at: "2026-12-11T00:00:00Z",
    etag: "W/x",
    identity: { email: EMAIL, account_id: ORG_UUID },
    models: [
      { slug: "gpt-6.2-sol", visibility: "list", model_messages: { instructions_template: "..." } },
      { slug: "gpt-reserve", visibility: "hide" },
      { slug: "gpt-6-luna", visibility: "list" },
      { slug: "codex-auto-review", visibility: "hide" },
      { slug: "not-a-codex-model", visibility: "list" },
    ],
  });

  function fakeCodexCli(stderr: string, exitCode = 0): string {
    const dir = mkdtempSync(join(tmpdir(), "fake-codex-"));
    const bin = join(dir, "codex");
    const payload = join(dir, "out.txt");
    writeFileSync(payload, stderr);
    // codex prints its login status to stderr
    writeFileSync(bin, `#!/bin/sh\n[ "$1 $2" = "login status" ] || exit 9\ncat "${payload}" >&2\nexit ${exitCode}\n`);
    chmodSync(bin, 0o755);
    return bin;
  }

  it("parses `codex login status` to logged_in + mode only; the masked key never survives", () => {
    expect(parseCodexLoginStatus("Logged in using ChatGPT")).toEqual({ logged_in: true, mode: "chatgpt" });
    const api = parseCodexLoginStatus(`Logged in using an API key - ${MASKED_KEY}`);
    expect(api).toEqual({ logged_in: true, mode: "api_key" });
    expect(JSON.stringify(api)).not.toContain("sk-");
    expect(parseCodexLoginStatus("Not logged in")).toEqual({ logged_in: false, mode: "none" });
    expect(parseCodexLoginStatus("Logged in using workload identity")).toEqual({ logged_in: true, mode: "unknown" });
    expect(parseCodexLoginStatus("???")).toEqual({ logged_in: false, mode: "unknown", error: "unparseable" });
  });

  it("models come from models_cache.json: listed codex slugs only, never the cache's identity", () => {
    const models = codexModelsFromCache(MODELS_CACHE);
    expect(models).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);
    expect(codexModelsFromCache("not json")).toEqual([]);
    expect(codexSdkModels({ OMA_CODEX_SDK_MODELS: "gpt-6.2-sol, claude-x ,o4-mini" })).toEqual(["gpt-6.2-sol", "o4-mini"]);
    // No cache anywhere: the engine can't tell (no list kept).
    const empty = mkdtempSync(join(tmpdir(), "codex-nocache-"));
    expect(codexSdkModels({ SANDBOX_WORKDIR: empty, CODEX_HOME: join(empty, "host") }, 0)).toBeNull();
    expect(engineModels("codex-sdk", { OMA_CODEX_SDK_MODELS: "gpt-6.2-sol" })).toEqual(["gpt-6.2-sol"]);
  });

  it("switched off or not approved: no probe, nothing of the operator's Codex", async () => {
    let calls = 0;
    const probe = async () => (calls++, { logged_in: true, mode: "chatgpt" as const });
    const off = await createEngineStatus({ env: {}, claudeProbe: async () => ({ logged_in: false, method: "none" }), codexProbe: probe, codexModels: () => ["gpt-6.2-sol"] }).status("default");
    expect(off.codex).toEqual({ enabled: false, allowed: false, logged_in: false, method: "none", mode: "none", models: [] });
    // Codex takes exact pairs only: a workspace wildcard approves nothing.
    const wildcard = await createEngineStatus({
      env: { OMA_ENABLE_CODEX_SDK: "1", OMA_CODEX_ALLOWED_AGENTS: "default/*" },
      claudeProbe: async () => ({ logged_in: false, method: "none" }),
      codexProbe: probe,
    }).status("default");
    expect(wildcard.codex).toMatchObject({ enabled: true, allowed: false, logged_in: false, mode: "none", models: [] });
    expect(calls).toBe(0);
  });

  it("enabled and approved: probed once per 30 s; agents listed", async () => {
    let calls = 0;
    let now = 0;
    const s = createEngineStatus({
      env: { OMA_ENABLE_CODEX_SDK: "1", OMA_CODEX_ALLOWED_AGENTS: "default/agent_1,other/agent_2" },
      claudeProbe: async () => ({ logged_in: false, method: "none" }),
      codexProbe: async () => (calls++, { logged_in: true, mode: "chatgpt" }),
      codexModels: () => ["gpt-6.2-sol"],
      now: () => now,
    });
    await Promise.all([s.status("default"), s.status("default")]);
    now += 31_000;
    const body = await s.status("default");
    expect(calls).toBe(2);
    expect(body.codex).toEqual({
      enabled: true, allowed: true, agents: ["agent_1"], logged_in: true, method: "chatgpt", mode: "chatgpt", models: ["gpt-6.2-sol"],
    });
  });

  it("GET /v1/engines/status: the real CLI probe in a bridged run's home, no identifiers", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-status-"));
    const host = join(root, "host-codex");
    mkdirSync(host);
    writeFileSync(join(host, "auth.json"), '{"tokens":{"id_token":"secret-token"}}');
    writeFileSync(join(host, "models_cache.json"), MODELS_CACHE);
    const env = {
      OMA_ENABLE_CODEX_SDK: "1",
      OMA_CODEX_PATH: fakeCodexCli(`Logged in using an API key - ${MASKED_KEY}\n`),
      SANDBOX_WORKDIR: join(root, "sandboxes"),
      CODEX_HOME: host,
      PATH: "/usr/bin:/bin",
    };
    const s = createEngineStatus({ env, claudeProbe: async () => ({ logged_in: false, method: "none" }) });
    const app = new Hono<{ Variables: { tenant_id: string } }>();
    app.use("*", async (c, next) => {
      c.set("tenant_id", "default");
      await next();
    });
    app.route("/v1/engines", s.app);
    const body = await (await app.request("/v1/engines/status")).json();
    expect(body.codex).toEqual({
      enabled: true, allowed: true, logged_in: true, method: "api_key", mode: "api_key", models: ["gpt-6.2-sol", "gpt-6-luna"],
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain("sk-");
    expect(text).not.toContain("secret-token");
    noIdentifiers(body);
    // The probe ran with the sanitized home, linked to the operator's login.
    const env2 = await bridgedCodexProbeEnv(env);
    expect(env2.CODEX_HOME).toBe(join(root, "sandboxes", "codex-isolated-home"));
    expect(readlinkSync(join(env2.CODEX_HOME, "auth.json"))).toBe(join(host, "auth.json"));
  });
});
