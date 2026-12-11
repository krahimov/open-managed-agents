// SessionRegistry — Node thin shell around the unified SessionStateMachine.
//
// One SessionRegistry per process; one SessionStateMachine per active
// session, lazily created on first request. The shell's job is:
//
//   1. Hold the per-process deps (sql, hub, services, env-derived
//      config) in its closure.
//   2. Lazily build a SessionStateMachine on first access. The machine
//      itself owns the per-session sandbox + adapter.
//   3. Run a one-shot bootstrap() at process start to wake any session
//      whose row was left status='running' by a prior process (orphan
//      recovery via the unified machine.onWake path).
//
// Mirrors what apps/agent's SessionDO will become in Phase 3 (a thin
// shell around the same machine, with `alarm()` instead of bootstrap()
// as the orphan-detection trigger).
//
// Sandbox provisioning (memory mounts, /mnt/session/outputs, vault
// outbound, optional workspace-restore) is delegated to the
// SandboxOrchestrator from `@open-managed-agents/sandbox/orchestrator`
// — same interface CF wires for the OmaSandbox path. Per-runtime
// mounters were removed in P5.

import { join, posix } from "node:path";
import {
  RuntimeAdapterImpl,
  SessionStateMachine,
  type SessionMachineDeps,
} from "@open-managed-agents/session-runtime";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { SqlStreamRepo, type SqlEventLog } from "@open-managed-agents/event-log/sql";
import { DEFAULT_SESSION_OUTPUTS_DIR, type SandboxExecutor } from "@open-managed-agents/sandbox";
import type {
  OrchestratorMemoryMount,
  SandboxOrchestrator,
} from "@open-managed-agents/sandbox/orchestrator";
import type { AgentService } from "@open-managed-agents/agents-store";
import type { MemoryStoreService } from "@open-managed-agents/memory-store";
import type { FileService } from "@open-managed-agents/files-store";
import type { SessionService } from "@open-managed-agents/sessions-store";
import type { BlobStore } from "@open-managed-agents/blob-store";
import type {
  AgentConfig,
  EnvironmentConfig,
  SessionEvent,
  UserMessageEvent,
} from "@open-managed-agents/shared";
import {
  applySessionModelOverride,
  isScheduledTurn,
  isSdkHarness,
  readSessionModelOverride,
} from "./lib/session-model-override.js";
import { mountResources } from "@open-managed-agents/agent/runtime/resource-mounter";
import type { LanguageModel } from "ai";
import { getLogger } from "@open-managed-agents/observability";
import type { EventStreamHub } from "./lib/event-stream-hub.js";
import {
  environmentMemoryStoreRefs,
  environmentMountsSessionOutputs,
} from "./lib/environment-runtime-config.js";
import type { NodeSessionSecretService } from "./lib/node-session-secrets.js";

const log = getLogger("session-registry");

export interface SessionRegistryDeps {
  sql: SqlClient;
  hub: EventStreamHub;
  /** Optional tap on machine-published session events (status transitions,
   *  errors) with tenant context — used by outbound webhooks. Must not
   *  throw; failures are swallowed so event delivery never blocks a turn. */
  onSessionEvent?: (tenantId: string, sessionId: string, event: SessionEvent) => void;
  agentsService: AgentService;
  sessionsService: SessionService;
  memoryService: MemoryStoreService;
  filesService?: FileService;
  filesBlob?: BlobStore;
  sessionSecrets?: Pick<NodeSessionSecretService, "get">;
  /** Sandbox provisioning — vault outbound, mounts, backup-restore.
   *  Replaces the per-runtime buildMemoryMounter / buildSessionOutputsMounter
   *  hooks from before P5. */
  sandboxOrchestrator: SandboxOrchestrator;

  /** Build the per-session event log. Mirrors main-node's existing
   *  newEventLog(sid) — keeps the stamp closure local to the shell. */
  newEventLog(sessionId: string): SqlEventLog;

  /** Build the per-session sandbox. The shell knows how to assemble a
   *  LocalSubprocess / E2B / Daytona / etc., the machine doesn't. */
  buildSandbox(
    sessionId: string,
    workdir: string,
    environment?: EnvironmentConfig | null,
    owner?: { tenantId: string; agentId: string | null },
  ): Promise<SandboxExecutor>;

  /** Build the LanguageModel for the agent. Reads env, applies custom
   *  headers, picks the right provider. tenantId is the SESSION's tenant —
   *  agent snapshots don't carry tenant_id, so the model-card lookup must
   *  receive it explicitly (deriving it from the agent object searched
   *  tenant "default" and broke multi-tenant turn-time resolution). */
  buildModel(agent: AgentConfig, tenantId: string): LanguageModel | Promise<LanguageModel>;

  /** True when the tenant has a model card for `modelId`. Guards the
   *  per-session `metadata.model` override; when absent every override is
   *  honored. */
  isKnownModel?(tenantId: string, modelId: string): Promise<boolean>;

  /** Turn-start hook run before the agent config is loaded: reconciles a
   *  Composio-scoped agent's session (drops a shared vault the scope
   *  unlinked). Throwing refuses the turn. See reconcileComposioScope. */
  reconcileSessionScope?(tenantId: string, sessionId: string, agentId: string): Promise<void>;

  /** Build harness tools. Returns the tools dict the harness expects. */
  buildTools(
    agent: AgentConfig,
    sandbox: SandboxExecutor,
    context: {
      tenantId: string;
      sessionId: string;
      environment?: EnvironmentConfig | null;
    },
  ): Promise<unknown>;

  /** Build harness instance + context. Each is platform-neutral so the
   *  machine just calls .run(ctx). */
  buildHarness(): { run: (ctx: unknown) => Promise<void> };
  buildHarnessContext(input: {
    agent: AgentConfig;
    userMessage: UserMessageEvent;
    sandbox: SandboxExecutor;
    tools: unknown;
    model: LanguageModel;
    tenantId: string;
    sessionId: string;
    eventLog: SqlEventLog;
    /** Turn abort signal — hand to NodeHarnessRuntime({ abortSignal }). */
    abortSignal?: AbortSignal;
  }): Promise<unknown>;

  /** Optional outcome supervisor hook (user.define_outcome), bound to the
   *  session's tenant. See SessionMachineDeps.runOutcome. */
  runOutcome?(
    input: Parameters<NonNullable<SessionMachineDeps["runOutcome"]>>[0] & {
      tenantId: string;
      sessionId: string;
    },
  ): Promise<void>;

  /** Sandbox workdir root, e.g. /app/data/sandboxes. Per-session dirs
   *  are joined under it. */
  sandboxWorkdirRoot: string;

  /** SQL dialect under the SqlClient. Threaded through to SqlStreamRepo
   *  so its appendChunk picks the right JSON-array append (json_insert
   *  on sqlite, jsonb concat on postgres). */
  sqlDialect?: "sqlite" | "postgres";
}

interface SessionEntry {
  machine: SessionStateMachine;
  sandbox: SandboxExecutor;
  eventLog: SqlEventLog;
}

interface FileResourceMount {
  fileId: string;
  mountPath?: string;
}

interface SharedSessionResourceRow {
  id: string;
  type: string;
  config: string;
}

/**
 * Directory user-attached files land in for THIS sandbox: the sibling of
 * its session outputs dir. Session-scoped sandboxes → `/mnt/session/uploads`;
 * agent-scoped ones (one box shared by every session of an agent) →
 * `/mnt/sessions/<sid>/uploads`, so two sessions never see each other's
 * attachments.
 */
export function sessionUploadsDir(sandbox: Pick<SandboxExecutor, "sessionOutputsPath">): string {
  const outputs = (sandbox.sessionOutputsPath?.() ?? DEFAULT_SESSION_OUTPUTS_DIR).replace(/\/+$/, "");
  return posix.join(posix.dirname(outputs), "uploads");
}

/** Last path segment of a stored filename — uploads are validated at
 *  POST /v1/files, but rows written by older builds / other writers must
 *  not be able to steer the mount path either. */
function safeMountFilename(filename: string | null | undefined, fallback: string): string {
  const base = (filename ?? "").split(/[\\/]/).pop()?.trim() ?? "";
  // eslint-disable-next-line no-control-regex
  if (!base || base === "." || base === ".." || /[\u0000-\u001f\u007f]/.test(base)) return fallback;
  return base;
}

export class SessionRegistry {
  private map = new Map<string, Promise<SessionEntry>>();
  /** sessionId → fileId → sandbox path the file was written to. Lets a
   *  live session take ONE new attachment without rewriting (and clobbering
   *  the agent's edits to) every file mounted before it. Process-local: a
   *  rebuilt sandbox remounts everything from the resource rows. */
  private mountedFiles = new Map<string, Map<string, string>>();

  constructor(private deps: SessionRegistryDeps) {}

  /**
   * Get-or-create the SessionStateMachine for a session. Lazy: the
   * sandbox + adapter aren't built until first access. Cached: the same
   * machine is reused across HTTP requests (so chokidar watcher /
   * recovery / repeated user.messages all hit the same in-memory state).
   */
  async getOrCreate(sessionId: string, tenantId: string): Promise<SessionEntry> {
    let p = this.map.get(sessionId);
    if (!p) {
      p = this.build(sessionId, tenantId);
      this.map.set(sessionId, p);
      const pending = p;
      void pending.catch(() => {
        if (this.map.get(sessionId) === pending) this.map.delete(sessionId);
      });
    }
    return p;
  }

  /**
   * Process-startup orphan reconciliation for sessions the work queue
   * will NOT resume. Interrupted turns that still have a live work item
   * (pending/running in session_work_items) are owned by the queue: it
   * reclaims the stale lease and re-runs the turn, reconciling the orphan
   * first (NodeSessionWorkQueue recovery policy). Touching those here
   * would also clobber a turn that another replica is still running
   * during a rolling deploy.
   *
   * What's left — status='running' with nothing to resume (no queue
   * row, or its row already failed/dead) — gets its event log cleaned up
   * (placeholder agent.message + tool_result events) and flips to idle.
   */
  async bootstrap(): Promise<void> {
    const r = await this.deps.sql
      .prepare(
        `SELECT id, tenant_id FROM sessions s
          WHERE s.status='running' AND s.turn_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM session_work_items w
               WHERE w.session_id = s.id AND w.status IN ('pending', 'running'))`,
      )
      .all<{ id: string; tenant_id: string }>();
    const rows = r.results ?? [];
    if (rows.length === 0) return;
    log.info({ op: "session_registry.bootstrap", recovering: rows.length }, `bootstrap: recovering ${rows.length} interrupted session(s)`);
    for (const row of rows) {
      const entry = await this.getOrCreate(row.id, row.tenant_id);
      try {
        await entry.machine.onWake();
      } catch (err) {
        log.error(
          { err, op: "session_registry.bootstrap.on_wake_failed", session_id: row.id },
          `bootstrap onWake(${row.id}) failed`,
        );
      }
    }
  }

  /**
   * Tear down all in-process sessions on shutdown. Best-effort; the
   * sessions row stays as-is (status='idle' for normal exits, status=
   * 'running' for kill -9, which the next bootstrap will handle).
   */
  async shutdown(): Promise<void> {
    for (const p of this.map.values()) {
      try {
        const entry = await p;
        if (entry.sandbox.destroy) await entry.sandbox.destroy();
      } catch {
        /* best-effort */
      }
    }
    this.map.clear();
  }

  /**
   * Destroy one realized session sandbox and evict it from the in-process
   * cache. Used by DELETE /v1/sessions/:id. If the session was never
   * realized, there is no sandbox to tear down.
   */
  async destroy(sessionId: string): Promise<void> {
    const p = this.map.get(sessionId);
    this.mountedFiles.delete(sessionId);
    if (!p) return;
    this.map.delete(sessionId);
    try {
      const entry = await p;
      if (entry.sandbox.destroy) await entry.sandbox.destroy();
    } catch (err) {
      log.warn(
        { err, op: "session_registry.destroy_failed", session_id: sessionId },
        "session sandbox destroy failed",
      );
    }
  }

  /**
   * Remount the current resource set into an already-realized sandbox.
   * If the session has not warmed yet, initial provisioning will mount
   * resources when getOrCreate() eventually builds it. File resources this
   * process already wrote are skipped — rewriting them would discard the
   * agent's edits to its copy.
   */
  async refreshResources(sessionId: string, tenantId: string): Promise<boolean> {
    const p = this.map.get(sessionId);
    if (!p) return false;
    const entry = await p;
    const sessionRuntime = await this.loadSessionRuntimeContext(sessionId, tenantId);
    if (sessionRuntime.isSetup) return true;
    await this.provisionSandboxResources({
      sessionId,
      tenantId,
      sandbox: entry.sandbox,
      environment: sessionRuntime.environmentSnapshot,
      environmentId: sessionRuntime.environmentId,
      restoreWorkspace: false,
      onlyNewFiles: true,
    });
    return true;
  }

  /**
   * Write one file resource into the session's sandbox NOW and return the
   * path it landed at. Called by POST /v1/sessions/:id/resources so an
   * attachment is on disk before the caller's next user.message can start a
   * turn — and so the caller learns the real path to tell the agent.
   *
   * Realizes the sandbox if the session hasn't warmed yet (the turn that
   * follows needs it anyway). Unlike the best-effort mount at sandbox start,
   * a failure here throws: the caller is waiting on exactly this file.
   * Returns null for setup sessions, which never get a computer.
   */
  async mountFileResource(
    sessionId: string,
    tenantId: string,
    resource: { fileId: string; mountPath?: string },
  ): Promise<string | null> {
    const sessionRuntime = await this.loadSessionRuntimeContext(sessionId, tenantId);
    if (sessionRuntime.isSetup) return null;
    const entry = await this.getOrCreate(sessionId, tenantId);
    // A cold start just mounted every resource row, this one included.
    const already = this.mountedFiles.get(sessionId)?.get(resource.fileId);
    if (already && (!resource.mountPath || resource.mountPath === already)) return already;
    return this.writeFileResource(sessionId, tenantId, entry.sandbox, resource);
  }

  /**
   * Abort the in-flight turn for a session in THIS process. Routed from
   * POST /v1/sessions/:id/events `user.interrupt` (NodeSessionRouter).
   * The machine's AbortController is plumbed into the harness
   * (HarnessRuntime.abortSignal → streamText); the turn unwinds and emits
   * its own session.status_idle. Resolves true when a turn was running
   * here; turns on other replicas are reached via the work queue's
   * cancel flag instead.
   */
  async interrupt(sessionId: string): Promise<boolean> {
    const p = this.map.get(sessionId);
    if (!p) return false;
    try {
      const entry = await p;
      return entry.machine.interrupt({ kind: "user_interrupt" });
    } catch {
      return false; // getOrCreate failed — nothing to abort
    }
  }

  // ── helpers ─────────────────────────────────────────────────────────

  private async provisionSandboxResources(input: {
    sessionId: string;
    tenantId: string;
    sandbox: SandboxExecutor;
    environment?: EnvironmentConfig | null;
    environmentId?: string | null;
    restoreWorkspace: boolean;
    /** Live refresh: skip file resources this process already wrote. */
    onlyNewFiles?: boolean;
  }): Promise<void> {
    const memoryMounts = await this.buildMemoryMounts(
      input.sessionId,
      input.tenantId,
      input.environment,
    );
    await this.deps.sandboxOrchestrator.provision(input.sandbox, {
      sessionId: input.sessionId,
      tenantId: input.tenantId,
      environmentId: input.environmentId ?? undefined,
      memoryMounts,
      mountOutputs: environmentMountsSessionOutputs(input.environment),
      backup: input.restoreWorkspace && input.sandbox.sandboxCapabilities?.().scope !== "agent"
        ? { restoreOnWarm: true } : undefined,
    });
    await this.mountSharedSessionResources(input.sessionId, input.tenantId, input.sandbox);
    await this.mountFileResources(
      input.sessionId,
      input.tenantId,
      input.sandbox,
      input.onlyNewFiles === true,
    );
  }

  private async mountSharedSessionResources(
    sessionId: string,
    tenantId: string,
    sandbox: SandboxExecutor,
  ): Promise<void> {
    const rows = await this.loadSharedSessionResourceRows(sessionId);
    if (rows.length === 0) return;

    const resources: Array<Record<string, unknown>> = [];
    const secretStore = new Map<string, string>();

    for (const row of rows) {
      try {
        const resource = JSON.parse(row.config) as Record<string, unknown>;
        if (typeof resource.id !== "string" || resource.id.length === 0) {
          resource.id = row.id;
        }
        if (typeof resource.type !== "string" || resource.type.length === 0) {
          resource.type = row.type;
        }
        resources.push(resource);

        const secret = await this.deps.sessionSecrets
          ?.get({ tenantId, sessionId, resourceId: row.id })
          .catch((err) => {
            log.warn(
              {
                err,
                op: "session_registry.resource_secret_lookup_failed",
                session_id: sessionId,
                resource_id: row.id,
              },
              "failed to load session resource secret",
            );
            return null;
          });
        if (secret) secretStore.set(row.id, secret);
      } catch (err) {
        log.warn(
          {
            err,
            op: "session_registry.resource_parse_failed",
            session_id: sessionId,
            resource_id: row.id,
          },
          "failed to parse session resource",
        );
      }
    }

    if (resources.length === 0) return;
    await mountResources(
      sandbox,
      resources,
      {} as KVNamespace,
      secretStore,
      undefined,
      tenantId,
    );
  }

  private async loadSharedSessionResourceRows(
    sessionId: string,
  ): Promise<SharedSessionResourceRow[]> {
    const rows = await this.deps.sql
      .prepare(
        `SELECT id, type, config
           FROM session_resources
          WHERE session_id = ?
            AND type IN ('github_repository', 'github_repo', 'env', 'env_secret')
          ORDER BY created_at`,
      )
      .bind(sessionId)
      .all<SharedSessionResourceRow>()
      .catch((err) => {
        log.warn(
          {
            err,
            op: "session_registry.resource_query_failed",
            session_id: sessionId,
          },
          "failed to query session resources",
        );
        return { results: [] as SharedSessionResourceRow[] };
      });
    return rows.results ?? [];
  }

  private async buildMemoryMounts(
    sessionId: string,
    tenantId: string,
    environment?: EnvironmentConfig | null,
  ): Promise<OrchestratorMemoryMount[]> {
    const memoryBindings = await this.loadMemoryBindings(sessionId, tenantId, environment);
    const memoryMounts: OrchestratorMemoryMount[] = [];
    for (const binding of memoryBindings) {
      const store = await this.deps.memoryService.getStore({
        tenantId,
        storeId: binding.store_id,
      });
      if (!store) continue;
      memoryMounts.push({
        storeName: store.name,
        storeId: binding.store_id,
        readOnly: binding.access === "read_only",
      });
    }
    return memoryMounts;
  }

  private async mountFileResources(
    sessionId: string,
    tenantId: string,
    sandbox: SandboxExecutor,
    onlyNew = false,
  ): Promise<void> {
    if (!this.deps.filesService || !this.deps.filesBlob) return;
    const resources = await this.loadFileResourceMounts(sessionId);
    const mounted = this.mountedFiles.get(sessionId);
    for (const resource of resources) {
      if (onlyNew && mounted?.has(resource.fileId)) continue;
      try {
        await this.writeFileResource(sessionId, tenantId, sandbox, resource);
      } catch (err) {
        log.warn(
          {
            err,
            op: "session_registry.file_resource_mount_failed",
            session_id: sessionId,
            file_id: resource.fileId,
          },
          "failed to mount session file resource",
        );
      }
    }
  }

  /** Copy one file resource's bytes into the sandbox. Throws when the
   *  file row / blob is gone or the sandbox write fails. */
  private async writeFileResource(
    sessionId: string,
    tenantId: string,
    sandbox: SandboxExecutor,
    resource: FileResourceMount,
  ): Promise<string> {
    if (!this.deps.filesService || !this.deps.filesBlob) {
      throw new Error("file storage is not configured");
    }
    const file = await this.deps.filesService.get({ tenantId, fileId: resource.fileId });
    if (!file) throw new Error(`file ${resource.fileId} not found`);
    const object = await this.deps.filesBlob.get(file.r2_key);
    if (!object) throw new Error(`file ${resource.fileId} has no stored content`);
    const bytes = await object.bytes();
    const mountPath =
      resource.mountPath ??
      posix.join(sessionUploadsDir(sandbox), safeMountFilename(file.filename, resource.fileId));
    if (sandbox.writeFileBytes) {
      await sandbox.writeFileBytes(mountPath, bytes);
    } else {
      await sandbox.writeFile(mountPath, new TextDecoder().decode(bytes));
    }
    let mounted = this.mountedFiles.get(sessionId);
    if (!mounted) this.mountedFiles.set(sessionId, (mounted = new Map()));
    mounted.set(resource.fileId, mountPath);
    return mountPath;
  }

  private async loadFileResourceMounts(sessionId: string): Promise<FileResourceMount[]> {
    const rows = await this.deps.sessionsService
      .listResourcesBySession({ sessionId })
      .catch((err) => {
        log.warn(
          {
            err,
            op: "session_registry.file_resource_query_failed",
            session_id: sessionId,
          },
          "failed to query session file resources",
        );
        return [];
      });
    const mounts: FileResourceMount[] = [];
    for (const row of rows) {
      if (row.type !== "file") continue;
      try {
        const resource = row.resource as {
          file_id?: string;
          id?: string;
          mount_path?: string;
        };
        const fileId = resource.file_id ?? resource.id;
        if (!fileId) continue;
        mounts.push({
          fileId,
          ...(resource.mount_path ? { mountPath: resource.mount_path } : {}),
        });
      } catch (err) {
        log.warn(
          {
            err,
            op: "session_registry.file_resource_parse_failed",
            session_id: sessionId,
          },
          "failed to parse session file resource",
        );
      }
    }
    return mounts;
  }

  private async build(
    sessionId: string,
    tenantId: string,
  ): Promise<SessionEntry> {
    const sandboxWorkdir = join(this.deps.sandboxWorkdirRoot, sessionId);
    // A new sandbox object starts with nothing mounted (also covers a
    // retried build after a failed one).
    this.mountedFiles.delete(sessionId);
    const sessionRuntime = await this.loadSessionRuntimeContext(sessionId, tenantId);
    const environment = sessionRuntime.environmentSnapshot;
    // Config interviews use platform setup tools only. Never reserve a machine,
    // mount credentials/resources, or offer host file execution for setup.
    const unavailable = async (): Promise<never> => { throw new Error("Computer tools are unavailable during setup. Start a work session to use them."); };
    const sandbox: SandboxExecutor = sessionRuntime.isSetup
      ? { exec: unavailable, readFile: unavailable, writeFile: unavailable }
      : await this.deps.buildSandbox(sessionId, sandboxWorkdir, environment, {
      tenantId,
      agentId: sessionRuntime.agentId,
    });

    try {
      if (sessionRuntime.isSetup) log.info({ op: "session_registry.setup_without_computer", session_id: sessionId }, "Starting setup without provisioning a computer");
      if (!sessionRuntime.isSetup) await this.provisionSandboxResources({
        sessionId,
        tenantId,
        sandbox,
        environment,
        environmentId: sessionRuntime.environmentId,
        restoreWorkspace: true,
      });

      const eventLog = this.deps.newEventLog(sessionId);
      const streams = new SqlStreamRepo(this.deps.sql, sessionId, this.deps.sqlDialect ?? "sqlite");

      const adapter = new RuntimeAdapterImpl({
        sql: this.deps.sql,
        eventLog,
        streams,
        sandbox,
        // Node has no eviction — leave hintTurnInFlight unset.
      });

      // Status transitions on Node are DB writes, not published events —
      // tap the adapter so onSessionEvent consumers (outbound webhooks)
      // see them as synthesized session.status_* events.
      if (this.deps.onSessionEvent) {
        const tap = (type: SessionEvent["type"]) => {
          try {
            this.deps.onSessionEvent?.(tenantId, sessionId, { type } as SessionEvent);
          } catch {
            // never let webhook fan-out break a turn
          }
        };
        const beginTurn = adapter.beginTurn.bind(adapter);
        adapter.beginTurn = async (sid, turnId) => {
          await beginTurn(sid, turnId);
          tap("session.status_running");
        };
        const endTurn = adapter.endTurn.bind(adapter);
        adapter.endTurn = async (sid, turnId, status) => {
          await endTurn(sid, turnId, status);
          tap(status === "idle" ? "session.status_idle" : "session.status_terminated");
        };
        const terminate = adapter.terminate.bind(adapter);
        adapter.terminate = async (sid, reason) => {
          await terminate(sid, reason);
          tap("session.status_terminated");
        };
      }

      // Per-session model / reasoning override (`session.metadata.model`
      // + `session.metadata.reasoning_level`, written by the console
      // composer picker) beats the agent's configured values for THIS
      // session — see lib/session-model-override.ts. Read fresh each turn
      // so a mid-session POST /v1/sessions/:id metadata change applies on
      // the next message. Overlaying on the loadAgent result means
      // buildModel (card lookup + endpoint routing), buildTools and the
      // harness all see the effective values with no extra plumbing.
      const applySessionReasoningOverride = async (
        agent: AgentConfig | null,
        turn?: { event?: { id?: string; metadata?: unknown } },
      ): Promise<AgentConfig | null> => {
        if (!agent) return agent;
        try {
          const row = await this.deps.sql
            .prepare(`SELECT metadata FROM sessions WHERE tenant_id = ? AND id = ?`)
            .bind(tenantId, sessionId)
            .first<{ metadata: string | Record<string, unknown> | null }>();
          const raw = row?.metadata;
          let meta = (raw == null
            ? null
            : typeof raw === "string"
              ? JSON.parse(raw)
              : raw) as Record<string, unknown> | null;
          // A scheduled turn (the bot's own `schedule` wakeup) never runs on
          // a session's subscription engine: scheduled work stays on the
          // agent's own engine (the operator's rule for subscriptions), and
          // such turns skip any admission cap the client keeps. The saved
          // Claude Code conversation stays: its next turn sees this one was
          // run without it and reseeds from the log (missedTurns).
          if (meta && isScheduledTurn(turn?.event) && isSdkHarness(readSessionModelOverride(meta).harness)) {
            const { harness: _h, model: _m, ...rest } = meta;
            meta = rest;
          }
          return await applySessionModelOverride(
            agent,
            meta,
            this.deps.isKnownModel
              ? (modelId) => this.deps.isKnownModel!(tenantId, modelId)
              : undefined,
          );
        } catch {
          // Best-effort — a malformed metadata blob must not kill the turn.
        }
        return agent;
      };

      const machine = new SessionStateMachine({
        sessionId,
        tenantId,
        adapter,
        sandbox,
        loadAgent: async (agentId, turn) => {
          // A Composio-scoped agent's session must not keep the shared
          // vault (tenant-wide router): fix it, or refuse the turn.
          await this.deps.reconcileSessionScope?.(tenantId, sessionId, agentId);
          // Setup sessions edit the LIVE agent (update_harness writes the
          // row) and can be resumed later from the agent page after manual
          // edits — so they must see the current config, not the snapshot
          // frozen at creation, or the preamble shows a stale harness and
          // the setup agent re-applies old values over the user's edits.
          if (sessionRuntime.isSetup) {
            const live = await this.deps.agentsService.get({ tenantId, agentId });
            if (live) return applySessionReasoningOverride(live, turn);
          }
          // Prefer the session's frozen agent snapshot (CF SessionDO
          // parity). The snapshot carries per-session enrichments the live
          // row never sees: the Slack signal-protocol prompt the install
          // bridge appends to `system` (without it, Slack-bound agents
          // reply into the event log and never post back to the thread),
          // and console-injected per-session mcp_servers. Snapshot use is
          // safe again now that model-card lookups thread tenantId
          // explicitly instead of reading it off the agent object.
          //
          // Read it fresh every turn (one PK lookup), never from a copy
          // taken when this machine was built: the snapshot can be refreshed
          // in place — a Composio graft attaches newly connected apps to the
          // agent's OPEN sessions (refreshSessionsAfterGraft) — and a cached
          // copy hid those tools from a long-lived chat until a restart,
          // while new sessions already had them.
          const agentSnapshot = await this.loadAgentSnapshot(sessionId, tenantId);
          if (agentSnapshot && (!agentSnapshot.id || agentSnapshot.id === agentId)) {
            return applySessionReasoningOverride(agentSnapshot, turn);
          }
          const row = await this.deps.agentsService.get({ tenantId, agentId });
          return applySessionReasoningOverride(row ?? null, turn);
        },
        // Memory + outputs mounting happens in the orchestrator above.
        // SessionStateMachine still accepts the hooks for CF parity but
        // Node passes no-ops since the work has already been done.
        mountMemoryStores: async () => {},
        mountSessionOutputs: async () => {},
        buildModel: (agent) => this.deps.buildModel(agent, tenantId),
        buildTools: (agent, sb) => this.deps.buildTools(agent, sb, { tenantId, sessionId, environment }),
        buildHarness: () => this.deps.buildHarness(),
        buildHarnessContext: (input) =>
          this.deps.buildHarnessContext({
            ...input,
            tenantId,
            sessionId,
            // Turn-scoped (lease-fenced) log when the work queue supplied one.
            eventLog: (input.eventLog as SqlEventLog | undefined) ?? eventLog,
          }),
        ...(this.deps.runOutcome
          ? { runOutcome: (input) => this.deps.runOutcome!({ ...input, tenantId, sessionId }) }
          : {}),
        publish: (event: SessionEvent) => {
          this.deps.hub.publish(sessionId, event);
          try {
            this.deps.onSessionEvent?.(tenantId, sessionId, event);
          } catch {
            // webhook fan-out must never break the turn pipeline
          }
        },
      });

      return { machine, sandbox, eventLog };
    } catch (err) {
      try {
        if (sandbox.destroy) await sandbox.destroy();
      } catch (destroyErr) {
        log.warn(
          { err: destroyErr, op: "session_registry.build_cleanup_failed", session_id: sessionId },
          "failed to destroy sandbox after session build error",
        );
      }
      throw err;
    }
  }

  private async loadAgentSnapshot(sessionId: string, tenantId: string): Promise<AgentConfig | null> {
    const row = await this.deps.sql
      .prepare(`SELECT agent_snapshot FROM sessions WHERE tenant_id = ? AND id = ?`)
      .bind(tenantId, sessionId)
      .first<{ agent_snapshot: string | Record<string, unknown> | null }>();
    const raw = row?.agent_snapshot ?? null;
    // Postgres JSON columns can come back already parsed.
    if (raw !== null && typeof raw === "object") return raw as unknown as AgentConfig;
    return parseAgentSnapshot(raw);
  }

  private async loadSessionRuntimeContext(
    sessionId: string,
    tenantId: string,
  ): Promise<{
    environmentId: string | null;
    environmentSnapshot: EnvironmentConfig | null;
    agentSnapshot: AgentConfig | null;
    agentId: string | null;
    isSetup: boolean;
  }> {
    const row = await this.deps.sql
      .prepare(
        `SELECT agent_id, environment_id, environment_snapshot, agent_snapshot, metadata FROM sessions WHERE tenant_id = ? AND id = ?`,
      )
      .bind(tenantId, sessionId)
      .first<{
        agent_id: string | null;
        environment_id: string | null;
        environment_snapshot: string | null;
        agent_snapshot: string | null;
        metadata: string | Record<string, unknown> | null;
      }>();
    const metadata = typeof row?.metadata === "string" ? JSON.parse(row.metadata) : row?.metadata;
    return {
      isSetup: metadata?.oma_setup === true,
      environmentId: row?.environment_id ?? null,
      environmentSnapshot: parseEnvironmentSnapshot(row?.environment_snapshot),
      agentSnapshot: parseAgentSnapshot(row?.agent_snapshot),
      agentId: row?.agent_id ?? parseAgentSnapshot(row?.agent_snapshot)?.id ?? null,
    };
  }

  private async loadMemoryBindings(
    sessionId: string,
    tenantId: string,
    environment?: EnvironmentConfig | null,
  ): Promise<Array<{
    store_id: string;
    access: string;
    instructions?: string;
  }>> {
    const byStore = new Map<string, { store_id: string; access: string; instructions?: string }>();

    await this.addEnvironmentMemoryBindings(byStore, tenantId, environment);

    const legacyRows = await this.deps.sql
      .prepare(`SELECT store_id, access FROM session_memory_stores WHERE session_id = ?`)
      .bind(sessionId)
      .all<{ store_id: string; access: string }>();
    for (const row of legacyRows.results ?? []) {
      byStore.set(row.store_id, {
        store_id: row.store_id,
        access: row.access === "read_only" ? "read_only" : "read_write",
      });
    }

    // Both dialects store session_resources as a JSON `config` blob since
    // migration 0002 reconciled PG with the cf-auth shape — the old PG
    // exploded-columns fork (SELECT memory_store_id, ...) is gone.
    const resourceRows = await this.deps.sql
      .prepare(`SELECT config FROM session_resources WHERE session_id = ? AND type = 'memory_store'`)
      .bind(sessionId)
      .all<{ config: string }>();
    for (const row of resourceRows.results ?? []) {
      try {
        const resource = JSON.parse(row.config) as {
          memory_store_id?: string;
          store_id?: string;
          access?: string;
        };
        const storeId = resource.memory_store_id ?? resource.store_id;
        if (!storeId) continue;
        byStore.set(storeId, {
          store_id: storeId,
          access: resource.access === "read_only" ? "read_only" : "read_write",
        });
      } catch (err) {
        log.warn(
          { err, op: "session_registry.memory_resource_parse_failed", session_id: sessionId },
          "failed to parse session memory resource",
        );
      }
    }

    return [...byStore.values()];
  }

  private async addEnvironmentMemoryBindings(
    byStore: Map<string, { store_id: string; access: string; instructions?: string }>,
    tenantId: string,
    environment?: EnvironmentConfig | null,
  ): Promise<void> {
    const refs = environmentMemoryStoreRefs(environment);
    if (refs.length === 0) return;

    let storesByName: Map<string, string> | null = null;
    for (const ref of refs) {
      let storeId = ref.storeId;
      if (!storeId && ref.name) {
        storesByName ??= await this.loadMemoryStoresByName(tenantId);
        storeId = storesByName.get(ref.name);
      }
      if (!storeId) {
        log.warn(
          {
            op: "session_registry.environment_memory_unresolved",
            environment_id: environment?.id,
            store_name: ref.name,
          },
          "environment memory store could not be resolved",
        );
        continue;
      }
      byStore.set(storeId, {
        store_id: storeId,
        access: ref.access,
        ...(ref.instructions ? { instructions: ref.instructions } : {}),
      });
    }
  }

  private async loadMemoryStoresByName(tenantId: string): Promise<Map<string, string>> {
    const stores = await this.deps.memoryService.listStores({
      tenantId,
      status: "active",
    });
    return new Map(stores.map((store) => [store.name, store.id]));
  }
}

function parseEnvironmentSnapshot(value: string | null | undefined): EnvironmentConfig | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as EnvironmentConfig;
  } catch (err) {
    log.warn(
      { err, op: "session_registry.environment_snapshot_parse_failed" },
      "failed to parse environment snapshot",
    );
    return null;
  }
}

function parseAgentSnapshot(value: string | null | undefined): AgentConfig | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as AgentConfig;
  } catch (err) {
    log.warn(
      { err, op: "session_registry.agent_snapshot_parse_failed" },
      "failed to parse agent snapshot",
    );
    return null;
  }
}
