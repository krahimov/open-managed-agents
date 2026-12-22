// Ambient rule dispatcher — the piece that makes ambient rules FIRE.
//
// Rules (packages/agents-store ambient-*) describe when an agent may wake
// on its own: `next_wake_at` is the due column, `trigger.config.cron` (for
// schedule sources) describes recurrence. This sweep runs from the node
// scheduler: list due rules → start a session for the agent → inject a
// synthetic user.message through the same NodeSessionRouter path the
// public POST /events route uses (so the harness runs a real turn) →
// advance next_wake_at from the cron, or clear it for one-shots.
//
// Wake modes: `observe` records the wake without starting a session
// (cheap heartbeat bookkeeping); decide/act/escalate start a session and
// say so in the injected prompt. Event sources (slack/github/webhook/…)
// are dispatched by their own inbound handlers — this sweep only fires
// time-based wakes, which is why it filters on next_wake_at via listDue.
//
// Session creation mirrors InProcessSessionCreator (node-install-bridge):
// snapshot the agent, synthesize a local-runtime env snapshot, tag
// metadata.ambient with the rule id so the console can trace provenance.

import { Cron } from "croner";
import {
  ambientRunTitle,
  type AgentService,
  type AmbientRuleService,
  type AmbientRuleRow,
  type AmbientWakeMetadata,
} from "@open-managed-agents/agents-store";
import type { SessionService } from "@open-managed-agents/sessions-store";
import type { UserMessageEvent } from "@open-managed-agents/shared";
import {
  normalizeMcpServerUrl,
  vaultMcpServersMayAdd,
  vaultMcpServersMode,
  withVaultMcpServers,
  type VaultMcpCredentialGroups,
} from "@open-managed-agents/shared";
import { getLogger } from "@open-managed-agents/observability";
import type { AmbientOccurrenceClaims } from "./ambient-occurrence-claims.js";

const log = getLogger("ambient-dispatch");

export interface AmbientDispatcherDeps {
  ambientRules: AmbientRuleService;
  agents: AgentService;
  sessions: SessionService;
  /** Same hook the integrations bridge uses — append a user.message via
   *  NodeSessionRouter so the harness runs a turn. */
  appendUserEvent(
    sessionId: string,
    tenantId: string,
    agentId: string,
    event: UserMessageEvent,
  ): Promise<void>;
  /** MCP servers the vaults' credentials add on top of `declared` — only
   *  consulted for agents with `vault_mcp_servers: "all"` (the legacy
   *  inference, same rule the sessions route applies). By default vault
   *  credentials only authenticate the agent's declared servers. */
  resolveVaultMcpServers?(
    tenantId: string,
    vaultIds: string[],
    declared: Array<{ name: string; type: string; url?: string }>,
    /** The agent's tools + metadata (toolset names keep legacy inferred
     *  names; vault bindings pick the router a declared one resolves to). */
    agent?: { tools?: unknown; metadata?: unknown },
  ): Promise<Array<{ name: string; type: "url"; url: string }>>;
  /** The session's vault credentials, grouped per vault. When set, the
   *  snapshot gets exactly the sessions route's vault servers
   *  (withVaultMcpServers: "all" inference, a declared generic Composio
   *  server expanded to every uncovered router, inherited Composio
   *  permissions) and resolveVaultMcpServers is not used. */
  listVaultCredentials?(tenantId: string, vaultIds: string[]): Promise<VaultMcpCredentialGroups>;
  /** Before the session row (and its snapshot) exists: repair vault
   *  credentials the session will use — the sessions route's
   *  refreshSessionCredentials step (Composio router account binding).
   *  Must not throw. */
  refreshVaultCredentials?(tenantId: string, vaultIds: string[]): Promise<void>;
  resolveEnvironment?(tenantId: string, environmentId: string): Promise<import("@open-managed-agents/shared").EnvironmentConfig | null>;
  /** Attach the agent's own memory store (per its memory mode) to the
   *  spawned session. Each firing is a fresh session, so this is the only
   *  continuity a recurring agent has between runs. Must not throw. */
  attachAgentMemory?(input: {
    tenantId: string;
    sessionId: string;
    agentId: string;
    agentSnapshot: import("@open-managed-agents/shared").AgentConfig;
    metadata?: Record<string, unknown> | null;
  }): Promise<void>;
  /** Makes servers that sweep the same rules start each occurrence once.
   *  Unset: this process is the only one. */
  claims?: Pick<AmbientOccurrenceClaims, "claim">;
  now?(): number;
}

/** A manual run failed after its session was created: the session id is
 *  carried so the caller can point at it instead of retrying blindly. */
export class AmbientRunError extends Error {
  constructor(message: string, readonly session_id: string) {
    super(message);
    this.name = "AmbientRunError";
  }
}

export class NodeAmbientDispatcher {
  constructor(private readonly deps: AmbientDispatcherDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** One sweep. Returns how many rules fired (observe wakes count). */
  async dispatchDue(limit = 25): Promise<number> {
    const nowMs = this.now();
    const due = await this.deps.ambientRules.listDue({ now: nowMs, limit });
    let fired = 0;
    for (const rule of due) {
      // The scheduled instant names the occurrence. Clocks of two servers differ.
      const claim = await this.deps.claims?.claim(rule.id, dueAt(rule, nowMs), nowMs);
      if (claim?.state === "held") continue;
      if (claim?.state === "finished") {
        // It ran, but the wake time was put back (a rule edit that read the
        // rule before it advanced).
        await this.finishRule(rule, nowMs, null);
        continue;
      }
      try {
        await this.fireRule(rule, nowMs, undefined, claim?.sessionId);
        fired++;
      } catch (err) {
        log.warn(
          { err, op: "ambient.dispatch_failed", rule_id: rule.id, agent_id: rule.agent_id },
          "ambient rule dispatch failed",
        );
        // Advance/clear the wake anyway — a permanently broken rule must
        // not hot-loop the sweep every tick.
        await this.finishRule(rule, nowMs, {
          outcome: "error",
          decided_at: new Date(nowMs).toISOString(),
          reason: err instanceof Error ? err.message : "dispatch failed",
        }).catch(() => {});
      }
      await claim?.finish();
    }
    return fired;
  }

  /**
   * Fire one rule now, outside its cadence (the console's "Run now"): the
   * same snapshot, session and wake message a sweep produces, but
   * next_wake_at is left alone so the schedule keeps its rhythm. `runId`
   * makes the wake message id deterministic, so a retried request is a
   * no-op in the work queue. Returns the session it started, or null for
   * an observe rule. A failure after the session exists throws
   * AmbientRunError with that session's id.
   */
  async runNow(rule: AmbientRuleRow, opts: { runId: string }): Promise<{ session_id: string | null }> {
    const sessionId = await this.fireRule(rule, this.now(), { runId: opts.runId });
    return { session_id: sessionId };
  }

  private async fireRule(
    rule: AmbientRuleRow,
    nowMs: number,
    manual?: { runId: string },
    /** Session id of the claimed occurrence; exists already on a takeover. */
    claimedSessionId?: string,
  ): Promise<string | null> {
    const decidedAt = new Date(nowMs).toISOString();
    const keepNextWake = !!manual;

    if (rule.wake_mode === "observe") {
      await this.finishRule(rule, nowMs, { outcome: "observe", decided_at: decidedAt }, { keepNextWake });
      return null;
    }

    const agent = await this.deps.agents.get({
      tenantId: rule.tenant_id,
      agentId: rule.agent_id,
    });
    if (!agent || agent.archived_at) {
      // A manual run reports the problem; it never disables the rule.
      if (manual) throw new Error("agent missing or archived");
      await this.finishRule(
        rule,
        nowMs,
        { outcome: "error", decided_at: decidedAt, reason: "agent missing or archived" },
        // Stop rescheduling a rule whose agent is gone.
        { forceClearNextWake: true },
      );
      return null;
    }

    // Same snapshot recipe as InProcessSessionCreator: strip tenant_id,
    // synthesize a local-runtime env (main-node accepts any env id).
    const agentBase = { ...agent } as Record<string, unknown>;
    delete agentBase.tenant_id;
    const configuredEnvironment = rule.trigger.config?.environment_id ?? agent.metadata?.default_environment_id;
    const environmentId = typeof configuredEnvironment === 'string' && configuredEnvironment ? configuredEnvironment : 'env_local_runtime';
    const environmentSnapshot = environmentId === 'env_local_runtime'
      ? { id: environmentId, runtime: 'local', sandbox_template: null }
      : await this.deps.resolveEnvironment?.(rule.tenant_id, environmentId);
    if (!environmentSnapshot) throw new Error('Ambient environment is unavailable for this tenant');
    // Inherit the agent's default vaults — same fallback the sessions
    // route applies when vault_ids is omitted. Without this, ambient
    // sessions had no credentials and integration workflows (GitHub /
    // Linear / Notion via vault MCP creds) silently couldn't act.
    const metaVaults = (agent.metadata as { default_vault_ids?: unknown } | undefined)
      ?.default_vault_ids;
    const vaultIds = Array.isArray(metaVaults)
      ? metaVaults.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    if (vaultIds.length > 0 && this.deps.refreshVaultCredentials) {
      await this.deps.refreshVaultCredentials(rule.tenant_id, vaultIds).catch((err) => {
        log.warn({ err, op: "ambient.vault_refresh_failed", rule_id: rule.id }, "vault credential refresh failed");
      });
    }
    // Vault credentials authenticate the declared servers. Only an agent
    // that opted into `vault_mcp_servers: "all"` also gets a server per
    // vault credential — parity with the sessions route. Declared servers
    // keep priority; vault-derived ones are appended (deduped by url).
    if (vaultIds.length > 0 && this.deps.listVaultCredentials && vaultMcpServersMayAdd(agent as never)) {
      try {
        const grouped = await this.deps.listVaultCredentials(rule.tenant_id, vaultIds);
        const withVault = withVaultMcpServers(agentBase as never, grouped) as Record<string, unknown>;
        for (const key of ["mcp_servers", "tools", "effective_policy"] as const) {
          if (withVault[key] !== undefined) agentBase[key] = withVault[key];
        }
      } catch (err) {
        log.warn(
          { err, op: "ambient.vault_mcp_resolve_failed", rule_id: rule.id },
          "vault MCP resolution failed — session starts without integration tools",
        );
      }
    } else if (vaultIds.length > 0 && !this.deps.listVaultCredentials && this.deps.resolveVaultMcpServers && vaultMcpServersMode(agent) === "all") {
      try {
        const existing = Array.isArray(agentBase.mcp_servers)
          ? (agentBase.mcp_servers as Array<{ name: string; type: string; url?: string }>)
          : [];
        const derived = await this.deps.resolveVaultMcpServers(rule.tenant_id, vaultIds, existing, {
          tools: agentBase.tools,
          metadata: agentBase.metadata,
        });
        const key = (url?: string) => (url ? (normalizeMcpServerUrl(url) ?? url) : undefined);
        const known = new Set(existing.map((s) => key(s.url)));
        const merged = [...existing, ...derived.filter((s) => !known.has(key(s.url)))];
        if (merged.length > 0) agentBase.mcp_servers = merged;
      } catch (err) {
        log.warn(
          { err, op: "ambient.vault_mcp_resolve_failed", rule_id: rule.id },
          "vault MCP resolution failed — session starts without integration tools",
        );
      }
    }
    // Each run gets its own title (the occurrence it fired for, in the
    // rule's time zone) and says where it came from, so a list of a
    // daily rule's runs is not twenty identical "Ambient: X" rows and the
    // console can draw the wake message as "Triggered by" (not a person).
    const timezone = typeof rule.trigger.config?.timezone === "string" ? rule.trigger.config.timezone : null;
    const dueMs = rule.next_wake_at ? Date.parse(rule.next_wake_at) : Number.NaN;
    const scheduledFor = !manual && Number.isFinite(dueMs) ? new Date(dueMs).toISOString() : undefined;
    const ambient: AmbientWakeMetadata = {
      rule_id: rule.id,
      rule_name: rule.name,
      source: "schedule",
      wake_mode: rule.wake_mode,
      fired_at: decidedAt,
      ...(scheduledFor ? { scheduled_for: scheduledFor } : {}),
      ...(manual ? { manual: true } : {}),
    };
    const session = await this.createOrResume(claimedSessionId, {
      tenantId: rule.tenant_id,
      agentId: rule.agent_id,
      environmentId,
      title: ambientRunTitle(rule.name, { at: scheduledFor ? dueMs : nowMs, timezone }),
      ...(vaultIds.length > 0 ? { vaultIds } : {}),
      agentSnapshot: agentBase as never,
      environmentSnapshot: environmentSnapshot as never,
      metadata: { ambient },
    });
    try {
      // Before the wake message: the store has to be bound when the runtime
      // provisions the sandbox for the first turn.
      await this.deps.attachAgentMemory?.({
        tenantId: rule.tenant_id,
        sessionId: session.id,
        agentId: rule.agent_id,
        agentSnapshot: agent,
      });

      const event: UserMessageEvent = {
        type: "user.message",
        // Deterministic per (rule, occurrence): work-queue's unique
        // (session_id, event_id) index turns crash-retries into no-ops.
        // A manual run is keyed by its run id instead.
        id: manual ? `sevt_amb_${rule.id}_run_${manual.runId}` : `sevt_amb_${rule.id}_${dueAt(rule, nowMs)}`,
        // The text stays an ordinary user turn: harnesses build the model's
        // context from the event log. The metadata only says who sent it.
        content: [{ type: "text", text: buildWakePrompt(rule) }],
        metadata: {
          kind: "ambient_wake",
          ambient_rule_id: rule.id,
          wake_mode: rule.wake_mode,
          fired_at: decidedAt,
          ambient,
        },
      } as UserMessageEvent;
      await this.deps.appendUserEvent(session.id, rule.tenant_id, rule.agent_id, event);
    } catch (err) {
      if (manual) throw new AmbientRunError(err instanceof Error ? err.message : "dispatch failed", session.id);
      throw err;
    }

    await this.finishRule(
      rule,
      nowMs,
      {
        outcome: "create_session",
        decided_at: decidedAt,
        session_id: session.id,
      },
      { keepNextWake },
    );
    log.info(
      {
        op: manual ? "ambient.rule_run_now" : "ambient.rule_fired",
        rule_id: rule.id,
        agent_id: rule.agent_id,
        session_id: session.id,
        wake_mode: rule.wake_mode,
      },
      "ambient rule fired",
    );
    return session.id;
  }

  private async createOrResume(
    sessionId: string | undefined,
    input: Parameters<SessionService["create"]>[0],
  ): Promise<{ id: string }> {
    if (!sessionId) return (await this.deps.sessions.create(input)).session;
    const existing = () => this.deps.sessions.get({ tenantId: input.tenantId, sessionId });
    const found = await existing();
    if (found) return found;
    try {
      return (await this.deps.sessions.create({ ...input, sessionId })).session;
    } catch (err) {
      const raced = await existing();
      if (raced) return raced;
      throw err;
    }
  }

  /** Stamp last_wake/last_decision and advance next_wake_at (cron) or
   *  clear it (one-shot). forceClearNextWake DISABLES the rule as well —
   *  the service re-arms any enabled schedule rule with an empty wake
   *  (the dormant-rule fix), so "stop firing permanently" must flip
   *  enabled off, which is also the honest UI state for an orphan rule.
   *  keepNextWake (a manual run) records the wake but leaves the cadence.
   *  So does a wake time that changed since the sweep read it: someone
   *  edited the schedule. A null decision only advances. */
  private async finishRule(
    rule: AmbientRuleRow,
    nowMs: number,
    decision: { outcome: "observe" | "create_session" | "error"; decided_at: string; reason?: string; session_id?: string } | null,
    opts?: { forceClearNextWake?: boolean; keepNextWake?: boolean },
  ): Promise<void> {
    const current = await this.deps.ambientRules.get({
      tenantId: rule.tenant_id,
      agentId: rule.agent_id,
      ruleId: rule.id,
    });
    const keepNextWake = opts?.keepNextWake || (!!current && current.next_wake_at !== rule.next_wake_at);
    const next = opts?.forceClearNextWake ? null : computeNextWake(current ?? rule, nowMs);
    await this.deps.ambientRules.update({
      tenantId: rule.tenant_id,
      agentId: rule.agent_id,
      ruleId: rule.id,
      input: {
        ...(decision ? { last_wake_at: new Date(nowMs).toISOString(), last_decision: decision } : {}),
        ...(keepNextWake ? {} : { next_wake_at: next ? new Date(next).toISOString() : null }),
        ...(opts?.forceClearNextWake ? { enabled: false } : {}),
      },
    });
  }
}

/** The instant a due rule was scheduled for. */
function dueAt(rule: AmbientRuleRow, nowMs: number): number {
  const at = rule.next_wake_at ? Date.parse(rule.next_wake_at) : Number.NaN;
  return Number.isFinite(at) ? at : nowMs;
}

/** Next occurrence for schedule rules ({cron, timezone} in trigger.config);
 *  null for everything else (event sources fire via their own inbound
 *  paths; a rule armed manually via next_wake_at is one-shot). */
export function computeNextWake(rule: AmbientRuleRow, nowMs: number): number | null {
  if (rule.trigger.source !== "schedule") return null;
  const config = rule.trigger.config ?? {};
  const cron = typeof config.cron === "string" ? config.cron.trim() : "";
  if (!cron) return null;
  const timezone = typeof config.timezone === "string" ? config.timezone : undefined;
  try {
    const next = new Cron(cron, { timezone }).nextRun(new Date(nowMs));
    return next ? next.getTime() : null;
  } catch (err) {
    log.warn(
      { err, op: "ambient.bad_cron", rule_id: rule.id, cron },
      "ambient rule has an unparseable cron — treating as one-shot",
    );
    return null;
  }
}

export function buildWakePrompt(rule: AmbientRuleRow): string {
  const config = rule.trigger.config ?? {};
  const custom = typeof config.prompt === "string" ? config.prompt.trim() : "";
  if (custom) return custom;
  const lines = [
    `[Ambient wake] Rule "${rule.name}" fired.`,
    ...(rule.description ? [rule.description] : []),
    rule.wake_mode === "act"
      ? "Take the appropriate action now, then summarize what you did."
      : rule.wake_mode === "escalate"
        ? "Assess the situation; if anything needs a human, say so explicitly and stop."
        : "Decide whether anything needs doing. If nothing does, reply briefly that all is quiet.",
  ];
  return lines.join("\n");
}
