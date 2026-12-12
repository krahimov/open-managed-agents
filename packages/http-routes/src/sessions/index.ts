// Sessions routes — runtime-agnostic mount over the SessionRouter.
//
// CF wires SessionRouter = CfSessionRouter (DO RPC); Node wires
// SessionRouter = NodeSessionRouter (in-process registry + SQL log +
// hub). Routes here never know about SessionDO bindings, R2, or
// node:fs — those concerns live in the runtime adapters and the
// optional CF-only callbacks in `deps`.
//
// The complex session-create flow (USAGE_METER gate, GitHub fast-path
// token mint, refreshProviderCredentialsForSession, R2 file copy on
// resource attach, R2 outputs cascade-delete) is plumbed through
// optional `deps.lifecycle` hooks so the package can stay environment-
// neutral while preserving CF wire shape.

import { Hono } from "hono";
import { nanoid } from "nanoid";
import type { Context } from "hono";
import {
  generateFileId,
  generateEventId,
  guessSessionOutputMime,
  isSafeSessionOutputPath,
  REASONING_LEVELS,
  isReasoningLevel,
  withVaultMcpServers,
} from "@open-managed-agents/shared";
import type {
  AgentConfig,
  ContentBlock,
  CredentialConfig,
  EnvironmentConfig,
  SessionEvent,
  SessionResource,
  UserMessageEvent,
} from "@open-managed-agents/shared";
import {
  SessionArchivedError,
  SessionMemoryStoreMaxExceededError,
  SessionNotFoundError,
  SessionResourceMaxExceededError,
  SessionResourceNotFoundError,
} from "@open-managed-agents/sessions-store";
import type { SessionRouter, SessionInitParams } from "@open-managed-agents/session-runtime";
import type { RouteServices, RouteServicesArg } from "../types";
import { resolveServices } from "../types";

interface Vars {
  Variables: { tenant_id: string; user_id?: string };
}

const ALLOWED_EVENT_TYPES = new Set<string>([
  "user.message",
  "user.interrupt",
  "user.tool_confirmation",
  "user.custom_tool_result",
  "user.define_outcome",
]);

interface BlobObjectListing {
  filename: string;
  size_bytes: number;
  uploaded_at: string;
  media_type: string;
}

export interface OutputsAdapter {
  /** Listing for GET /v1/sessions/:id/outputs. */
  list(tenantId: string, sessionId: string): Promise<BlobObjectListing[] | null>;
  /** Streaming download for GET /v1/sessions/:id/outputs/:filename. */
  read(
    tenantId: string,
    sessionId: string,
    filename: string,
  ): Promise<{
    body: ReadableStream<Uint8Array> | ArrayBuffer;
    size: number;
    contentType: string;
  } | null>;
  /** Cascade-delete on session DELETE — best-effort. */
  deleteAll(tenantId: string, sessionId: string): Promise<void>;
}

export interface SessionLifecycleHooks {
  /**
   * Agent-level memory (`_oma.memory.mode`): attach the agent's own memory
   * store to the new session — `shared` per agent, `per_user` per (agent,
   * principal). Runs after the row exists and BEFORE runtime init so the
   * store is mounted on turn 1. Composes with explicit env / session
   * attachments (those add stores; this governs the agent's own). Absent
   * on runtimes without the hook. Failures are logged and never block
   * session creation.
   */
  attachAgentMemory?: (input: {
    tenantId: string;
    sessionId: string;
    agentId: string;
    agentSnapshot: AgentConfig;
    /** Session metadata as created (setup sessions are skipped). */
    metadata?: Record<string, unknown>;
    /** Calling principal for per_user partitioning (user id or API key id). */
    principalId?: string;
  }) => Promise<void>;
  /** Pre-create gate (USAGE_METER.canStartSandbox). Returns null to
   *  proceed; { status, body } to short-circuit. */
  preCreateGate?: (input: {
    tenantId: string;
    agentId: string;
    isLocalRuntime: boolean;
  }) => Promise<{ status: number; body: unknown } | null>;
  /** Refresh provider-tagged credentials for the given vault set + return
   *  any session.warning events to inject. CF: refreshProviderCredentialsForSession.
   *  Node: returns []. */
  refreshSessionCredentials?: (input: {
    tenantId: string;
    agentId: string;
    vaultIds: string[];
  }) => Promise<SessionEvent[]>;
  /** GitHub binding fast-path: per-repo, mint a fresh installation token
   *  + return the matching vault id to attach. */
  githubBindingFastPath?: (input: {
    tenantId: string;
    repoUrl: string;
  }) => Promise<{ token: string; vaultId: string } | null>;
  /** Per-session daily-cap + per-minute rate-limit on session create. */
  preCreateRateLimit?: (input: {
    tenantId: string;
  }) => Promise<{ status: number; body: unknown } | null>;
  /** Best-effort daemon dispose forward (CF RuntimeRoom). Called on DELETE. */
  notifyDaemonDispose?: (input: {
    runtimeId: string;
    sessionId: string;
  }) => Promise<void>;
  /** Resolve {file_id} ContentBlocks to inline base64 + return mount ids
   *  for the sandbox. CF: reads bytes from FILES_BUCKET. Node: returns
   *  blocks unchanged (file_id resolution lands in the Node port later). */
  resolveFileIds?: (input: {
    tenantId: string;
    blocks: ContentBlock[];
  }) => Promise<{ blocks: ContentBlock[]; mountFileIds: string[] }>;
  /** Copy a file from the global filesBlob into a per-session scope on
   *  POST /v1/sessions resources. CF: R2 copy. Node: filesystem copy
   *  or alias. */
  cloneSessionFile?: (input: {
    tenantId: string;
    sessionId: string;
    sourceFileId: string;
  }) => Promise<{
    fileId: string;
    filename: string;
    mediaType: string;
    sizeBytes: number;
  } | null>;
  /** Delete a session's blob storage (R2 prefix or local files) on
   *  session DELETE. */
  cascadeDeleteFiles?: (input: {
    tenantId: string;
    sessionId: string;
  }) => Promise<void>;
  /** Promote a sandbox path to a first-class file_id (POST /sessions/:id/files). */
  promoteSandboxFile?: (input: {
    tenantId: string;
    sessionId: string;
    sandboxPath: string;
    filename: string;
    mediaType: string;
    downloadable: boolean;
    bytes: ArrayBuffer;
  }) => Promise<unknown>;
}

/** What an `Idempotency-Key` claim found (see SessionEventIdempotencyStore). */
export type SessionEventIdempotencyBegin =
  /** `claimId` is the same for every request that works on this claim (the
   *  first one, and one that took it over after a crash). `lease` is this
   *  request's own: only the current lease can settle the claim. */
  | { state: "new"; claimId: string; lease: string }
  | { state: "replay"; status: number; body: string; contentType: string | null }
  | { state: "in_progress" }
  | { state: "mismatch" };

/**
 * Persisted record of `Idempotency-Key` on POST /v1/sessions/:id/events,
 * per (tenant, session, key), for the store's window (Node: 24 h).
 * `begin` claims the key (or reports what an earlier request left);
 * `finish` stores the response the claiming request returned; `release`
 * frees a claim whose request provably appended nothing; `abandon` keeps the
 * claim (and its event ids) but lets the next repeat take it over at once.
 * All three do nothing when another request has since taken the claim over.
 */
export interface SessionEventIdempotencyStore {
  begin(input: {
    tenantId: string;
    sessionId: string;
    key: string;
    fingerprint: string;
    /** A repeat may take over a claim its request abandoned (process died). */
    takeover?: boolean;
  }): Promise<SessionEventIdempotencyBegin>;
  finish(input: {
    tenantId: string;
    sessionId: string;
    key: string;
    lease: string;
    status: number;
    body: string;
    contentType: string | null;
  }): Promise<void>;
  release(input: { tenantId: string; sessionId: string; key: string; lease: string }): Promise<void>;
  abandon(input: { tenantId: string; sessionId: string; key: string; lease: string }): Promise<void>;
}

/** Events the runtime's input queue stores once per event id, so appending
 *  them again under the same id is a no-op. */
const ID_DEDUPED_EVENT_TYPES = new Set(["user.message", "user.tool_confirmation", "user.custom_tool_result"]);

/** An Idempotency-Key: 1–255 printable ASCII characters. */
const IDEMPOTENCY_KEY = /^[\x20-\x7E]{1,255}$/;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface SessionRoutesDeps {
  services: RouteServicesArg;
  /** Per-request SessionRouter — CF resolves per-tenant; Node returns
   *  the singleton router built at process start. */
  router: SessionRouter | ((c: Context) => SessionRouter);
  /** Environment lookup for session create. Returns the snapshot the
   *  runtime needs at /init. */
  loadEnvironment?: (input: {
    tenantId: string;
    environmentId: string;
  }) => Promise<EnvironmentConfig | null>;
  /** Local-runtime sentinel — cloud sessions require explicit env_id. */
  localRuntimeEnvId?: string;
  /** Vault credential bundling for /init. Both runtimes read from
   *  services.credentials but we keep it pluggable for future variants. */
  fetchVaultCredentials?: (input: {
    tenantId: string;
    vaultIds: string[];
  }) => Promise<Array<{ vault_id: string; credentials: CredentialConfig[] }>>;
  /** Outputs surface — CF wraps R2; Node wraps the local FS in
   *  outputsRoot. Null disables /outputs routes. */
  outputs?: OutputsAdapter | null;
  /** Optional debug-token gate for POST /v1/sessions/:id/__debug_recovery__.
   *  When unset the route 404s. */
  debugRecoveryToken?: string;
  /** CF lifecycle hooks (USAGE_METER, refresh, fast-path, etc.). All
   *  optional — Node leaves them undefined and the package degrades
   *  gracefully (no-op). */
  lifecycle?: SessionLifecycleHooks;
  /**
   * Per-session engine override (`metadata.harness`, with `metadata.model`).
   * Returns an error message (→ 400) or null. Runs on create when the
   * metadata names a harness, and on update when the merged metadata does
   * (the update also has to find the session idle). Absent: the runtime
   * has no per-session engine, and `metadata.harness` stays plain metadata.
   */
  checkSessionEngineOverride?: (input: {
    tenantId: string;
    /** The agent config the session runs (its snapshot on update). */
    agent: AgentConfig;
    /** The session's metadata as it will be stored. */
    metadata: Record<string, unknown>;
  }) => Promise<string | null>;
  /**
   * Optional `Idempotency-Key` support on POST /:id/events. Absent: the
   * header is ignored (no runtime change). Present: a repeat of a key for
   * the same session returns the first response (`Idempotent-Replayed:
   * true`) and appends nothing; a different body under it is a 422; a
   * repeat while the first is still running is a 409.
   */
  idempotency?: SessionEventIdempotencyStore;
}

function resolveRouter(
  arg: SessionRouter | ((c: Context) => SessionRouter),
  c: Context,
): SessionRouter {
  return typeof arg === "function" ? arg(c) : arg;
}

function mapSessionError(c: Context, err: unknown): Response {
  if (err instanceof SessionNotFoundError) return c.json({ error: "Session not found" }, 404);
  if (err instanceof SessionResourceNotFoundError) return c.json({ error: "Resource not found" }, 404);
  if (err instanceof SessionArchivedError) return c.json({ error: err.message }, 409);
  if (err instanceof SessionResourceMaxExceededError) return c.json({ error: err.message }, 400);
  if (err instanceof SessionMemoryStoreMaxExceededError) return c.json({ error: err.message }, 422);
  throw err;
}

function snapshotToSessionAgent(
  agentId: string,
  snapshot: AgentConfig | null,
): Record<string, unknown> {
  if (!snapshot) return { type: "agent", id: agentId, version: 1 };
  const {
    aux_model: _a,
    harness: _h,
    sdk_tools: _st,
    allowed_harnesses: _ah,
    runtime_binding: _rb,
    appendable_prompts: _ap,
    callable_agents,
    archived_at: _ar,
    created_at: _ca,
    updated_at: _ua,
    metadata: _md,
    ...rest
  } = snapshot;
  const multiagent = (callable_agents ?? []).length > 0
    ? {
        type: "coordinator" as const,
        agents: (callable_agents ?? []).map((c) => ({
          type: "agent" as const,
          id: c.id,
          version: c.version ?? 1,
        })),
      }
    : null;
  return {
    type: "agent",
    ...rest,
    id: agentId,
    version: snapshot.version ?? 1,
    multiagent,
  };
}

function defaultEnvironmentIdFromAgent(agent: AgentConfig): string | undefined {
  const value = agent.metadata?.default_environment_id;
  return typeof value === "string" && value ? value : undefined;
}

function defaultVaultIdsFromAgent(agent: AgentConfig): string[] {
  const value = agent.metadata?.default_vault_ids;
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function secretResourceId(
  row: { id?: string; resource: SessionResource },
): string | null {
  const resourceId = (row.resource as { id?: unknown }).id;
  if (typeof resourceId === "string" && resourceId.length > 0) return resourceId;
  return typeof row.id === "string" && row.id.length > 0 ? row.id : null;
}

async function persistGithubRepositoryResourceSecrets(input: {
  services: ReturnType<typeof resolveServices>;
  tenantId: string;
  sessionId: string;
  createdResources: Array<{ id: string; type: string; resource: SessionResource }>;
  githubTokensByRepoUrl: Map<string, string>;
}): Promise<void> {
  if (input.githubTokensByRepoUrl.size === 0) return;
  const secrets = input.services.sessionSecrets;
  if (!secrets) {
    input.services.logger?.warn?.(
      {
        op: "sessions.github_resource_secret_store_missing",
        session_id: input.sessionId,
        token_count: input.githubTokensByRepoUrl.size,
      },
      "github_repository token could not be persisted because sessionSecrets is not configured",
    );
    return;
  }

  for (const row of input.createdResources) {
    const resource = row.resource as SessionResource & {
      type?: string;
      url?: string;
      repo_url?: string;
    };
    if (resource.type !== "github_repository") continue;
    const repoUrl = resource.url || resource.repo_url;
    if (!repoUrl) continue;
    const token = input.githubTokensByRepoUrl.get(repoUrl);
    if (!token) continue;
    const resourceId = secretResourceId(row);
    if (!resourceId) continue;
    await secrets.put({
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      resourceId,
      value: token,
    });
  }
}

type VaultCredentialSnapshot = Array<{ vault_id: string; credentials: CredentialConfig[] }>;
type VaultCredentialSnapshotInput = Array<{
  vault_id: string;
  credentials: Array<
    Omit<CredentialConfig, "updated_at" | "archived_at"> & {
      updated_at?: string | null;
      archived_at?: string | null;
    }
  >;
}>;

function normalizeVaultCredentialSnapshot(
  snapshot: VaultCredentialSnapshotInput,
): VaultCredentialSnapshot {
  return snapshot.map((vault) => ({
    vault_id: vault.vault_id,
    credentials: vault.credentials.map((credential) => ({
      id: credential.id,
      vault_id: credential.vault_id,
      display_name: credential.display_name,
      auth: credential.auth,
      created_at: credential.created_at,
      updated_at: credential.updated_at ?? undefined,
      archived_at: credential.archived_at ?? undefined,
    })),
  }));
}

/** Validate the per-session model / reasoning override keys in a metadata
 *  write (`metadata.model` = a model-card model_id, `metadata.reasoning_level`
 *  = a level). `null` clears a key (merge semantics). Returns an error
 *  string or null. */
export function invalidSessionModelOverride(
  metadata: Record<string, unknown> | undefined | null,
): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const rl = metadata.reasoning_level;
  if (rl !== undefined && rl !== null && !isReasoningLevel(rl)) {
    return `metadata.reasoning_level must be one of ${REASONING_LEVELS.join("|")}`;
  }
  const m = metadata.model;
  if (m !== undefined && m !== null && (typeof m !== "string" || !m.trim())) {
    return "metadata.model must be a non-empty model card model_id";
  }
  const h = metadata.harness;
  if (h !== undefined && h !== null && (typeof h !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(h))) {
    return "metadata.harness must be a harness name";
  }
  return null;
}

/** A per-session engine override in a metadata blob (`metadata.harness`). */
function harnessOverrideOf(metadata: Record<string, unknown> | null | undefined): string | null {
  const h = metadata?.harness;
  return typeof h === "string" && h ? h : null;
}

/**
 * Engine-owned metadata keys (`_oma_*`, e.g. the claude-agent-sdk harness's
 * `_oma_vendor_session`): only the engine writes them. Dropped from what an
 * API caller sends, so a copied or hand-set value can't point a session at
 * another session's vendor conversation.
 */
function withoutEngineKeys(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return metadata;
  if (!Object.keys(metadata).some((k) => k.startsWith("_oma_"))) return metadata;
  return Object.fromEntries(Object.entries(metadata).filter(([k]) => !k.startsWith("_oma_")));
}

/** Engine-owned keys cleared when a session changes engine: the old
 *  vendor conversation never saw the turns the other engine ran. */
const ENGINE_SWITCH_CLEARS = { _oma_vendor_session: null } as const;

/** Session metadata after a merge write (per-key delete on null). */
function mergedMetadata(
  current: Record<string, unknown> | null | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(current ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

function toApiSession(row: {
  id: string;
  tenant_id?: string;
  agent_id: string;
  agent_snapshot?: AgentConfig | null;
  environment_id?: string;
  environment_snapshot?: EnvironmentConfig | null;
  title?: string | null;
  vault_ids?: string[] | null;
  metadata?: Record<string, unknown> | null;
  status: string;
  created_at: string;
  updated_at?: string | null;
  archived_at?: string | null;
  terminated_at?: string | null;
}): Record<string, unknown> {
  const {
    tenant_id: _t,
    agent_id,
    agent_snapshot,
    environment_snapshot: _es,
    title,
    vault_ids,
    metadata,
    ...rest
  } = row;
  const createdMs = Date.parse(row.created_at);
  const terminatedMs = row.terminated_at ? Date.parse(row.terminated_at) : null;
  const refMs = terminatedMs ?? Date.now();
  const durationSeconds = Number.isFinite(createdMs)
    ? Math.max(0, Math.round((refMs - createdMs) / 1000))
    : undefined;
  return {
    ...rest,
    type: "session" as const,
    title: title === "" ? null : title,
    agent: snapshotToSessionAgent(agent_id, agent_snapshot ?? null),
    vault_ids: vault_ids ?? [],
    metadata: metadata ?? {},
    resources: [] as unknown[],
    outcome_evaluations: [] as unknown[],
    usage: {} as Record<string, unknown>,
    stats: durationSeconds !== undefined ? { duration_seconds: durationSeconds } : {},
  };
}

export function buildSessionRoutes(deps: SessionRoutesDeps) {
  const app = new Hono<Vars>();

  // ── Create ────────────────────────────────────────────────────────────
  app.post("/", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const t = c.var.tenant_id;

    if (deps.lifecycle?.preCreateRateLimit) {
      const r = await deps.lifecycle.preCreateRateLimit({ tenantId: t });
      if (r) return c.json(r.body as object, r.status as 429);
    }

    const body = await c.req.json<{
      agent: string | { id: string; version?: number };
      environment_id?: string;
      environment?: string | { id: string };
      title?: string;
      vault_ids?: string[];
      metadata?: Record<string, unknown>;
      resources?: Array<{
        type: "file" | "memory_store" | "github_repository" | "github_repo" | "env" | "env_secret";
        file_id?: string;
        memory_store_id?: string;
        mount_path?: string;
        access?: "read_write" | "read_only";
        instructions?: string;
        url?: string;
        repo_url?: string;
        authorization_token?: string;
        checkout?: { type?: string; name?: string; sha?: string };
        name?: string;
        value?: string;
      }>;
    }>();

    const agentId = typeof body.agent === "string" ? body.agent : body.agent?.id;
    const wrappedEnv =
      typeof body.environment === "string" ? body.environment : body.environment?.id;
    if (!agentId) return c.json({ error: "agent is required" }, 400);
    body.metadata = withoutEngineKeys(body.metadata);
    const overrideError = invalidSessionModelOverride(body.metadata);
    if (overrideError) return c.json({ error: overrideError }, 400);

    const memCount = (body.resources ?? []).filter((r) => r.type === "memory_store").length;
    if (memCount > 8) {
      return c.json({ error: "Maximum 8 memory_store resources per session" }, 422);
    }

    const seenStores = new Set<string>();
    for (const r of body.resources ?? []) {
      if (r.type === "memory_store" && r.memory_store_id) {
        if (seenStores.has(r.memory_store_id)) {
          return c.json(
            { error: `Duplicate memory_store resource: ${r.memory_store_id}` },
            422,
          );
        }
        seenStores.add(r.memory_store_id);
      }
    }

    const agentRow = await services.agents.get({ tenantId: t, agentId });
    if (!agentRow) return c.json({ error: "Agent not found" }, 404);

    if (deps.checkSessionEngineOverride && body.metadata && harnessOverrideOf(body.metadata)) {
      const engineError = await deps.checkSessionEngineOverride({
        tenantId: t,
        agent: agentRow,
        metadata: mergedMetadata(null, body.metadata),
      });
      if (engineError) return c.json({ error: engineError }, 400);
    }

    const agentIsLocalRuntime = !!agentRow.runtime_binding;

    if (deps.lifecycle?.preCreateGate) {
      const gate = await deps.lifecycle.preCreateGate({
        tenantId: t,
        agentId,
        isLocalRuntime: agentIsLocalRuntime,
      });
      if (gate) return c.json(gate.body as object, gate.status as 402);
    }

    let envId = body.environment_id ?? wrappedEnv ?? defaultEnvironmentIdFromAgent(agentRow);
    if (!envId) {
      if (!agentIsLocalRuntime) {
        return c.json({ error: "environment_id is required for cloud agents" }, 400);
      }
      envId = deps.localRuntimeEnvId ?? "env_local_runtime";
    }

    const { tenant_id: _atid, ...agentSnapshot } = agentRow;

    // Pin the access policy into the snapshot (Phase 1: baseline grant).
    // Resolved ONCE here and frozen for the session's lifetime — both
    // runtimes read enforcement off the snapshot (buildTools filter on
    // DefaultHarness, SDK-option compilation on claude-agent-sdk), so a
    // grant edit after this point only affects future sessions.
    let pinnedPolicy: Awaited<
      ReturnType<
        NonNullable<RouteServices["permissionGrants"]>["resolveEffectivePolicy"]
      >
    > = null;
    if (services.permissionGrants) {
      pinnedPolicy = await services.permissionGrants.resolveEffectivePolicy({
        tenantId: t,
        agentId,
      });
      if (pinnedPolicy) {
        (agentSnapshot as AgentConfig).effective_policy = pinnedPolicy;
      }
    }

    const envSnap = deps.loadEnvironment
      ? await deps.loadEnvironment({ tenantId: t, environmentId: envId })
      : null;
    if (!agentIsLocalRuntime && !envSnap) {
      return c.json({ error: "Environment not found" }, 404);
    }
    const vaultIds = uniqueStrings([
      ...defaultVaultIdsFromAgent(agentRow),
      ...(body.vault_ids ?? []),
    ]);

    // GitHub fast-path: pre-mint installation tokens for unbound repo refs.
    // Tokens are stored only as per-session resource secrets after the
    // resource rows exist; they are never copied into resource metadata or
    // returned from the API.
    const githubTokensByRepoUrl = new Map<string, string>();
    if (deps.lifecycle?.githubBindingFastPath && body.resources?.length) {
      for (const res of body.resources) {
        if (
          (res.type === "github_repository" || res.type === "github_repo") &&
          (res.url || res.repo_url) &&
          !res.authorization_token
        ) {
          const repoUrl = res.url || res.repo_url!;
          const fast = await deps.lifecycle.githubBindingFastPath({
            tenantId: t,
            repoUrl,
          });
          if (fast) {
            githubTokensByRepoUrl.set(repoUrl, fast.token);
            if (!vaultIds.includes(fast.vaultId)) vaultIds.push(fast.vaultId);
          }
        }
      }
    }

    const refreshEvents = deps.lifecycle?.refreshSessionCredentials
      ? await deps.lifecycle.refreshSessionCredentials({
          tenantId: t,
          agentId,
          vaultIds,
        })
      : [];

    const vaultCreds = normalizeVaultCredentialSnapshot(deps.fetchVaultCredentials
      ? await deps.fetchVaultCredentials({ tenantId: t, vaultIds })
      : vaultIds.length > 0
        ? await services.credentials.listByVaults({ tenantId: t, vaultIds })
        : []);
    // Vault credentials authenticate the agent's declared servers; they add
    // servers only for agents that opted into `_oma.vault_mcp_servers: "all"`.
    const sessionAgentSnapshot = withVaultMcpServers(
      agentSnapshot as AgentConfig,
      vaultCreds,
    );

    // Build initial resource inputs (non-file).
    const nonFileInputs: Array<{
      type: "memory_store" | "github_repository" | "env";
      [k: string]: unknown;
    }> = [];
    for (const res of body.resources ?? []) {
      if (res.type === "memory_store" && res.memory_store_id) {
        nonFileInputs.push({
          type: "memory_store",
          memory_store_id: res.memory_store_id,
          mount_path: res.mount_path,
          access: res.access === "read_only" ? "read_only" : "read_write",
          instructions:
            typeof res.instructions === "string"
              ? res.instructions.slice(0, 4096)
              : undefined,
        });
      } else if (
        (res.type === "github_repository" || res.type === "github_repo") &&
        (res.url || res.repo_url)
      ) {
        const repoUrl = res.url || res.repo_url!;
        if (typeof res.authorization_token === "string" && res.authorization_token.length > 0) {
          githubTokensByRepoUrl.set(repoUrl, res.authorization_token);
        }
        nonFileInputs.push({
          type: "github_repository",
          url: repoUrl,
          repo_url: repoUrl,
          mount_path: res.mount_path || "/workspace",
          checkout: res.checkout,
        });
      } else if ((res.type === "env" || res.type === "env_secret") && res.name && res.value) {
        nonFileInputs.push({ type: "env", name: res.name });
      }
    }

    let session;
    let createdResources: Array<{ id: string; type: string; resource: SessionResource }>;
    try {
      const result = await services.sessions.create({
        tenantId: t,
        agentId,
        environmentId: envId,
        title: body.title || "",
        vaultIds,
        agentSnapshot: sessionAgentSnapshot,
        environmentSnapshot: envSnap ?? undefined,
        resources: nonFileInputs as never,
        metadata: body.metadata,
      });
      session = result.session;
      createdResources = result.resources as never;
    } catch (err) {
      return mapSessionError(c, err);
    }
    const sessionId = session.id;

    if (deps.lifecycle?.attachAgentMemory) {
      try {
        await deps.lifecycle.attachAgentMemory({
          tenantId: t,
          sessionId,
          agentId,
          agentSnapshot: sessionAgentSnapshot as AgentConfig,
          metadata: body.metadata,
          principalId: c.var.user_id,
        });
        // Report what the hook attached alongside the caller's resources.
        const bound = await services.sessions.listResourcesBySession({ sessionId });
        for (const row of bound) {
          if (!createdResources.some((r) => r.id === row.id)) createdResources.push(row as never);
        }
      } catch (err) {
        console.warn("[sessions] attachAgentMemory failed; session continues without agent memory", err);
      }
    }

    await persistGithubRepositoryResourceSecrets({
      services,
      tenantId: t,
      sessionId,
      createdResources,
      githubTokensByRepoUrl,
    });

    // Init the runtime layer (DO PUT /init or Node warm + init events).
    const initParams: SessionInitParams = {
      agentId,
      environmentId: envId,
      title: body.title || "",
      tenantId: t,
      vaultIds,
      agentSnapshot: sessionAgentSnapshot,
      environmentSnapshot: envSnap ?? undefined,
      vaultCredentials: vaultCreds,
      // system.policy_pinned first: the audit record of exactly which rules
      // this session will enforce, ahead of any credential warnings.
      initEvents: pinnedPolicy
        ? [
            {
              type: "system.policy_pinned",
              agent_id: agentId,
              grant_id: pinnedPolicy.grant_id,
              grant_version: pinnedPolicy.grant_version,
              rules: pinnedPolicy.rules,
            } as SessionEvent,
            ...refreshEvents,
          ]
        : refreshEvents,
    };
    await router.init(sessionId, initParams).catch((err) => {
      console.warn(`[sessions] router.init failed for ${sessionId}:`, err);
    });

    // File resource cloning (per-session R2 copy / FS link).
    if (deps.lifecycle?.cloneSessionFile) {
      for (const res of body.resources ?? []) {
        if (res.type === "file" && res.file_id) {
          const cloned = await deps.lifecycle.cloneSessionFile({
            tenantId: t,
            sessionId,
            sourceFileId: res.file_id,
          });
          if (cloned) {
            try {
              const added = await services.sessions.addResource({
                tenantId: t,
                sessionId,
                resource: {
                  type: "file",
                  file_id: cloned.fileId,
                  mount_path: res.mount_path,
                } as never,
              });
              createdResources.push(added as never);
            } catch (err) {
              return mapSessionError(c, err);
            }
          }
        }
      }
    }

    const response: Record<string, unknown> = { ...toApiSession(session as never) };
    if (createdResources.length > 0) {
      response.resources = createdResources.map((r) => r.resource);
    }
    return c.json(response, 201);
  });

  // ── List / Get / Update / Archive / Delete ────────────────────────────
  app.get("/", async (c) => {
    const services = resolveServices(deps.services, c);
    const agentIdFilter = c.req.query("agent_id") || undefined;
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 50;
    const cursor = c.req.query("cursor") ?? c.req.query("page");
    const q = c.req.query("q") ?? undefined;
    const includeArchived = c.req.query("include_archived") === "true";

    // status: session lifecycle filter (idle | running | rescheduling |
    // terminated). Whitelist strictly — unknown value is a 400, NOT a
    // silent fallback. Mirrors the agents-route pattern; allowing arbitrary
    // strings here would mask client bugs.
    const statusRaw = c.req.query("status");
    let status: "idle" | "running" | "rescheduling" | "terminated" | undefined;
    if (statusRaw !== undefined) {
      if (
        statusRaw === "idle" ||
        statusRaw === "running" ||
        statusRaw === "rescheduling" ||
        statusRaw === "terminated"
      ) {
        status = statusRaw;
      } else {
        return c.json(
          {
            error: {
              type: "invalid_request_error",
              code: "invalid_status",
              message: `Invalid status '${statusRaw}'; expected one of idle|running|rescheduling|terminated.`,
            },
          },
          400,
        );
      }
    }

    const page = await services.sessions.listPage({
      tenantId: c.var.tenant_id,
      agentId: agentIdFilter,
      limit,
      cursor: cursor ?? undefined,
      ...(includeArchived ? { includeArchived } : {}),
      ...(status ? { status } : {}),
      ...(q ? { q } : {}),
    });
    return c.json({
      data: page.items.map((row) => toApiSession(row as never)),
      ...(page.nextCursor ? { next_page: page.nextCursor, next_cursor: page.nextCursor } : {}),
    });
  });

  app.get("/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const response: Record<string, unknown> = { ...toApiSession(sess as never) };
    const live = await router.getFullStatus(id);
    if (live) {
      response.status = live.status;
      response.usage = live.usage;
      if (live.outcome_evaluations) response.outcome_evaluations = live.outcome_evaluations;
      if (live.resources) response.resources = live.resources;
    }
    return c.json(response);
  });

  app.post("/:id/archive", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      const sess = await services.sessions.archive({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
      });
      return c.json(toApiSession(sess as never));
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  const updateSession = async (c: Context<Vars>) => {
    const services = resolveServices(deps.services, c);
    const body = await c.req.json<{
      title?: string;
      metadata?: Record<string, unknown>;
      /** Move an idle session to another environment (see below). */
      environment_id?: string;
    }>();
    body.metadata = withoutEngineKeys(body.metadata);
    const overrideError = invalidSessionModelOverride(body.metadata);
    if (overrideError) return c.json({ error: overrideError }, 400);
    const t = c.var.tenant_id;
    const id = c.req.param("id")!;

    // Engine switch (`metadata.harness`): only while idle, effective from
    // the next turn; checked like a create against the session's own
    // agent snapshot. A model change under an engine override is checked
    // against that engine too.
    if (
      deps.checkSessionEngineOverride &&
      body.metadata &&
      typeof body.metadata === "object" &&
      ("harness" in body.metadata || "model" in body.metadata)
    ) {
      const sess = await services.sessions.get({ tenantId: t, sessionId: id });
      if (!sess) return c.json({ error: "Session not found" }, 404);
      const row = sess as unknown as {
        agent_id: string;
        agent_snapshot?: AgentConfig | null;
        metadata?: Record<string, unknown> | null;
        status?: string;
        archived_at?: string | null;
        terminated_at?: string | null;
      };
      const next = mergedMetadata(row.metadata, body.metadata);
      const harnessChanged = harnessOverrideOf(row.metadata) !== harnessOverrideOf(next);
      if (harnessChanged) {
        // The vendor conversation saved for the old engine is stale from
        // here on; the next SDK turn starts a new one seeded from the log.
        if (row.metadata && "_oma_vendor_session" in row.metadata) {
          body.metadata = { ...body.metadata, ...ENGINE_SWITCH_CLEARS };
        }
        if (row.archived_at || row.terminated_at || row.status === "terminated") {
          return c.json({ error: "Session is closed and cannot change engine" }, 409);
        }
        if (row.status === "running" || row.status === "rescheduling") {
          return c.json(
            { error: "Session is busy. Switch its engine once it is idle.", code: "session_busy" },
            409,
          );
        }
      }
      if (harnessOverrideOf(next) && (harnessChanged || "model" in body.metadata)) {
        const agent =
          row.agent_snapshot ?? (await services.agents.get({ tenantId: t, agentId: row.agent_id }));
        if (!agent) return c.json({ error: "Agent not found" }, 404);
        const engineError = await deps.checkSessionEngineOverride({ tenantId: t, agent, metadata: next });
        if (engineError) return c.json({ error: engineError }, 400);
      }
    }

    // Moving a session: the next turn runs in the new environment's sandbox
    // (e.g. an existing chat adopting the agent's new computer). Only while
    // idle, so no turn loses its sandbox mid-flight; the event history and
    // streams are untouched.
    let move: { environmentId: string; environmentSnapshot: EnvironmentConfig } | null = null;
    if (body.environment_id !== undefined) {
      if (typeof body.environment_id !== "string" || !body.environment_id.trim()) {
        return c.json({ error: "environment_id must be a non-empty string" }, 400);
      }
      const sess = await services.sessions.get({ tenantId: t, sessionId: id });
      if (!sess) return c.json({ error: "Session not found" }, 404);
      const row = sess as unknown as {
        environment_id?: string | null;
        status?: string;
        archived_at?: string | null;
        terminated_at?: string | null;
      };
      if (row.environment_id !== body.environment_id) {
        if (row.archived_at || row.terminated_at || row.status === "terminated") {
          return c.json({ error: "Session is closed and cannot change environment" }, 409);
        }
        if (row.status === "running" || row.status === "rescheduling") {
          return c.json(
            { error: "Session is busy. Move it to another environment once it is idle.", code: "session_busy" },
            409,
          );
        }
        const snapshot = deps.loadEnvironment
          ? await deps.loadEnvironment({ tenantId: t, environmentId: body.environment_id })
          : null;
        if (!snapshot) return c.json({ error: "Environment not found" }, 404);
        move = { environmentId: body.environment_id, environmentSnapshot: snapshot };
      }
    }
    try {
      const updated = await services.sessions.update({
        tenantId: t,
        sessionId: id,
        title: body.title,
        metadata: body.metadata,
        ...(move ?? {}),
      });
      if (move) {
        const router = resolveRouter(deps.router, c);
        await router.releaseSandbox?.(id).catch(() => undefined);
      }
      return c.json(toApiSession(updated as never));
    } catch (err) {
      return mapSessionError(c, err);
    }
  };
  app.post("/:id", updateSession);
  app.patch("/:id", updateSession);

  app.delete("/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);

    // Best-effort runtime teardown — never blocks the row delete.
    await router.destroy(id).catch(() => undefined);

    // Local-runtime daemon dispose.
    const rid = (sess as unknown as { agent_snapshot?: { runtime_binding?: { runtime_id?: string } } })
      .agent_snapshot?.runtime_binding?.runtime_id;
    if (rid && deps.lifecycle?.notifyDaemonDispose) {
      await deps.lifecycle
        .notifyDaemonDispose({ runtimeId: rid, sessionId: id })
        .catch(() => undefined);
    }

    try {
      await services.sessions.delete({ tenantId: t, sessionId: id });
    } catch (err) {
      return mapSessionError(c, err);
    }

    if (deps.lifecycle?.cascadeDeleteFiles) {
      await deps.lifecycle
        .cascadeDeleteFiles({ tenantId: t, sessionId: id })
        .catch((err) => console.warn("[sessions] cascade-delete failed:", err));
    }

    return c.json({ type: "session_deleted", id });
  });

  // ── Events ────────────────────────────────────────────────────────────
  app.post("/:id/events", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    if ((sess as unknown as { archived_at?: string | null }).archived_at) {
      return c.json({ error: "Session is archived and cannot receive new events" }, 409);
    }
    const body = await c.req.json<{ events: SessionEvent[] }>();
    if (!Array.isArray(body.events) || body.events.length === 0) {
      return c.json({ error: "events array is required" }, 400);
    }
    for (const ev of body.events) {
      if (!ALLOWED_EVENT_TYPES.has(ev.type)) {
        return c.json({ error: `Unsupported event type: ${ev.type}` }, 400);
      }
    }

    // Optional Idempotency-Key (only where the runtime keeps a record).
    const rawKey = deps.idempotency ? c.req.header("idempotency-key") : undefined;
    let claim: { tenantId: string; sessionId: string; key: string; lease: string } | null = null;
    /** The queue stores each of these events once per id, so re-appending is safe. */
    const reappendable = body.events.every((ev) => ID_DEDUPED_EVENT_TYPES.has(ev.type));
    if (rawKey !== undefined && deps.idempotency) {
      const key = rawKey.trim();
      if (!IDEMPOTENCY_KEY.test(key)) {
        return c.json({ error: "Idempotency-Key must be 1-255 printable ASCII characters" }, 400);
      }
      const fingerprint = await sha256Hex(await c.req.text());
      const found = await deps.idempotency.begin({
        tenantId: t,
        sessionId: id,
        key,
        fingerprint,
        takeover: reappendable,
      });
      if (found.state === "replay") {
        return new Response(found.body === "" ? null : found.body, {
          status: found.status,
          headers: {
            ...(found.contentType ? { "content-type": found.contentType } : {}),
            "idempotent-replayed": "true",
          },
        });
      }
      if (found.state === "mismatch") {
        return c.json({ error: "This Idempotency-Key was already used with a different request body" }, 422);
      }
      if (found.state === "in_progress") {
        return c.json({ error: "A request with this Idempotency-Key is still being processed" }, 409);
      }
      claim = { tenantId: t, sessionId: id, key, lease: found.lease };
      // Ids fixed by the claim: a request that takes it over after a crash
      // re-appends the same ids, and the queue keeps the first.
      for (const [i, ev] of body.events.entries()) {
        const e = ev as { type: string; id?: string };
        if (!e.id && ID_DEDUPED_EVENT_TYPES.has(e.type)) {
          e.id = `sevt_idem_${(await sha256Hex(`${id}\n${key}\n${found.claimId}\n${i}`)).slice(0, 32)}`;
        }
      }
    }
    const store = deps.idempotency;
    /** The response, recorded against the key when anything was appended
     *  (a repeat must not append again); the key is freed only when the
     *  runtime refused the events. */
    let appended = 0;
    /** An append failed without saying whether it was stored. The claim is
     *  never freed (a fresh one would mint new event ids, so a second turn):
     *  a retry takes it over under the same ids, or, where the runtime can't
     *  drop a duplicate, gets this failure back. */
    const settleUnknown = async (): Promise<void> => {
      if (!claim || !store) return;
      if (reappendable) return store.abandon(claim);
      return store.finish({
        ...claim,
        status: 500,
        body: JSON.stringify({ error: "The events may have been accepted, in full or in part" }),
        contentType: "application/json",
      });
    };
    const settle = async (res: Response): Promise<Response> => {
      if (!claim || !store) return res;
      if (res.status >= 500) {
        await settleUnknown();
        return res;
      }
      if (appended === 0) {
        await store.release(claim);
        return res;
      }
      const text = res.body ? await res.clone().text() : "";
      await store.finish({ ...claim, status: res.status, body: text, contentType: res.headers.get("content-type") });
      return res;
    };

    try {
      return await settle(await appendUserEvents());
    } catch (err) {
      await settleUnknown().catch(() => undefined);
      throw err;
    }

    async function appendUserEvents(): Promise<Response> {
      for (const ev of body.events) {
        let outgoing: SessionEvent = ev;
        if (
          (ev.type === "user.message" || ev.type === "user.custom_tool_result") &&
          deps.lifecycle?.resolveFileIds
        ) {
          const e = ev as { content?: ContentBlock[] };
          if (Array.isArray(e.content)) {
            try {
              const { blocks, mountFileIds } = await deps.lifecycle.resolveFileIds({
                tenantId: t,
                blocks: e.content,
              });
              outgoing = {
                ...ev,
                content: blocks,
                ...(mountFileIds.length > 0 ? { _mount_file_ids: mountFileIds } : {}),
              } as SessionEvent;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              return c.json({ error: `file_id resolution failed: ${msg}` }, 400);
            }
          }
        }
        const result = await router.appendEvent(id, outgoing);
        if (result.status >= 400) {
          return new Response(result.body, {
            status: result.status,
            headers: { "content-type": "application/json" },
          });
        }
        appended++;
      }
      return c.body(null, 202);
    }
  });

  // ── Messages convenience (one-shot user.message + stream) ─────────────
  app.post("/:id/messages", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const body = await c.req
      .json<{ content: string | ContentBlock[] }>()
      .catch(() => ({ content: "" as string | ContentBlock[] }));
    const content: ContentBlock[] = typeof body.content === "string"
      ? [{ type: "text", text: body.content } as ContentBlock]
      : Array.isArray(body.content) ? body.content : [];
    if (content.length === 0) {
      return c.json({ error: "content is required (string or ContentBlock[])" }, 400);
    }
    const userMessageId = generateEventId();
    const ev = {
      type: "user.message",
      id: userMessageId,
      content,
    } as unknown as UserMessageEvent;

    // /messages is OMA-only sugar (Anthropic spec doesn't have it). Always
    // open the underlying stream with chunks admitted so the in-turn matcher
    // below sees the full chunk lifecycle and the SDK's onText/onThinking
    // hooks fire. **Open the stream BEFORE appending the user.message** —
    // post-stream-split the default streamEvents doesn't replay history,
    // so a user.message broadcast before the stream attaches would be
    // lost and inTurn would never trigger.
    const handle = await router.streamEvents(id, { include: ["chunks"] });
    const append = await router.appendEvent(id, ev);
    if (append.status >= 400) {
      handle.close();
      return new Response(append.body, {
        status: append.status,
        headers: { "content-type": "application/json" },
      });
    }
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let inTurn = false;
        let closed = false;
        const closeOnce = () => {
          if (closed) return;
          closed = true;
          handle.close();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
        try {
          for await (const frame of handle) {
            let parsed: { type?: string; id?: string } | null = null;
            try {
              parsed = JSON.parse(frame.data) as { type?: string; id?: string };
            } catch {
              /* ignore */
            }
            // Same SSE-named-event format as openSse() — Anthropic SDKs
            // discriminate on the SSE event name field, not on data.type.
            const eventLine = parsed?.type ? `event: ${parsed.type}\n` : "";
            if (!inTurn) {
              if (parsed?.type === "user.message" && parsed.id === userMessageId) {
                inTurn = true;
                controller.enqueue(enc.encode(`${eventLine}data: ${frame.data}\n\n`));
              }
              continue;
            }
            controller.enqueue(enc.encode(`${eventLine}data: ${frame.data}\n\n`));
            if (parsed?.type === "session.status_idle") {
              closeOnce();
              return;
            }
          }
        } catch (err) {
          if (!isExpectedStreamCloseError(err)) throw err;
        } finally {
          closeOnce();
        }
      },
      cancel: () => handle.close(),
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  });

  app.get("/:id/events", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const accept = c.req.header("Accept") || "";
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    if (accept.includes("text/event-stream")) {
      return openSse(c, router, id);
    }
    const after = c.req.query("after_seq");
    const limit = c.req.query("limit");
    const order = c.req.query("order") as "asc" | "desc" | undefined;
    const page = await router.getEvents(id, {
      afterSeq: after !== undefined ? Number(after) : undefined,
      limit: limit !== undefined ? Number(limit) : undefined,
      order,
    });
    return c.json(page);
  });

  app.get("/:id/stream", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    return openSse(c, router, id);
  });

  app.get("/:id/events/stream", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    return openSse(c, router, id);
  });

  // ── Trajectory ────────────────────────────────────────────────────────
  app.get("/:id/trajectory", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    try {
      const trajectory = await router.getTrajectory(sess as never, {
        fetchEnvironmentConfig: () =>
          deps.loadEnvironment
            ? deps.loadEnvironment({
                tenantId: c.var.tenant_id,
                environmentId: (sess as unknown as { environment_id: string }).environment_id,
              })
            : Promise.resolve(null),
      });
      return c.json(trajectory);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  // ── Pending events (AMA) ──────────────────────────────────────────────
  // GET /v1/sessions/:id/pending — list user.* events enqueued but not
  // yet drained by the harness. Forwards opaque query string (?session_
  // thread_id, ?include_cancelled) to the SessionRouter.
  app.get("/:id/pending", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const tenantId = c.var.tenant_id;
    const sessionId = c.req.param("id");
    const sess = await services.sessions.get({ tenantId, sessionId });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const url = new URL(c.req.url);
    const result = await router.getPending(sessionId, { rawSearch: url.search });
    return new Response(result.body, {
      status: result.status,
      headers: { "content-type": "application/json" },
    });
  });

  // ── LLM call body fetch ───────────────────────────────────────────────
  // GET /v1/sessions/:id/llm-calls/:event_id — read the persisted full
  // LLM request/response body for one span.model_request_end event.
  // CF reads from R2 (FILES_BUCKET); other runtimes return 501.
  app.get("/:id/llm-calls/:event_id", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const tenantId = c.var.tenant_id;
    const sessionId = c.req.param("id");
    const eventId = c.req.param("event_id");
    const sess = await services.sessions.get({ tenantId, sessionId });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const result = await router.getLlmCallBody(tenantId, sessionId, eventId);
    return new Response(result.body, {
      status: result.status,
      headers: {
        "content-type": result.contentType,
        ...(("contentLength" in result && result.contentLength != null)
          ? { "content-length": String(result.contentLength) }
          : {}),
      },
    });
  });

  // ── Debug recovery ────────────────────────────────────────────────────
  app.post("/:id/__debug_recovery__", async (c) => {
    if (!deps.debugRecoveryToken) return c.json({ error: "not found" }, 404);
    const provided =
      c.req.header("x-debug-token") ??
      (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (provided !== deps.debugRecoveryToken) {
      return c.json({ error: "Forbidden" }, 403);
    }
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const r = await router.triggerDebugRecovery(id, provided);
    return new Response(r.body, {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  });

  // ── Exec ──────────────────────────────────────────────────────────────
  app.post("/:id/exec", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const body = await c.req
      .json<{ command: string; timeout_ms?: number }>()
      .catch(() => ({ command: "" }));
    if (!body.command) return c.json({ error: "command is required" }, 400);
    try {
      const r = await router.exec(id, body);
      return c.json(r);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  // ── Files (sandbox path → file_id promotion) ──────────────────────────
  app.post("/:id/files", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const body = await c.req.json<{
      path: string;
      filename?: string;
      media_type?: string;
      downloadable?: boolean;
    }>();
    if (!body.path) return c.json({ error: "path is required" }, 400);
    if (!deps.lifecycle?.promoteSandboxFile) {
      return c.json({ error: "filesBlob not configured on this server" }, 500);
    }
    const buf = await router.readSandboxFile(id, body.path);
    if (!buf) return c.json({ error: "Cannot read sandbox path" }, 400);
    const filename = body.filename || body.path.split("/").pop() || "file";
    const ext = filename.toLowerCase().split(".").pop() || "";
    const guess: Record<string, string> = {
      pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
      gif: "image/gif", webp: "image/webp", txt: "text/plain", md: "text/markdown",
      csv: "text/csv", json: "application/json",
    };
    const mediaType = body.media_type || guess[ext] || "application/octet-stream";
    const downloadable = body.downloadable === undefined ? true : body.downloadable === true;
    const row = await deps.lifecycle.promoteSandboxFile({
      tenantId: t,
      sessionId: id,
      sandboxPath: body.path,
      filename,
      mediaType,
      downloadable,
      bytes: buf,
    });
    return c.json(row, 201);
  });

  // ── Resources ─────────────────────────────────────────────────────────
  app.post("/:id/resources", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const sessionId = c.req.param("id");
    const t = c.var.tenant_id;
    const body = await c.req.json<{
      type: "file" | "memory_store";
      file_id?: string;
      memory_store_id?: string;
      mount_path?: string;
      access?: "read_write" | "read_only";
      instructions?: string;
    }>();
    if (!body.type) return c.json({ error: "type is required" }, 400);
    if (body.type === "file") {
      if (!body.file_id) return c.json({ error: "file_id is required for file resources" }, 400);
      // 404 unknown file_ids up front — otherwise a dangling attachment row
      // is persisted and only fails much later at sandbox mount time.
      if (services.files) {
        const file = await services.files.get({ tenantId: t, fileId: body.file_id });
        if (!file) return c.json({ error: "File not found" }, 404);
      }
    }
    if (body.type === "memory_store" && !body.memory_store_id) {
      return c.json({ error: "memory_store_id is required for memory_store resources" }, 400);
    }
    try {
      const added = await services.sessions.addResource({
        tenantId: t,
        sessionId,
        resource: {
          type: body.type,
          file_id: body.file_id,
          memory_store_id: body.memory_store_id,
          mount_path: body.mount_path,
          access:
            body.type === "memory_store"
              ? body.access === "read_only"
                ? "read_only"
                : "read_write"
              : undefined,
          instructions:
            body.type === "memory_store" && typeof body.instructions === "string"
              ? body.instructions.slice(0, 4096)
              : undefined,
        } as never,
      });
      if (body.type === "file" && body.file_id && router.mountFileResource) {
        // The caller is about to tell the agent "your file is at <path>":
        // write it now and answer with where it actually landed. A row whose
        // bytes never reached the sandbox would be a silent lie, so roll it
        // back and fail the request instead.
        try {
          const mountPath = await router.mountFileResource(sessionId, {
            fileId: body.file_id,
            mountPath: body.mount_path,
          });
          if (mountPath === null) {
            // No sandbox will ever exist for this session (setup sessions
            // run without a computer) — say so rather than keep a row the
            // agent can never read.
            await services.sessions
              .deleteResource({ tenantId: t, sessionId, resourceId: added.resource.id })
              .catch(() => undefined);
            return c.json(
              { error: "This session has no sandbox, so files cannot be attached to it" },
              409,
            );
          }
          return c.json({ ...added.resource, mount_path: mountPath }, 201);
        } catch (err) {
          services.logger?.warn?.(
            { err, op: "sessions.resources.file_mount_failed", session_id: sessionId },
            "failed to write file resource into the session sandbox",
          );
          await services.sessions
            .deleteResource({ tenantId: t, sessionId, resourceId: added.resource.id })
            .catch(() => undefined);
          const msg = err instanceof Error ? err.message : String(err);
          return c.json(
            { error: `File could not be written to the session sandbox: ${msg}` },
            502,
          );
        }
      }
      await router.refreshResources?.(sessionId).catch((err) => {
        services.logger?.warn?.(
          { err, op: "sessions.resources.refresh_failed", session_id: sessionId },
          "failed to refresh live session resources",
        );
      });
      return c.json(added.resource, 201);
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.get("/:id/resources", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      const rs = await services.sessions.listResources({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
      });
      return c.json({ data: rs.map((r) => r.resource) });
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.get("/:id/resources/:resource_id", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      const row = await services.sessions.getResource({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
        resourceId: c.req.param("resource_id"),
      });
      if (!row) return c.json({ error: "Resource not found" }, 404);
      return c.json(row.resource);
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.post("/:id/resources/:resource_id", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    try {
      const sessionId = c.req.param("id");
      const body = await c.req.json<SessionResource>();
      if (!body || typeof body !== "object" || !body.type) {
        return c.json({ error: "resource body with `type` field is required" }, 400);
      }
      const row = await services.sessions.updateResource({
        tenantId: c.var.tenant_id,
        sessionId,
        resourceId: c.req.param("resource_id"),
        resource: body,
      });
      await router.refreshResources?.(sessionId).catch((err) => {
        services.logger?.warn?.(
          { err, op: "sessions.resources.refresh_failed", session_id: sessionId },
          "failed to refresh live session resources",
        );
      });
      return c.json(row.resource);
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.delete("/:id/resources/:resource_id", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      await services.sessions.deleteResource({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
        resourceId: c.req.param("resource_id"),
      });
      return c.json({ type: "resource_deleted", id: c.req.param("resource_id") });
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  // ── Threads ───────────────────────────────────────────────────────────
  app.get("/:id/threads", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const list = await router.listThreads(id);
    return c.json(list);
  });

  app.get("/:id/threads/:thread_id", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const r = await router.getThread(id, c.req.param("thread_id"));
    return new Response(r.body, {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  });

  app.post("/:id/threads/:thread_id/archive", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const r = await router.archiveThread(id, c.req.param("thread_id"));
    return new Response(r.body, {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  });

  app.get("/:id/threads/:thread_id/events", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const after = c.req.query("after_seq");
    const limit = c.req.query("limit");
    const page = await router.getThreadEvents(id, c.req.param("thread_id"), {
      afterSeq: after !== undefined ? Number(after) : undefined,
      limit: limit !== undefined ? Number(limit) : undefined,
    });
    return c.json(page);
  });

  app.get("/:id/threads/:thread_id/stream", (c) =>
    openSse(c, resolveRouter(deps.router, c), c.req.param("id"), c.req.param("thread_id")),
  );
  app.get("/:id/threads/:thread_id/events/stream", (c) =>
    openSse(c, resolveRouter(deps.router, c), c.req.param("id"), c.req.param("thread_id")),
  );

  // ── Outputs (R2 / local FS — adapter-driven) ──────────────────────────
  app.get("/:id/outputs", async (c) => {
    if (!deps.outputs) return c.json({ data: [], has_more: false });
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const data = await deps.outputs.list(t, id);
    return c.json({ data: data ?? [], has_more: false });
  });

  app.get("/:id/outputs/:filename", async (c) => {
    if (!deps.outputs) return c.json({ error: "outputs not configured" }, 404);
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    // A path relative to the outputs folder; sub-folders arrive percent-encoded
    // ("charts%2Fq3.png" → "charts/q3.png") so the route stays one segment.
    const filename = c.req.param("filename");
    if (!isSafeSessionOutputPath(filename)) {
      return c.json({ error: "Invalid filename" }, 400);
    }
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const obj = await deps.outputs.read(c.var.tenant_id, id, filename);
    if (!obj) return c.json({ error: "Output file not found" }, 404);
    return new Response(obj.body, {
      headers: {
        "Content-Type": obj.contentType,
        "Content-Length": String(obj.size),
        "Content-Disposition": `attachment; filename="${(filename.split("/").pop() ?? filename).replace(/["\r\n]/g, "_")}"`,
      },
    });
  });

  // Re-export utility imports referenced only when no path hits — keeps
  // the bundler from tree-shaking shared/file-storage symbols that
  // CF callers expect at runtime.
  void generateFileId;
  void guessSessionOutputMime;
  void nanoid;

  return app;
}

async function openSse(
  c: Context<Vars>,
  router: SessionRouter,
  sessionId: string,
  threadId?: string,
): Promise<Response> {
  const lastEventId = parseInt(c.req.header("Last-Event-ID") ?? "", 10);
  // Spec-vs-extension opt-in (default = Anthropic-spec wire behavior):
  //   ?include=chunks  → admit OMA extension events (chunks, lifecycle,
  //                      system.*, session.warning, extra spans)
  //   ?replay=1        → replay full persisted history before tailing
  //                      (Last-Event-ID also implies replay-from-seq, so
  //                      callers can resume cleanly without flag awareness)
  // See SPEC_EVENT_TYPES in @open-managed-agents/api-types for the spec set.
  const include = (c.req.query("include") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const replay = c.req.query("replay") === "1";
  const handle = await router.streamEvents(sessionId, {
    threadId,
    lastEventId: Number.isFinite(lastEventId) ? lastEventId : undefined,
    replay,
    include,
  });
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(enc.encode("retry: 1000\n\n"));
        for await (const frame of handle) {
          let seq: number | undefined;
          let evType: string | undefined;
          try {
            const parsed = JSON.parse(frame.data) as { seq?: number; type?: string };
            seq = parsed.seq;
            evType = parsed.type;
          } catch {
            /* ignore */
          }
          // Emit SSE-named events ("event: <type>") in addition to the
          // data line. Anthropic's official SDKs use the SSE event-name
          // field as the discriminator (see anthropic-sdk-python
          // _streaming.py:84-130) and never yield frames where it's
          // missing — without this line the SDK's iterator hangs forever
          // even though the wire is delivering events.
          const eventLine = evType ? `event: ${evType}\n` : "";
          const idLine = seq !== undefined ? `id: ${seq}\n` : "";
          controller.enqueue(enc.encode(`${eventLine}${idLine}data: ${frame.data}\n\n`));
        }
      } catch (err) {
        if (!isExpectedStreamCloseError(err)) throw err;
      } finally {
        try {
          controller.close();
        } catch {
          /* ignore */
        }
      }
    },
    cancel: () => handle.close(),
  });
  c.req.raw.signal?.addEventListener("abort", () => handle.close());
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}

function isExpectedStreamCloseError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /stream was cancelled|controller is already closed|invalid state/i.test(
    err.message,
  );
}
