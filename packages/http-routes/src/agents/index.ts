import { buildAmbientWebhookRoutes, type AmbientWebhookDeps } from "./webhook";
// Agents — full CRUD with AMA-shape envelope.
//
// Sourced from apps/main/src/routes/agents.ts pre-extract: same AMA shape,
// same `_oma:` envelope, same multiagent → callable_agents transform,
// same field acceptance (no silent body field drops).
//
// Differences vs CF:
//   - validateModel + validateAgentLimits have to be plumbed in by the
//     runtime (services.modelCards isn't on the runtime-agnostic
//     RouteServices because main-node doesn't ship a model_cards-store
//     yet); we accept any model id and skip the cap check.
//   - The DELETE-on-active-sessions check uses sql directly since
//     services.sessions.hasActiveByAgent isn't on the abstract service
//     in the Node port either.

import { Hono } from "hono";
import type {
  AgentConfig,
  AgentMemoryConfig,
  McpToolLoading,
  ReasoningLevel,
  SdkToolsMode,
  VaultMcpServersMode,
} from "@open-managed-agents/shared";
import {
  AGENT_MEMORY_MODES,
  invalidMcpServerSessionContext,
  MCP_TOOL_LOADING_MODES,
  REASONING_LEVELS,
  SDK_TOOLS_MODES,
  VAULT_MCP_SERVERS_MODES,
} from "@open-managed-agents/shared";
import {
  AgentNotFoundError,
  AgentVersionMismatchError,
  AmbientRuleNotFoundError,
} from "@open-managed-agents/agents-store";
import type { RouteServicesArg } from "../types";
import { resolveServices } from "../types";

interface Vars {
  Variables: { tenant_id: string; user_id?: string };
}

function formatAgent(agent: AgentConfig) {
  const model =
    !agent.model || typeof agent.model === "string"
      ? { id: agent.model || "", speed: "standard" as const }
      : { id: agent.model.id, speed: agent.model.speed || ("standard" as const) };

  // OMA-only fields nest under `_oma:` so AMA SDK consumers ignore them
  // while OMA tooling can read the platform extensions.
  const oma: Record<string, unknown> = {};
  if (agent.aux_model) {
    oma.aux_model =
      typeof agent.aux_model === "string"
        ? { id: agent.aux_model, speed: "standard" as const }
        : { id: agent.aux_model.id, speed: agent.aux_model.speed || ("standard" as const) };
  }
  if (agent.harness) oma.harness = agent.harness;
  if (agent.sdk_tools) oma.sdk_tools = agent.sdk_tools;
  if (agent.allowed_harnesses) oma.allowed_harnesses = agent.allowed_harnesses;
  if (agent.reasoning_level) oma.reasoning_level = agent.reasoning_level;
  if (agent.memory) oma.memory = agent.memory;
  if (agent.mcp_tool_loading) oma.mcp_tool_loading = agent.mcp_tool_loading;
  if (agent.vault_mcp_servers) oma.vault_mcp_servers = agent.vault_mcp_servers;
  if (agent.runtime_binding) oma.runtime_binding = agent.runtime_binding;
  if (agent.appendable_prompts && agent.appendable_prompts.length > 0) {
    oma.appendable_prompts = agent.appendable_prompts;
  }
  const metadata = agent.metadata ?? {};
  if (typeof metadata.default_environment_id === "string") {
    oma.default_environment_id = metadata.default_environment_id;
  }
  if (
    Array.isArray(metadata.default_vault_ids) &&
    metadata.default_vault_ids.every((id) => typeof id === "string")
  ) {
    oma.default_vault_ids = metadata.default_vault_ids;
  }

  const callable = agent.callable_agents ?? [];
  const multiagent =
    callable.length > 0
      ? {
          type: "coordinator" as const,
          agents: callable.map((c) => ({
            type: "agent" as const,
            id: c.id,
            version: c.version ?? 1,
          })),
        }
      : null;

  const {
    aux_model: _aux,
    harness: _harness,
    sdk_tools: _sdkTools,
    allowed_harnesses: _allowedHarnesses,
    reasoning_level: _rl,
    memory: _mem,
    mcp_tool_loading: _mtl,
    vault_mcp_servers: _vms,
    runtime_binding: _rb,
    appendable_prompts: _ap,
    callable_agents: _ca,
    ...rest
  } = agent;

  return {
    type: "agent" as const,
    ...rest,
    model,
    system: agent.system || null,
    description: agent.description || null,
    skills: agent.skills || [],
    mcp_servers: agent.mcp_servers || [],
    multiagent,
    metadata: agent.metadata || {},
    archived_at: agent.archived_at || null,
    ...(Object.keys(oma).length > 0 ? { _oma: oma } : {}),
  };
}

function toApiAgent(row: AgentConfig & { tenant_id?: string }) {
  const { tenant_id: _t, ...rest } = row;
  return formatAgent(rest);
}

function toApiAmbientRule(row: {
  tenant_id?: string;
  id: string;
  agent_id: string;
  name: string;
  description?: string;
  enabled: boolean;
  trigger: unknown;
  wake_mode: string;
  decision_policy?: unknown;
  execution_profile?: string;
  budget?: unknown;
  created_by?: string;
  created_at: string;
  updated_at?: string;
  next_wake_at?: string;
  last_wake_at?: string;
  last_decision?: unknown;
}) {
  const { tenant_id: _tenantId, ...rest } = row;
  return {
    type: "ambient_rule" as const,
    ...rest,
  };
}

function multiagentToCallableAgents(
  multiagent: unknown,
): { list: AgentConfig["callable_agents"]; error?: string } {
  if (multiagent === null || multiagent === undefined) return { list: undefined };
  if (typeof multiagent !== "object")
    return { list: [], error: "multiagent must be an object" };
  const m = multiagent as { type?: string; agents?: unknown };
  if (m.type !== "coordinator")
    return { list: [], error: `multiagent.type must be "coordinator"` };
  if (!Array.isArray(m.agents))
    return { list: [], error: "multiagent.agents must be an array" };
  const out: NonNullable<AgentConfig["callable_agents"]> = [];
  for (const entry of m.agents) {
    if (typeof entry === "string") {
      out.push({ type: "agent", id: entry, version: 1 });
      continue;
    }
    if (entry && typeof entry === "object") {
      const e = entry as { type?: string; id?: string; version?: number };
      if (e.type === "self") {
        return { list: [], error: `multiagent.agents: {"type":"self"} is not yet supported` };
      }
      if (e.type === "agent" && typeof e.id === "string") {
        out.push({
          type: "agent",
          id: e.id,
          version: typeof e.version === "number" ? e.version : 1,
        });
        continue;
      }
    }
    return { list: [], error: `multiagent.agents: invalid roster entry ${JSON.stringify(entry)}` };
  }
  return { list: out };
}

/** Validate an _oma.memory block. `undefined`/`null` are fine (unset /
 *  clear); otherwise `mode` must be one of the enum values and `store_id`,
 *  when present, a non-empty string (per_user stores are per principal). */
function invalidMemoryConfig(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object") return "memory must be an object";
  const m = value as { mode?: unknown; store_id?: unknown };
  if (typeof m.mode !== "string" || !(AGENT_MEMORY_MODES as readonly string[]).includes(m.mode)) {
    return `memory.mode must be one of ${AGENT_MEMORY_MODES.join("|")}`;
  }
  if (m.store_id !== undefined && (typeof m.store_id !== "string" || !m.store_id.trim())) {
    return "memory.store_id must be a non-empty string";
  }
  // "off" may keep a store_id: disabling memory retains the agent's store
  // so re-enabling finds the same notes.
  if (m.store_id !== undefined && m.mode === "per_user") {
    return "memory.store_id is not valid with mode 'per_user'";
  }
  return null;
}

/** Validate an _oma.vault_mcp_servers value. `undefined`/`null` are fine
 *  (unset / clear → "declared"). */
function invalidVaultMcpServers(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && (VAULT_MCP_SERVERS_MODES as readonly string[]).includes(value)) {
    return null;
  }
  return `vault_mcp_servers must be one of ${VAULT_MCP_SERVERS_MODES.join("|")}`;
}

/** Validate an _oma.reasoning_level value. `undefined`/`null` are fine
 *  (unset / clear); anything else must be one of the enum values. */
function invalidReasoningLevel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value === "string" &&
    (REASONING_LEVELS as readonly string[]).includes(value)
  ) {
    return null;
  }
  return `reasoning_level must be one of ${REASONING_LEVELS.join("|")}`;
}

/** Validate an _oma.sdk_tools value. `undefined`/`null` are fine (unset /
 *  clear = "native"). */
function invalidSdkTools(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && (SDK_TOOLS_MODES as readonly string[]).includes(value)) return null;
  return `sdk_tools must be one of ${SDK_TOOLS_MODES.join("|")}`;
}

/** Validate an _oma.allowed_harnesses value: a list of harness names
 *  (`undefined`/`null` = unset / clear). */
function invalidAllowedHarnesses(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (
    Array.isArray(value) &&
    value.length <= 16 &&
    value.every((h) => typeof h === "string" && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(h))
  ) {
    return null;
  }
  return "allowed_harnesses must be a list of at most 16 harness names";
}

/** Validate an _oma.mcp_tool_loading value. `undefined`/`null` are fine
 *  (unset / clear = "auto"); anything else must be one of the enum values. */
function invalidMcpToolLoading(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && (MCP_TOOL_LOADING_MODES as readonly string[]).includes(value)) {
    return null;
  }
  return `mcp_tool_loading must be one of ${MCP_TOOL_LOADING_MODES.join("|")}`;
}

export interface AgentRoutesDeps extends AmbientWebhookDeps {
  services: RouteServicesArg;
  /** Optional model card validation. CF passes a function backed by
   *  services.modelCards; Node passes nothing → validation skipped. */
  validateModel?: (
    tenantId: string,
    model: string | { id: string; speed?: string },
  ) => Promise<{ valid: boolean; error?: string }>;
  /** Optional field-size cap check. CF passes apps/main/src/lib/limits;
   *  Node currently passes nothing. */
  validateAgentLimits?: (body: unknown) => { ok: boolean; error?: string };
  /** Active-sessions guard for DELETE — true means "refuse with 409". */
  hasActiveSessionsByAgent?: (
    tenantId: string,
    agentId: string,
  ) => Promise<boolean>;
  /** Active-evals guard for DELETE — CF blocks while runs target this
   *  agent. Node returns false (no eval runner yet). */
  hasActiveEvalsByAgent?: (
    tenantId: string,
    agentId: string,
  ) => Promise<boolean>;
  /** Runs after an agent row was hard-deleted, to release resources that
   *  belonged to it (Node: the agent's persistent cloud computer). The
   *  delete has already happened — a failure here is the host's to log and
   *  retry, and never changes the response. */
  onAgentDeleted?: (tenantId: string, agentId: string) => Promise<void>;
  /** Runs after an agent was archived (Node: stop, but keep, its computer).
   *  Same contract as `onAgentDeleted`. */
  onAgentArchived?: (tenantId: string, agentId: string) => Promise<void>;
  /** Pre-create gate, mirroring sessions' lifecycle.preCreateGate: return
   *  null to proceed, { status, body } to short-circuit. Node wires the
   *  MAX_AGENTS_PER_TENANT cap (and later billing entitlements) here. */
  preCreateGate?: (input: {
    tenantId: string;
  }) => Promise<{ status: number; body: unknown } | null>;
  /** When true (auth-enabled deployments), grant approvals REQUIRE a
   *  verified user identity on the request — the client-supplied
   *  approved_by fallback is refused so audit attribution can't be
   *  spoofed by a tenant-scoped legacy API key. Auth-disabled dev keeps
   *  the fallback (no identity exists to verify). */
  requireVerifiedApprover?: boolean;
  /** Called after an ambient rule is created over REST. Node uses it to
   *  switch agent memory on (each firing is a fresh session, so memory is
   *  the only continuity) — same helper the create_ambient_rule tool runs. */
  /** Runs after POST /v1/agents/:id changed the agent (version bumped).
   *  Node carries the change's engine keys into the agent's open sessions.
   *  Errors are logged and never change the response. */
  onAgentUpdated?: (input: {
    tenantId: string;
    before: AgentConfig;
    after: AgentConfig;
  }) => Promise<void>;
  /** POST /v1/agents/:id/refresh-sessions. Absent → 404. Returns the
   *  refresh report, or `{ error }` for a bad request. */
  refreshOpenSessions?: (input: {
    tenantId: string;
    agent: AgentConfig;
    fields?: string[];
    omaKeys?: string[];
    detachSkills?: string[];
  }) => Promise<Record<string, unknown> | { error: string }>;
  onAmbientRuleCreated?: (input: {
    tenantId: string;
    agentId: string;
    ruleId: string;
  }) => Promise<void>;
}

export function buildAgentRoutes(deps: AgentRoutesDeps) {
  const app = new Hono<Vars>();
  app.route("/", buildAmbientWebhookRoutes(deps));

  // POST /v1/agents — create
  app.post("/", async (c) => {
    const services = resolveServices(deps.services, c);
    const raw = await c.req.json<{
      name: string;
      model: string | { id: string; speed?: "standard" | "fast" };
      system?: string;
      tools?: AgentConfig["tools"];
      description?: string;
      mcp_servers?: AgentConfig["mcp_servers"];
      skills?: AgentConfig["skills"];
      multiagent?: { type: "coordinator"; agents: unknown[] } | null;
      metadata?: Record<string, unknown>;
      _oma?: {
        aux_model?: string | { id: string; speed?: "standard" | "fast" };
        harness?: string;
        sdk_tools?: SdkToolsMode;
        allowed_harnesses?: string[];
        reasoning_level?: ReasoningLevel;
        memory?: AgentMemoryConfig;
        mcp_tool_loading?: McpToolLoading;
        vault_mcp_servers?: VaultMcpServersMode;
        runtime_binding?: AgentConfig["runtime_binding"];
        appendable_prompts?: string[];
      };
    }>();

    const ma = multiagentToCallableAgents(raw.multiagent);
    if (ma.error) return c.json({ error: ma.error }, 422);

    const rlError = invalidReasoningLevel(raw._oma?.reasoning_level);
    if (rlError) return c.json({ error: rlError }, 400);
    const memError = invalidMemoryConfig(raw._oma?.memory);
    if (memError) return c.json({ error: memError }, 400);
    const mtlError = invalidMcpToolLoading(raw._oma?.mcp_tool_loading);
    if (mtlError) return c.json({ error: mtlError }, 400);
    const vmsError = invalidVaultMcpServers(raw._oma?.vault_mcp_servers);
    if (vmsError) return c.json({ error: vmsError }, 400);
    const sdkToolsError = invalidSdkTools(raw._oma?.sdk_tools) ?? invalidAllowedHarnesses(raw._oma?.allowed_harnesses);
    if (sdkToolsError) return c.json({ error: sdkToolsError }, 400);
    const mcpCtxError = invalidMcpServerSessionContext(raw.mcp_servers);
    if (mcpCtxError) return c.json({ error: mcpCtxError }, 400);

    const body = {
      ...raw,
      callable_agents: ma.list,
      aux_model: raw._oma?.aux_model,
      harness: raw._oma?.harness,
      sdk_tools: raw._oma?.sdk_tools,
      allowed_harnesses: raw._oma?.allowed_harnesses,
      reasoning_level: raw._oma?.reasoning_level,
      memory: raw._oma?.memory,
      mcp_tool_loading: raw._oma?.mcp_tool_loading,
      vault_mcp_servers: raw._oma?.vault_mcp_servers,
      runtime_binding: raw._oma?.runtime_binding,
      appendable_prompts: raw._oma?.appendable_prompts,
    };

    if (!body.name) return c.json({ error: "name is required" }, 400);
    if (!body.runtime_binding && !body.model) {
      return c.json({ error: "model is required for cloud agents" }, 400);
    }

    if (deps.validateAgentLimits) {
      const limitCheck = deps.validateAgentLimits(body);
      if (!limitCheck.ok) return c.json({ error: limitCheck.error }, 400);
    }

    const tenantId = c.var.tenant_id;

    if (deps.preCreateGate) {
      const gate = await deps.preCreateGate({ tenantId });
      if (gate) return c.json(gate.body as object, gate.status as 403);
    }

    // Create-once doctrine: an ACTIVE agent with the exact same name is
    // almost always an accident — LLM-driven create flows (console setup,
    // create-agent skill) re-creating on refinement instead of updating
    // (the "general ops agent" triplets: three near-identical rows minted
    // minutes apart). Refuse with 409 and point at the existing row.
    // Deliberate copies opt out with metadata.allow_duplicate_name.
    if (body.metadata?.allow_duplicate_name !== true) {
      const wanted = body.name.trim().toLowerCase();
      const page = await services.agents.listPage({
        tenantId,
        limit: 100,
        q: body.name.trim(),
        status: "active",
      });
      const existing = page.items.find(
        (a) => a.name.trim().toLowerCase() === wanted,
      );
      if (existing) {
        return c.json(
          {
            error:
              `An active agent named "${body.name}" already exists (${existing.id}). ` +
              "Update that agent instead, choose a different name, or pass " +
              "metadata.allow_duplicate_name: true to create a deliberate copy.",
          },
          409,
        );
      }
    }

    const isLocalRuntime = !!body.runtime_binding;
    if (!isLocalRuntime && deps.validateModel) {
      const r = await deps.validateModel(tenantId, body.model);
      if (!r.valid) return c.json({ error: r.error }, 400);
      if (body.aux_model !== undefined) {
        const aux = body.aux_model ?? body.model;
        const ar = await deps.validateModel(tenantId, aux);
        if (!ar.valid) return c.json({ error: `aux_model: ${ar.error}` }, 400);
      }
    }

    const row = await services.agents.create({
      tenantId,
      input: {
        name: body.name,
        model: body.model ?? "",
        system: body.system,
        tools: body.tools,
        harness: body.harness,
        sdk_tools: body.sdk_tools,
        allowed_harnesses: body.allowed_harnesses,
        description: body.description,
        mcp_servers: body.mcp_servers,
        skills: body.skills,
        callable_agents: body.callable_agents,
        metadata: body.metadata,
        aux_model: body.aux_model,
        reasoning_level: body.reasoning_level,
        memory: body.memory,
        mcp_tool_loading: body.mcp_tool_loading,
        vault_mcp_servers: body.vault_mcp_servers,
        appendable_prompts: body.appendable_prompts,
        runtime_binding: body.runtime_binding,
        enable_general_subagent: (body as { enable_general_subagent?: boolean })
          .enable_general_subagent,
      },
    });
    return c.json(toApiAgent(row), 201);
  });

  // GET /v1/agents — cursor-paginated list
  app.get("/", async (c) => {
    const services = resolveServices(deps.services, c);
    const limitStr = c.req.query("limit");
    const limit = limitStr ? Math.min(Math.max(1, Number(limitStr)), 100) : 50;
    const cursor = c.req.query("cursor") ?? undefined;
    const includeArchivedRaw = c.req.query("include_archived");
    const includeArchived = includeArchivedRaw === "true";
    const q = c.req.query("q") ?? undefined;

    // status: enum filter on archive state. Whitelist strictly — any
    // unknown value is a 400, NOT a silent fallback to "any". Allowing
    // arbitrary strings here would mask client bugs (typo'd "active "
    // returning every row looks like a feature).
    const statusRaw = c.req.query("status");
    let status: "active" | "archived" | "any" | undefined;
    if (statusRaw !== undefined) {
      if (statusRaw === "active" || statusRaw === "archived" || statusRaw === "any") {
        status = statusRaw;
      } else {
        return c.json(
          {
            error: {
              type: "invalid_request_error",
              code: "invalid_status",
              message: `Invalid status '${statusRaw}'; expected one of active|archived|any.`,
            },
          },
          400,
        );
      }
    }

    // created_after / created_before: ISO timestamps → epoch ms. Reject
    // unparseable values explicitly so the client knows it's a malformed
    // request, not just "no results".
    const parseMs = (
      raw: string | undefined,
      field: string,
    ): { value: number | undefined; err?: Response } => {
      if (raw === undefined) return { value: undefined };
      const ms = Date.parse(raw);
      if (Number.isNaN(ms)) {
        return {
          value: undefined,
          err: c.json(
            {
              error: {
                type: "invalid_request_error",
                code: "invalid_timestamp",
                message: `Invalid ${field} '${raw}'; expected ISO-8601 timestamp.`,
              },
            },
            400,
          ),
        };
      }
      return { value: ms };
    };
    const createdAfterRes = parseMs(c.req.query("created_after"), "created_after");
    if (createdAfterRes.err) return createdAfterRes.err;
    const createdBeforeRes = parseMs(c.req.query("created_before"), "created_before");
    if (createdBeforeRes.err) return createdBeforeRes.err;

    const page = await services.agents.listPage({
      tenantId: c.var.tenant_id,
      limit,
      ...(cursor ? { cursor } : {}),
      // Prefer the new `status` filter. Keep includeArchived as a back-
      // compat fallback (used by older console builds that only know the
      // checkbox). The service layer maps includeArchived→status when
      // status is unset, so passing both is fine.
      ...(status !== undefined ? { status } : {}),
      ...(includeArchivedRaw !== undefined ? { includeArchived } : {}),
      ...(q ? { q } : {}),
      ...(createdAfterRes.value !== undefined
        ? { createdAfter: createdAfterRes.value }
        : {}),
      ...(createdBeforeRes.value !== undefined
        ? { createdBefore: createdBeforeRes.value }
        : {}),
    });
    return c.json({
      data: page.items.map(toApiAgent),
      ...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
      has_more: !!page.nextCursor,
    });
  });

  // GET /v1/agents/:id/ambient-rules — list ambient wake rules
  app.get("/:id/ambient-rules", async (c) => {
    const services = resolveServices(deps.services, c);
    const tenantId = c.var.tenant_id;
    const agentId = c.req.param("id");
    const agent = await services.agents.get({ tenantId, agentId });
    if (!agent) return c.json({ error: "Agent not found" }, 404);
    const rules = await services.ambientRules.listByAgent({ tenantId, agentId });
    return c.json({ data: rules.map(toApiAmbientRule) });
  });

  // POST /v1/agents/:id/ambient-rules — create ambient wake rule
  app.post("/:id/ambient-rules", async (c) => {
    const services = resolveServices(deps.services, c);
    const tenantId = c.var.tenant_id;
    const agentId = c.req.param("id");
    const agent = await services.agents.get({ tenantId, agentId });
    if (!agent) return c.json({ error: "Agent not found" }, 404);
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return c.json({ error: "Request body must be an object" }, 400);
    }
    try {
      const row = await services.ambientRules.create({
        tenantId,
        agentId,
        input: {
          ...(raw as Record<string, unknown>),
          created_by:
            typeof c.var.user_id === "string"
              ? c.var.user_id
              : (raw as { created_by?: string }).created_by,
        } as Parameters<typeof services.ambientRules.create>[0]["input"],
      });
      // Runtime side effects of a new rule (Node: memory auto-enable). The
      // rule exists either way — a failed hook must not fail the create.
      await deps.onAmbientRuleCreated?.({ tenantId, agentId, ruleId: row.id }).catch((err) => {
        console.warn("[agents] onAmbientRuleCreated failed", err);
      });
      return c.json(toApiAmbientRule(row), 201);
    } catch (err) {
      if (err instanceof TypeError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  // GET /v1/agents/:id/ambient-rules/:ruleId — fetch ambient wake rule
  app.get("/:id/ambient-rules/:ruleId", async (c) => {
    const services = resolveServices(deps.services, c);
    const tenantId = c.var.tenant_id;
    const agentId = c.req.param("id");
    const ruleId = c.req.param("ruleId");
    const agent = await services.agents.get({ tenantId, agentId });
    if (!agent) return c.json({ error: "Agent not found" }, 404);
    const row = await services.ambientRules.get({ tenantId, agentId, ruleId });
    if (!row) return c.json({ error: "Ambient rule not found" }, 404);
    return c.json(toApiAmbientRule(row));
  });

  // PATCH/PUT /v1/agents/:id/ambient-rules/:ruleId — update ambient wake rule
  const updateAmbientRule = async (
    c: import("hono").Context<Vars, "/:id/ambient-rules/:ruleId">,
  ): Promise<Response> => {
    const services = resolveServices(deps.services, c);
    const tenantId = c.var.tenant_id;
    const agentId = c.req.param("id");
    const ruleId = c.req.param("ruleId");
    const agent = await services.agents.get({ tenantId, agentId });
    if (!agent) return c.json({ error: "Agent not found" }, 404);
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return c.json({ error: "Request body must be an object" }, 400);
    }
    try {
      const row = await services.ambientRules.update({
        tenantId,
        agentId,
        ruleId,
        input: raw as Parameters<typeof services.ambientRules.update>[0]["input"],
      });
      return c.json(toApiAmbientRule(row));
    } catch (err) {
      if (err instanceof AmbientRuleNotFoundError) {
        return c.json({ error: "Ambient rule not found" }, 404);
      }
      if (err instanceof TypeError) return c.json({ error: err.message }, 400);
      throw err;
    }
  };
  app.patch("/:id/ambient-rules/:ruleId", updateAmbientRule);
  app.put("/:id/ambient-rules/:ruleId", updateAmbientRule);

  // DELETE /v1/agents/:id/ambient-rules/:ruleId — disable/remove ambient wake rule
  app.delete("/:id/ambient-rules/:ruleId", async (c) => {
    const services = resolveServices(deps.services, c);
    const tenantId = c.var.tenant_id;
    const agentId = c.req.param("id");
    const ruleId = c.req.param("ruleId");
    const agent = await services.agents.get({ tenantId, agentId });
    if (!agent) return c.json({ error: "Agent not found" }, 404);
    try {
      await services.ambientRules.delete({ tenantId, agentId, ruleId });
      return c.json({ type: "ambient_rule_deleted", id: ruleId });
    } catch (err) {
      if (err instanceof AmbientRuleNotFoundError) {
        return c.json({ error: "Ambient rule not found" }, 404);
      }
      throw err;
    }
  });

  // GET /v1/agents/:id/grants — active baseline grant + version history.
  // Read surface for the console Access tab. 404s when the runtime hasn't
  // wired a PermissionGrantService (legacy fixtures).
  app.get("/:id/grants", async (c) => {
    const services = resolveServices(deps.services, c);
    if (!services.permissionGrants) {
      return c.json({ error: "Permission grants not available" }, 404);
    }
    const tenantId = c.var.tenant_id;
    const agentId = c.req.param("id");
    const agent = await services.agents.get({ tenantId, agentId });
    if (!agent) return c.json({ error: "Agent not found" }, 404);
    const [baseline, versions] = await Promise.all([
      services.permissionGrants.getBaseline({ tenantId, agentId }),
      services.permissionGrants.listBaselineVersions({ tenantId, agentId }),
    ]);
    return c.json({ baseline, versions });
  });

  // PUT /v1/agents/:id/grants/baseline — write the next baseline version.
  // Append-only: every call (rule change or enable flip) creates version+1
  // stamped with the approver. Takes effect on sessions created afterward —
  // running sessions keep their pinned snapshot by design.
  app.put("/:id/grants/baseline", async (c) => {
    const services = resolveServices(deps.services, c);
    if (!services.permissionGrants) {
      return c.json({ error: "Permission grants not available" }, 404);
    }
    const tenantId = c.var.tenant_id;
    const agentId = c.req.param("id");
    const agent = await services.agents.get({ tenantId, agentId });
    if (!agent) return c.json({ error: "Agent not found" }, 404);
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return c.json({ error: "Request body must be an object" }, 400);
    }
    const body = raw as {
      rules?: unknown;
      enabled?: unknown;
      approved_by?: unknown;
    };
    const verifiedUser =
      typeof c.var.user_id === "string" && c.var.user_id ? c.var.user_id : "";
    if (deps.requireVerifiedApprover && !verifiedUser) {
      return c.json(
        {
          error:
            "user-scoped credential required: grant approvals need verified attribution — regenerate your API key (legacy keys lack user_id) or sign in with a session cookie",
        },
        403,
      );
    }
    const approvedBy =
      verifiedUser ||
      (typeof body.approved_by === "string" ? body.approved_by : "");
    if (!approvedBy) {
      return c.json(
        { error: "approved_by is required (no authenticated user on request)" },
        400,
      );
    }
    try {
      const row = await services.permissionGrants.setBaseline({
        tenantId,
        agentId,
        rules: body.rules ?? [],
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        approvedBy,
      });
      return c.json(row, 201);
    } catch (err) {
      if (err instanceof TypeError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  // GET /v1/agents/:id — get
  app.get("/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    const row = await services.agents.get({
      tenantId: c.var.tenant_id,
      agentId: c.req.param("id"),
    });
    if (!row) return c.json({ error: "Agent not found" }, 404);
    return c.json(toApiAgent(row));
  });

  // POST/PUT /v1/agents/:id — update
  const updateAgent = async (
    c: import("hono").Context<Vars, "/:id">,
  ): Promise<Response> => {
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    const tenantId = c.var.tenant_id;
    const existing = await services.agents.get({ tenantId, agentId: id });
    if (!existing) return c.json({ error: "Agent not found" }, 404);

    const raw = (await c.req.json()) as {
      name?: string;
      model?: string | { id: string; speed?: "standard" | "fast" };
      system?: string | null;
      tools?: AgentConfig["tools"];
      description?: string | null;
      mcp_servers?: AgentConfig["mcp_servers"] | null;
      skills?: AgentConfig["skills"] | null;
      multiagent?: { type: "coordinator"; agents: unknown[] } | null;
      metadata?: Record<string, unknown>;
      version?: number;
      _oma?: {
        aux_model?: string | { id: string; speed?: "standard" | "fast" } | null;
        harness?: string;
        sdk_tools?: SdkToolsMode | null;
        allowed_harnesses?: string[] | null;
        reasoning_level?: ReasoningLevel | null;
        memory?: AgentMemoryConfig | null;
        mcp_tool_loading?: McpToolLoading | null;
        vault_mcp_servers?: VaultMcpServersMode | null;
        runtime_binding?: AgentConfig["runtime_binding"] | null;
        appendable_prompts?: string[] | null;
      };
    };

    let callableAgents: AgentConfig["callable_agents"] | null | undefined;
    if (raw.multiagent === null) {
      callableAgents = null;
    } else if (raw.multiagent !== undefined) {
      const ma = multiagentToCallableAgents(raw.multiagent);
      if (ma.error) return c.json({ error: ma.error }, 422);
      callableAgents = ma.list;
    }

    const rlError = invalidReasoningLevel(raw._oma?.reasoning_level);
    if (rlError) return c.json({ error: rlError }, 400);
    const memError = invalidMemoryConfig(raw._oma?.memory);
    if (memError) return c.json({ error: memError }, 400);
    const mtlError = invalidMcpToolLoading(raw._oma?.mcp_tool_loading);
    if (mtlError) return c.json({ error: mtlError }, 400);
    const vmsError = invalidVaultMcpServers(raw._oma?.vault_mcp_servers);
    if (vmsError) return c.json({ error: vmsError }, 400);
    const sdkToolsError = invalidSdkTools(raw._oma?.sdk_tools) ?? invalidAllowedHarnesses(raw._oma?.allowed_harnesses);
    if (sdkToolsError) return c.json({ error: sdkToolsError }, 400);
    const mcpCtxError = invalidMcpServerSessionContext(raw.mcp_servers);
    if (mcpCtxError) return c.json({ error: mcpCtxError }, 400);

    const body = {
      ...raw,
      callable_agents: callableAgents,
      aux_model: raw._oma?.aux_model,
      harness: raw._oma?.harness,
      sdk_tools: raw._oma?.sdk_tools,
      allowed_harnesses: raw._oma?.allowed_harnesses,
      reasoning_level: raw._oma?.reasoning_level,
      memory: raw._oma?.memory,
      mcp_tool_loading: raw._oma?.mcp_tool_loading,
      vault_mcp_servers: raw._oma?.vault_mcp_servers,
      runtime_binding: raw._oma?.runtime_binding,
      appendable_prompts: raw._oma?.appendable_prompts,
    };

    if (deps.validateAgentLimits) {
      const limitCheck = deps.validateAgentLimits(body);
      if (!limitCheck.ok) return c.json({ error: limitCheck.error }, 400);
    }

    const effectiveBinding =
      body.runtime_binding === null
        ? null
        : (body.runtime_binding ?? existing.runtime_binding);
    const isLocalRuntime = !!effectiveBinding;

    if (!isLocalRuntime && deps.validateModel && body.model !== undefined) {
      const eff = body.model ?? existing.model;
      const r = await deps.validateModel(tenantId, eff);
      if (!r.valid) return c.json({ error: r.error }, 400);
    }
    if (!isLocalRuntime && deps.validateModel && body.aux_model !== undefined) {
      const aux =
        body.aux_model === null ? undefined : (body.aux_model ?? existing.aux_model);
      if (aux !== undefined) {
        const ar = await deps.validateModel(tenantId, aux);
        if (!ar.valid) return c.json({ error: `aux_model: ${ar.error}` }, 400);
      }
    }

    try {
      const row = await services.agents.update({
        tenantId,
        agentId: id,
        expectedVersion: body.version,
        input: {
          name: body.name,
          model: body.model,
          system: body.system,
          tools: body.tools,
          harness: body.harness,
          sdk_tools: body.sdk_tools,
          allowed_harnesses: body.allowed_harnesses,
          description: body.description,
          mcp_servers: body.mcp_servers,
          skills: body.skills,
          callable_agents: body.callable_agents,
          metadata: body.metadata,
          aux_model: body.aux_model,
          reasoning_level: body.reasoning_level,
          memory: body.memory,
          mcp_tool_loading: body.mcp_tool_loading,
          vault_mcp_servers: body.vault_mcp_servers,
          appendable_prompts: body.appendable_prompts,
          runtime_binding: body.runtime_binding,
          enable_general_subagent: (body as { enable_general_subagent?: boolean })
            .enable_general_subagent,
        },
      });
      if (deps.onAgentUpdated && row.version !== existing.version) {
        // Open sessions froze the agent at creation; the host carries the
        // engine keys of this change into them before the reply, so the
        // caller's next message already runs on the new config. Never
        // changes the response.
        try {
          await deps.onAgentUpdated({ tenantId, before: existing, after: row });
        } catch (err) {
          console.warn("[agents] onAgentUpdated failed", err);
        }
      }
      return c.json(toApiAgent(row));
    } catch (err) {
      if (err instanceof AgentVersionMismatchError) {
        return c.json(
          { error: "Version mismatch. Agent has been updated since you last read it." },
          409,
        );
      }
      if (err instanceof AgentNotFoundError) {
        return c.json({ error: "Agent not found" }, 404);
      }
      throw err;
    }
  };
  app.post("/:id", updateAgent);
  app.put("/:id", updateAgent);

  // POST /v1/agents/:id/refresh-sessions — carry the agent's current
  // prompt / skills / `_oma` engine keys into its OPEN sessions (each froze
  // the agent at creation). Body (all optional):
  //   { fields?: ("system"|"skills"|"oma")[], oma_keys?: string[], detach_skills?: string[] }
  // Merge rules live with the host (main-node lib/session-refresh.ts).
  app.post("/:id/refresh-sessions", async (c) => {
    if (!deps.refreshOpenSessions) return c.json({ error: "Not supported on this server" }, 404);
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    const tenantId = c.var.tenant_id;
    const agent = await services.agents.get({ tenantId, agentId: id });
    if (!agent) return c.json({ error: "Agent not found" }, 404);
    let raw: { fields?: unknown; oma_keys?: unknown; detach_skills?: unknown } = {};
    const text = await c.req.text();
    if (text.trim()) {
      try {
        raw = JSON.parse(text);
      } catch {
        return c.json({ error: "body must be JSON" }, 400);
      }
    }
    const strings = (v: unknown, name: string): string[] | undefined | string => {
      if (v === undefined || v === null) return undefined;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) return `${name} must be a list of strings`;
      return v as string[];
    };
    const fields = strings(raw.fields, "fields");
    const omaKeys = strings(raw.oma_keys, "oma_keys");
    const detach = strings(raw.detach_skills, "detach_skills");
    for (const v of [fields, omaKeys, detach]) if (typeof v === "string") return c.json({ error: v }, 400);
    const result = await deps.refreshOpenSessions({
      tenantId,
      agent,
      fields: fields as string[] | undefined,
      omaKeys: omaKeys as string[] | undefined,
      detachSkills: detach as string[] | undefined,
    });
    if ("error" in result) return c.json({ error: result.error }, 400);
    return c.json(result);
  });

  // GET /v1/agents/:id/versions — list all versions
  app.get("/:id/versions", async (c) => {
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    const tenantId = c.var.tenant_id;
    const exists = await services.agents.get({ tenantId, agentId: id });
    if (!exists) return c.json({ error: "Agent not found" }, 404);
    const versions = await services.agents.listVersions({ tenantId, agentId: id });
    const data = versions
      .map((v) => formatAgent(v.snapshot))
      .sort((a, b) => a.version - b.version);
    return c.json({ data });
  });

  // GET /v1/agents/:id/setup_session — the agent's most recent resumable
  // setup session (metadata.oma_setup), so the console's "Setup chat" button
  // can reopen the original conversation instead of starting a fresh one.
  // Setup is almost always an agent's first session, so scan oldest-first
  // (ambient-heavy agents pile up newer sessions on top of it).
  app.get("/:id/setup_session", async (c) => {
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    const tenantId = c.var.tenant_id;
    const exists = await services.agents.get({ tenantId, agentId: id });
    if (!exists) return c.json({ error: "Agent not found" }, 404);
    const rows = await services.sessions.list({
      tenantId,
      agentId: id,
      order: "asc",
      limit: 200,
    });
    const setup = rows
      .filter((s) => s.metadata?.oma_setup === true && s.status !== "terminated")
      .pop();
    return c.json({
      data: setup ? { id: setup.id, status: setup.status, created_at: setup.created_at } : null,
    });
  });

  // GET /v1/agents/:id/versions/:version
  app.get("/:id/versions/:version", async (c) => {
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    const v = parseInt(c.req.param("version"), 10);
    if (Number.isNaN(v)) return c.json({ error: "Version not found" }, 404);
    const row = await services.agents.getVersion({
      tenantId: c.var.tenant_id,
      agentId: id,
      version: v,
    });
    if (!row) return c.json({ error: "Version not found" }, 404);
    return c.json(formatAgent(row.snapshot));
  });

  // POST /v1/agents/:id/archive
  app.post("/:id/archive", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      const row = await services.agents.archive({
        tenantId: c.var.tenant_id,
        agentId: c.req.param("id"),
      });
      try {
        await deps.onAgentArchived?.(c.var.tenant_id, c.req.param("id"));
      } catch {
        // The agent is archived; resource cleanup is the host's to retry.
      }
      return c.json(toApiAgent(row));
    } catch (err) {
      if (err instanceof AgentNotFoundError) {
        return c.json({ error: "Agent not found" }, 404);
      }
      throw err;
    }
  });

  // DELETE /v1/agents/:id
  app.delete("/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    const tenantId = c.var.tenant_id;
    const existing = await services.agents.get({ tenantId, agentId: id });
    if (!existing) return c.json({ error: "Agent not found" }, 404);

    if (deps.hasActiveSessionsByAgent) {
      const has = await deps.hasActiveSessionsByAgent(tenantId, id);
      if (has) {
        return c.json(
          {
            error:
              "Cannot delete agent with active sessions. Archive or delete sessions first.",
          },
          409,
        );
      }
    }

    if (deps.hasActiveEvalsByAgent) {
      const has = await deps.hasActiveEvalsByAgent(tenantId, id);
      if (has) {
        return c.json(
          {
            error:
              "Cannot delete agent with active eval runs. Wait for them to finish first.",
          },
          409,
        );
      }
    }

    await services.agents.delete({ tenantId, agentId: id });
    try {
      await deps.onAgentDeleted?.(tenantId, id);
    } catch {
      // The agent is deleted; resource cleanup is the host's to retry.
    }
    return c.json({ type: "agent_deleted", id });
  });

  return app;
}
