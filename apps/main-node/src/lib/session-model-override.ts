// Per-session model / reasoning override.
//
// `session.metadata.model` (a model-card model_id) and
// `session.metadata.reasoning_level` beat the agent's configured values
// for THAT session only — the console composer picker writes them via
// POST /v1/sessions/:id { metadata }. The agent row is never touched.
//
// The registry overlays this on loadAgent's result every turn, so
// buildModel (card lookup + endpoint routing), buildTools and every
// harness (providerOptions, codex effort, claude-agent-sdk effort) see the
// effective values with no extra plumbing. Read fresh each turn, so a
// mid-session change applies on the next message.

//
// G6 adds the engine: `session.metadata.harness` runs THAT session on
// another harness ("default", "pi", "claude-agent-sdk", "codex-sdk"). An
// SDK engine is accepted only for an agent that is `sdk_tools: "bridged"`
// or lists it in `allowed_harnesses` (checkSessionEngineOverride at the
// API, harnessOverrideAllowed again every turn), and only where the
// operator switched the engine on and its allowlist admits the agent.
// Under an engine override, `metadata.model` must be one of that engine's
// models (engine-status.ts) instead of a model card.

import { isReasoningLevel, type AgentConfig } from "@open-managed-agents/shared";
import { claudeSdkAllowed, codexSdkAllowed } from "./engine-allowlist";
import { engineModels } from "./engine-status";

export interface SessionModelOverride {
  model?: string;
  reasoning_level?: AgentConfig["reasoning_level"];
  harness?: string;
}

/** The engines that bill a vendor subscription through its own CLI. */
export const SDK_HARNESSES = ["claude-agent-sdk", "codex-sdk"] as const;
/** Every value `session.metadata.harness` may name. "default" is the
 *  platform's own loop (DefaultHarness), whatever the agent runs. */
export const SESSION_HARNESSES = ["default", "pi", ...SDK_HARNESSES] as const;

export function isSdkHarness(harness: string | undefined): boolean {
  return !!harness && (SDK_HARNESSES as readonly string[]).includes(harness);
}

type Env = Record<string, string | undefined>;

/**
 * The agent-side rule for a per-session engine: the agent's own harness
 * always; with `allowed_harnesses`, exactly that list; otherwise any
 * non-SDK harness, and an SDK engine only for a bridged agent.
 */
export function harnessOverrideAllowed(
  agent: Pick<AgentConfig, "harness" | "sdk_tools" | "allowed_harnesses">,
  harness: string,
): boolean {
  if (!(SESSION_HARNESSES as readonly string[]).includes(harness)) return false;
  if (harness === (agent.harness ?? "default")) return true;
  if (Array.isArray(agent.allowed_harnesses)) return agent.allowed_harnesses.includes(harness);
  if (!isSdkHarness(harness)) return true;
  return agent.sdk_tools === "bridged";
}

/**
 * Validate a per-session engine override about to be stored (POST
 * /v1/sessions, POST|PATCH /v1/sessions/:id). Returns an error message for
 * a 400, or null. The operator gate is the one the harness enforces before
 * a turn (OMA_ENABLE_* plus the engine's allowlist), so a session is never
 * switched onto an engine that would refuse its next turn.
 */
export function checkSessionEngineOverride(
  input: { tenantId: string; agent: AgentConfig; metadata: Record<string, unknown> },
  env: Env = process.env,
): string | null {
  const harness = input.metadata.harness;
  if (harness === undefined || harness === null) return null;
  if (typeof harness !== "string" || !(SESSION_HARNESSES as readonly string[]).includes(harness)) {
    return `metadata.harness must be one of ${SESSION_HARNESSES.join("|")}`;
  }
  if (!harnessOverrideAllowed(input.agent, harness)) {
    return isSdkHarness(harness)
      ? `metadata.harness "${harness}" needs an agent with _oma.sdk_tools "bridged" or "${harness}" in _oma.allowed_harnesses`
      : `metadata.harness "${harness}" is not in the agent's _oma.allowed_harnesses`;
  }
  if (harness === "claude-agent-sdk") {
    if (env.OMA_ENABLE_CLAUDE_AGENT_SDK !== "1") return "This server has the Claude Agent SDK engine switched off";
    if (!claudeSdkAllowed(env, input.tenantId, input.agent.id)) {
      return "This agent is not approved for the Claude Agent SDK engine on this server";
    }
  }
  if (harness === "codex-sdk") {
    if (env.OMA_ENABLE_CODEX_SDK !== "1") return "This server has the Codex SDK engine switched off";
    if (!codexSdkAllowed(env, input.tenantId, input.agent.id)) {
      return "This agent is not approved for the Codex SDK engine on this server";
    }
  }
  const model = input.metadata.model;
  const models = engineModels(harness, env);
  if (typeof model === "string" && models && !models.includes(model.trim())) {
    return `metadata.model must be one of ${models.join("|")} on ${harness}`;
  }
  return null;
}

/** Pull the valid override fields out of a session metadata blob. Invalid
 *  values are ignored (never kill a turn over a bad metadata write). */
export function readSessionModelOverride(
  metadata: Record<string, unknown> | null | undefined,
): SessionModelOverride {
  if (!metadata) return {};
  const out: SessionModelOverride = {};
  if (isReasoningLevel(metadata.reasoning_level)) out.reasoning_level = metadata.reasoning_level;
  if (typeof metadata.model === "string" && metadata.model.trim()) out.model = metadata.model.trim();
  if (typeof metadata.harness === "string" && (SESSION_HARNESSES as readonly string[]).includes(metadata.harness)) {
    out.harness = metadata.harness;
  }
  return out;
}

function handleOf(model: AgentConfig["model"]): string {
  return typeof model === "string" ? model : model.id;
}

/**
 * Overlay the session override on the agent config. `isKnownModel` guards
 * the model override: only a model the tenant actually has a card for is
 * honored, so a stray `metadata.model` (user tags, a deleted card) can't
 * break every turn — the agent's own model keeps running instead.
 */
export async function applySessionModelOverride(
  agent: AgentConfig,
  metadata: Record<string, unknown> | null | undefined,
  isKnownModel?: (modelId: string) => Promise<boolean>,
  env: Env = process.env,
): Promise<AgentConfig> {
  const o = readSessionModelOverride(metadata);
  let next = agent;
  // The engine first: it decides what a model override may name. Checked
  // again here (not only at the API) because the snapshot can change under
  // a stored override (an agent switched back to native tools).
  const ownHarness = agent.harness ?? env.OMA_DEFAULT_HARNESS ?? "default";
  const engineOverride =
    !!o.harness &&
    o.harness !== ownHarness &&
    harnessOverrideAllowed(agent, o.harness);
  if (engineOverride) next = { ...next, harness: o.harness };
  if (o.model && o.model !== handleOf(agent.model)) {
    // Checked against the engine the turn runs on, switched or not: an
    // agent already on claude-agent-sdk takes one of that engine's models
    // with no model card, as a switched session does. A switched session
    // takes nothing else; on the agent's own engine a model with a card
    // is still honored, as before.
    const effectiveHarness = engineOverride ? o.harness! : ownHarness;
    const models = engineModels(effectiveHarness, env);
    const known = models?.includes(o.model)
      ? true
      : engineOverride && models
        ? false
        : isKnownModel
          ? await isKnownModel(o.model).catch(() => false)
          : true;
    if (known) next = { ...next, model: o.model };
  }
  if (o.reasoning_level && o.reasoning_level !== next.reasoning_level) {
    next = { ...next, reasoning_level: o.reasoning_level };
  }
  return next;
}

/**
 * G23: the engine an ambient rule's sessions run on. A rule carries it as
 * `trigger.config.session_metadata: { harness?, model? }` (Aurra pins
 * check-ins to "default" while the bot's chats run on a subscription).
 * Only those two keys are taken; an unknown harness is dropped. The turn
 * re-checks the engine against the agent (applySessionModelOverride) and
 * the harness enforces its operator gate, as for any session.
 */
export function ambientSessionMetadata(
  triggerConfig: Record<string, unknown> | null | undefined,
): { harness?: string; model?: string } {
  const raw = triggerConfig?.session_metadata;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const m = raw as Record<string, unknown>;
  const out: { harness?: string; model?: string } = {};
  if (typeof m.harness === "string" && (SESSION_HARNESSES as readonly string[]).includes(m.harness)) {
    out.harness = m.harness;
  }
  if (typeof m.model === "string" && m.model.trim()) out.model = m.model.trim();
  return out;
}

/**
 * A turn the session scheduled for itself: a `schedule` wakeup
 * (node-session-wakeups.ts logs it as `sevt_wk_*` with
 * `metadata.kind: "wakeup"`). Such turns run on the agent's own engine,
 * never on a session's subscription override.
 */
export function isScheduledTurn(event: { id?: string; metadata?: unknown } | undefined): boolean {
  if (!event) return false;
  if (typeof event.id === "string" && event.id.startsWith("sevt_wk_")) return true;
  const m = event.metadata as { kind?: unknown } | null | undefined;
  return !!m && typeof m === "object" && m.kind === "wakeup";
}
