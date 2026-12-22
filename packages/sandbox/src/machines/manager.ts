import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { generateAgentMachineId } from "@open-managed-agents/shared";
import type { AcquiredBox, SandboxBoxProvider } from "../adapters/daytona-box-provider";
import type { DaytonaClient, DaytonaModule, DaytonaSandboxInstance } from "../adapters/daytona-types";
import { OMA_BOX_LABELS, isDaytonaBoxGone, isDaytonaNotFound, loadDaytonaModule, mapDaytonaProvisionError } from "../adapters/daytona-types";
import { buildDaytonaBootstrapScript } from "../adapters/daytona";
import type { SandboxBrowserEndpoint } from "../ports";
import { DEFAULT_ATTACHMENT_STALE_MS, AgentDeletedError, MachineBusyError, MachineLockedError, MachineConfigMismatchError } from "./ports";
import type { AgentMachineRow, AgentMachineSpec, AgentMachineStore } from "./ports";

export interface AgentMachineManagerOptions {
  store: AgentMachineStore;
  apiKey?: string;
  apiUrl?: string;
  daytonaModule?: DaytonaModule;
  workerId?: string;
  /** Stamped on every created box (and backfilled onto this deployment's
   *  older boxes) so cleanup can tell several OMA installs sharing one
   *  provider account apart. */
  deploymentId?: string;
  /** Guard for box CREATION: a session that outlives its deleted agent must
   *  not provision a fresh persistent computer nobody owns. */
  agentExists?: (tenantId: string, agentId: string) => Promise<boolean>;
  bootstrap?: (sb: DaytonaSandboxInstance, spec: AgentMachineSpec) => Promise<void>;
  browserEndpoint?: (sb: DaytonaSandboxInstance, generation: number) => Promise<SandboxBrowserEndpoint | null>;
  snapshot?: (row: AgentMachineRow, sb: DaytonaSandboxInstance) => Promise<void>;
  restore?: (row: AgentMachineRow, sb: DaytonaSandboxInstance) => Promise<void>;
  now?: () => number;
  /** Set to zero when a host owns the periodic scheduler, or in tests. */
  tickIntervalMs?: number;
  logger?: { warn(message: string, detail?: unknown): void };
}

export interface AgentMachineProviderInput {
  tenantId: string;
  agentId: string;
  sessionId: string;
  spec: AgentMachineSpec;
}

const LOCK_TTL_MS = 60_000;
const LOCK_WAIT_MS = 120_000;

export interface DestroyedMachine {
  /** `null` when the agent had no computer. */
  machineId: string | null;
  /** Provider boxes removed (or found already gone) by this call. */
  providerRefs: string[];
}

/** One durable machine per tenant + agent. Stopping preserves its disk, and
 * detaching a session preserves both the box and the other sessions using
 * it. Only `destroy` — the owning agent was deleted — removes a box. */
export class AgentMachineManager {
  readonly workerId: string;
  private clientPromise: Promise<DaytonaClient> | null = null;
  private loadedModule: DaytonaModule | null = null;
  private readonly providers = new Set<AgentBoxProvider>();
  private readonly heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<void> | null = null;
  private disposed = false;
  private readonly now: () => number;

  constructor(readonly options: AgentMachineManagerOptions) {
    this.workerId = options.workerId ?? `machine-worker-${randomUUID()}`;
    this.now = options.now ?? Date.now;
    const interval = options.tickIntervalMs ?? 30_000;
    if (interval > 0) {
      this.timer = setInterval(() => {
        void this.tick().catch((err) => this.warn("agent machine heartbeat failed", err));
      }, interval);
      this.timer.unref();
    }
  }

  provider(input: AgentMachineProviderInput): AgentBoxProvider {
    if (this.disposed) throw new Error("agent machine manager is disposed");
    for (const value of [input.tenantId, input.agentId, input.sessionId]) {
      if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("invalid agent machine identity");
    }
    const provider = new AgentBoxProvider(this, input);
    this.providers.add(provider);
    return provider;
  }

  get(tenantId: string, agentId: string): Promise<AgentMachineRow | null> {
    return this.options.store.get(tenantId, agentId);
  }

  async start(tenantId: string, agentId: string, spec: AgentMachineSpec): Promise<AgentMachineRow> {
    await this.acquire({ tenantId, agentId, spec });
    return (await this.get(tenantId, agentId))!;
  }

  /** Inspect the running provider box without starting or creating it. */
  async getBox(tenantId: string, agentId: string): Promise<AcquiredBox | null> {
    const row = await this.get(tenantId, agentId);
    if (!row?.providerRef) return null;
    try {
      const sb = await (await this.client()).get(row.providerRef);
      if (sb.state !== "started") return null;
      return { sb, generation: row.generation, freshlyCreated: false };
    } catch (err) {
      if (isDaytonaNotFound(err, this.options.daytonaModule)) return null;
      throw err;
    }
  }

  async stop(tenantId: string, agentId: string): Promise<AgentMachineRow | null> {
    const initial = await this.get(tenantId, agentId);
    if (!initial) return null;
    return this.withLock(initial.id, async () => {
      const row = (await this.options.store.getById(initial.id))!;
      await this.pollAttachedProcesses(row);
      const live = await this.options.store.liveAttachments(row.id, this.now());
      // Background work is checked against Daytona below; stale host
      // counters must not prevent an already completed machine from stopping.
      const busy = live.filter((a) => a.turnActive || a.viewers > 0);
      if (busy.length) throw new MachineBusyError("agent machine has active work or viewers", { sessions: [...new Set(busy.map((a) => a.sessionId))] });
      await this.options.store.update(row.id, { state: "stopping", desiredState: "stopped" }, this.now());
      try {
        const box = row.providerRef
          ? await this.getProviderBox(row.providerRef, row.generation)
          : null;
        if (box && box.sb.state !== "stopped" && box.sb.state !== "archived") {
          // Catch orphan processes left by a crashed host. An expired
          // attachment alone does not prove that its Linux work finished.
          if (await this.hasRunningProcesses(box.sb)) throw new MachineBusyError("agent machine has running background processes");
          await this.options.snapshot?.(row, box.sb);
          await box.sb.stop(120);
        }
        await this.options.store.update(row.id, { state: "stopped", lastStoppedAt: this.now(), errorReason: null }, this.now());
        await this.event(row, "stopped");
      } catch (err) {
        await this.options.store.update(row.id, {
          state: err instanceof MachineBusyError ? row.state : "error",
          desiredState: err instanceof MachineBusyError ? row.desiredState : "stopped",
          errorReason: err instanceof MachineBusyError ? row.errorReason : String(err),
        }, this.now());
        throw err;
      }
      return (await this.options.store.getById(row.id))!;
    });
  }

  /** Permanently remove an agent's computer: every provider box labelled
   * with this machine + tenant, then the row and its attachments. Called
   * when the owning agent is deleted and by the orphan sweeper. Idempotent
   * — no row, or a box that is already gone, is success. A provider failure
   * leaves the row in `deleting` with the reason and rethrows, so the
   * sweeper retries; the row is never dropped while its box may still exist. */
  async destroy(tenantId: string, agentId: string, opts: { reason?: string } = {}): Promise<DestroyedMachine> {
    const initial = await this.get(tenantId, agentId);
    if (!initial) return { machineId: null, providerRefs: [] };
    return this.withLock(initial.id, async () => {
      const row = await this.options.store.getById(initial.id);
      // A concurrent destroy finished while this one waited for the lease.
      if (!row) return { machineId: initial.id, providerRefs: [] };
      await this.options.store.update(row.id, { state: "deleting", desiredState: "stopped" }, this.now());
      const providerRefs: string[] = [];
      try {
        const client = await this.client();
        const mod = this.options.daytonaModule ?? this.loadedModule;
        const boxes = new Map<string, DaytonaSandboxInstance>();
        // Only a box carrying this machine's and tenant's labels — and not
        // claimed by another deployment — is ever deleted.
        const consider = (sb: DaytonaSandboxInstance) => {
          const claimedBy = sb.labels?.[OMA_BOX_LABELS.deployment];
          const foreign = !!claimedBy && !!this.options.deploymentId && claimedBy !== this.options.deploymentId;
          if (ownsBox(sb, row) && !foreign) boxes.set(sb.id, sb);
          else this.warn(`machine ${row.id}: provider box ${sb.id} is not this deployment's box for the machine; leaving it`);
        };
        if (row.providerRef) {
          try { consider(await client.get(row.providerRef)); }
          catch (err) { if (!isDaytonaBoxGone(err, mod)) throw err; }
        }
        // Also covers a box created just before a crash lost its id.
        for await (const sb of client.list({ labels: { [OMA_BOX_LABELS.machine]: row.id } })) {
          if (!boxes.has(sb.id)) consider(sb);
        }
        for (const sb of boxes.values()) {
          try { await client.delete(sb, 60); }
          catch (err) { if (!isDaytonaBoxGone(err, mod)) throw err; }
          providerRefs.push(sb.id);
        }
        await this.event(row, "deleted", { reason: opts.reason ?? "agent_deleted", provider_refs: providerRefs });
        await this.options.store.delete(row.id);
        return { machineId: row.id, providerRefs };
      } catch (err) {
        await this.options.store.update(row.id, { state: "deleting", errorReason: String(err), errorCount: row.errorCount + 1 }, this.now());
        await this.event(row, "delete_failed", { message: String(err), reason: opts.reason ?? "agent_deleted" });
        throw err;
      }
    });
  }

  async acquire(input: Pick<AgentMachineProviderInput, "tenantId" | "agentId" | "spec">): Promise<AcquiredBox> {
    const { row, created: firstUse } = await this.options.store.insertIfAbsent({
      id: generateAgentMachineId(), tenantId: input.tenantId, agentId: input.agentId,
      provider: "daytona", spec: input.spec,
      bootstrapHash: createHash("sha256").update(JSON.stringify(input.spec)).digest("hex"), now: this.now(),
    });
    // Checked only when the row is new, so the per-operation path of an
    // existing computer pays nothing for it.
    if (firstUse && !(await this.agentStillExists(row.tenantId, row.agentId))) {
      await this.options.store.delete(row.id);
      throw new AgentDeletedError();
    }
    if (canonicalSpec(row.config) !== canonicalSpec(input.spec)) throw new MachineConfigMismatchError();
    return this.withLock(row.id, async () => {
      const current = await this.options.store.getById(row.id);
      // The agent was deleted while this call waited for the lease: its
      // computer is gone, or `deleting` and awaiting a retried removal.
      if (!current || current.state === "deleting") throw new AgentDeletedError();
      const client = await this.client();
      let sb: DaytonaSandboxInstance | null = null;
      let created = false;
      try {
        if (current.providerRef) {
          try { sb = await client.get(current.providerRef); }
          catch (err) { if (!isDaytonaNotFound(err, this.options.daytonaModule)) throw err; }
        }
        if (!sb) {
          // Recover the create→DB-write crash window by the immutable
          // machine label before creating another chargeable box.
          for await (const s of client.list({ labels: { [OMA_BOX_LABELS.machine]: current.id } })) {
            if (s.labels?.[OMA_BOX_LABELS.tenant] === current.tenantId) { sb = s; break; }
          }
        }
        const previousRef = current.providerRef;
        if (!sb) {
          if (!firstUse && !(await this.agentStillExists(current.tenantId, current.agentId))) throw new AgentDeletedError();
          await this.options.store.update(current.id, { state: previousRef ? "recreating" : "creating", desiredState: "running" }, this.now());
          sb = await client.create({
            ...(current.snapshot ? { snapshot: current.snapshot } : { image: current.image }),
            name: current.id,
            ...(current.config.desktop ? { user: "root", envVars: { VNC_RESOLUTION: "1280x800" } } : {}),
            labels: {
              [OMA_BOX_LABELS.machine]: current.id, [OMA_BOX_LABELS.tenant]: current.tenantId, [OMA_BOX_LABELS.agent]: current.agentId,
              ...(this.options.deploymentId ? { [OMA_BOX_LABELS.deployment]: this.options.deploymentId } : {}),
            },
            public: false, ephemeral: false,
            autoDeleteInterval: -1, autoArchiveInterval: 0,
            autoStopInterval: current.idleStopMinutes,
          }, { timeout: 180 });
          created = true;
        } else {
          await this.claimForDeployment(sb, current);
        }
        const replacement = !!previousRef && previousRef !== sb.id;
        const generation = replacement ? current.generation + 1 : current.generation;
        // A null hash on an existing row records a replacement whose
        // workspace restore has not completed. Keep it null on failure so
        // the next acquisition retries restore on this SAME new disk.
        const needsRestore = replacement || current.bootstrapHash === null;
        const needsBootstrap = created || previousRef !== sb.id || current.state !== "running" || sb.state !== "started";
        // Persist the provider identity before bootstrap: retrying a failed
        // bootstrap must use the same retained disk, not leak another box.
        // A box that is already running stays `running`: every session
        // attaching to it passes through here, and flipping it to
        // `starting` blanked the console's live view on each session start.
        await this.options.store.update(current.id, {
          providerRef: sb.id, generation, desiredState: "running",
          ...(needsBootstrap || needsRestore ? { state: "starting" as const } : {}),
          bootstrapHash: needsRestore ? null : current.bootstrapHash,
        }, this.now());
        if (sb.state === "error" && sb.recoverable) await sb.recover(120);
        if (sb.state !== "started") await sb.start(120);
        await sb.setAutostopInterval(current.idleStopMinutes);
        // Restore before browser startup: Chromium must not open its
        // profile while the previous profile is being unpacked into it.
        if (needsRestore) {
          await this.options.restore?.({ ...current, providerRef: sb.id, generation }, sb);
          await this.options.store.update(current.id, {
            bootstrapHash: createHash("sha256").update(JSON.stringify(current.config)).digest("hex"),
          }, this.now());
        }
        if (needsBootstrap) {
          await this.options.store.update(current.id, { state: "bootstrapping" }, this.now());
          await this.bootstrap(sb, current.config);
        }
        await sb.refreshActivity();
        await this.options.store.update(current.id, {
          state: "running", lastStartedAt: needsBootstrap ? this.now() : current.lastStartedAt,
          lastActiveAt: this.now(), lastStateSyncAt: this.now(), errorReason: null, errorCount: 0,
        }, this.now());
        if (created || current.state !== "running") await this.event(current, created ? "created" : "started", { provider_ref: sb.id, generation });
        return { sb, generation, freshlyCreated: created };
      } catch (err) {
        await this.options.store.update(current.id, { state: "error", errorReason: String(err), errorCount: current.errorCount + 1 }, this.now());
        await this.event(current, "error", { message: String(err) });
        // The row and server log keep the provider's text; the session gets
        // a message it can act on.
        const mapped = mapDaytonaProvisionError(err);
        if (mapped !== err) this.warn(`machine ${current.id}: provider quota refused the computer`, err);
        throw mapped;
      }
    });
  }

  private async agentStillExists(tenantId: string, agentId: string): Promise<boolean> {
    return this.options.agentExists ? this.options.agentExists(tenantId, agentId) : true;
  }

  /** Boxes created before deployment labels existed get this deployment's
   * label the next time their own machine row reaches them. Never rewrites
   * a box that is already claimed. */
  private async claimForDeployment(sb: DaytonaSandboxInstance, row: AgentMachineRow): Promise<void> {
    const deploymentId = this.options.deploymentId;
    if (!deploymentId || !ownsBox(sb, row) || sb.labels?.[OMA_BOX_LABELS.deployment]) return;
    try { await sb.setLabels({ ...sb.labels, [OMA_BOX_LABELS.deployment]: deploymentId }); }
    catch (err) { this.warn(`machine ${row.id}: could not label box ${sb.id} for this deployment`, err); }
  }

  /** The DB lease serializes lifecycle and tool operations across hosts.
   * Nested calls in the SAME async operation are reentrant; unrelated
   * operations, including ones on this worker, use different lease owners. */
  async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.heldLocks.getStore()?.has(id)) return fn();
    const owner = `${this.workerId}:${randomUUID()}`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (let attempt = 1; !(await this.options.store.tryAcquireLock(id, owner, LOCK_TTL_MS, this.now())); attempt++) {
      if (Date.now() >= deadline) throw new MachineLockedError();
      // `destroy` removes the row; do not wait out the deadline for a lease
      // that can no longer be granted.
      if (attempt % 20 === 0 && !(await this.options.store.getById(id))) throw new AgentDeletedError();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    let leaseError: Error | null = null;
    const timer = setInterval(() => {
      void this.options.store.renewLock(id, owner, LOCK_TTL_MS, this.now()).then((ok) => {
        if (!ok) leaseError = new MachineLockedError("agent machine lifecycle lease was lost");
      }).catch((err: unknown) => { leaseError = err instanceof Error ? err : new Error(String(err)); });
    }, LOCK_TTL_MS / 3);
    timer.unref();
    try {
      const held = new Set(this.heldLocks.getStore());
      held.add(id);
      const result = await this.heldLocks.run(held, fn);
      if (leaseError) throw leaseError;
      return result;
    } finally {
      clearInterval(timer);
      await this.options.store.releaseLock(id, owner);
    }
  }

  async heartbeat(provider: AgentBoxProvider): Promise<void> {
    const row = await this.get(provider.input.tenantId, provider.input.agentId);
    if (!row) return;
    await this.options.store.upsertAttachment({
      machineId: row.id, tenantId: row.tenantId, sessionId: provider.input.sessionId,
      workerId: this.workerId, generation: row.generation, ...provider.flags(), now: this.now(),
    });
  }

  async detach(provider: AgentBoxProvider): Promise<void> {
    this.providers.delete(provider);
    // Only this worker's attachment: another host may be running the session.
    await this.options.store.detach(provider.input.sessionId, this.workerId);
  }

  tick(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.ticking) return this.ticking;
    this.ticking = this.doTick().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async doTick(): Promise<void> {
    const rows = await this.options.store.listByState(["running"]);
    for (const candidate of rows) {
      try {
        await this.withLock(candidate.id, async () => {
          // Re-read under the lease: a stop/recreate can finish while this
          // tick waits. Never overwrite its state with the earlier snapshot.
          const row = await this.options.store.getById(candidate.id);
          if (!row || row.state !== "running") return;
          const box = row.providerRef ? await this.getProviderBox(row.providerRef, row.generation) : null;
          if (!box) {
            await this.options.store.update(row.id, { state: "error", errorReason: "provider machine no longer exists", lastStateSyncAt: this.now() }, this.now());
            return;
          }
          await box.sb.refreshData();
          if (box.sb.state !== "started") {
            await this.options.store.update(row.id, { state: box.sb.state === "archived" ? "archived" : "stopped", lastStateSyncAt: this.now() }, this.now());
            return;
          }
          await this.pollAttachedProcesses(row);
          const live = await this.options.store.liveAttachments(row.id, this.now());
          // The provider process inventory is authoritative. A stale host
          // flag must not keep a finished command's machine billed forever.
          const active = live.some((a) => a.turnActive || a.viewers > 0);
          if (active || await this.hasRunningProcesses(box.sb)) {
            await box.sb.refreshActivity();
            await this.options.store.update(row.id, { lastActiveAt: this.now(), lastStateSyncAt: this.now() }, this.now());
          } else {
            // Daytona counts SDK calls (including our process inventory
            // polling) as activity. Its own auto-stop clock therefore
            // cannot tell monitoring from user work. Enforce the deadline
            // using the platform's last actual activity timestamp.
            const latest = await this.options.store.getById(row.id);
            const lastActiveAt = latest?.lastActiveAt ?? row.lastStartedAt ?? row.createdAt;
            if (this.now() - lastActiveAt >= row.idleStopMinutes * 60_000) {
              // Reentrant lease; stop also checks for newly active work
              // and snapshots the workspace before stopping the provider.
              await this.stop(row.tenantId, row.agentId);
            } else {
              await this.options.store.update(row.id, { lastStateSyncAt: this.now() }, this.now());
            }
          }
        });
      } catch (err) { this.warn(`machine heartbeat failed for ${candidate.id}`, err); }
    }
    await this.options.store.deleteStaleAttachments(this.now(), DEFAULT_ATTACHMENT_STALE_MS);
  }

  /** Host shutdown releases bookkeeping only. The cloud computer and its
   * Linux processes continue running after this Node process exits. */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.ticking;
    for (const provider of [...this.providers]) await provider.release();
  }

  private async hasRunningProcesses(sb: DaytonaSandboxInstance): Promise<boolean> {
    const sessions = await sb.process.listSessions();
    return sessions.some((s) => s.sessionId.startsWith("oma-proc-") && s.commands?.some((c) => c.exitCode === undefined || c.exitCode === null));
  }

  private async pollAttachedProcesses(row: AgentMachineRow): Promise<void> {
    for (const provider of this.providers) {
      if (provider.attached && provider.input.tenantId === row.tenantId && provider.input.agentId === row.agentId) {
        await provider.pollProcesses();
        await this.heartbeat(provider);
      }
    }
  }

  private async getProviderBox(id: string, generation: number): Promise<AcquiredBox | null> {
    try {
      return { sb: await (await this.client()).get(id), generation, freshlyCreated: false };
    } catch (err) {
      if (isDaytonaNotFound(err, this.options.daytonaModule)) return null;
      throw err;
    }
  }

  private async bootstrap(sb: DaytonaSandboxInstance, spec: AgentMachineSpec): Promise<void> {
    if (this.options.bootstrap) return this.options.bootstrap(sb, spec);
    const script = buildDaytonaBootstrapScript({ workdir: spec.workdir, bootstrapTools: spec.bootstrapTools, aptPackages: spec.aptPackages, markerPath: "/var/lib/oma/tools-ready" });
    const r = await sb.process.executeCommand(script, undefined, undefined, 180);
    if (r.exitCode !== 0) throw new Error(`agent machine bootstrap failed: ${r.result}`);
    if (spec.browser) throw new Error("agent machine browser bootstrap is not configured");
  }

  private client(): Promise<DaytonaClient> {
    if (!this.clientPromise) this.clientPromise = (async () => {
      const apiKey = this.options.apiKey ?? process.env.DAYTONA_API_KEY;
      if (!apiKey) throw new Error("DAYTONA_API_KEY is required for agent machines");
      const mod = this.options.daytonaModule ?? await loadDaytonaModule();
      this.loadedModule = mod;
      return new mod.Daytona({ apiKey, apiUrl: this.options.apiUrl ?? process.env.DAYTONA_API_URL });
    })().catch((err) => { this.clientPromise = null; throw err; });
    return this.clientPromise;
  }

  private event(row: AgentMachineRow, kind: string, detail?: unknown): Promise<void> {
    return this.options.store.addEvent({ machineId: row.id, tenantId: row.tenantId, kind, detail, now: this.now() });
  }

  private warn(message: string, detail?: unknown): void { (this.options.logger ?? console).warn(message, detail); }
}

function ownsBox(sb: DaytonaSandboxInstance, row: AgentMachineRow): boolean {
  return sb.labels?.[OMA_BOX_LABELS.machine] === row.id && sb.labels?.[OMA_BOX_LABELS.tenant] === row.tenantId;
}

/** The frozen-config comparison `acquire()` uses. Exported so hosts can pin
 *  their default spec: any drift fails every existing computer. */
export function canonicalSpec(spec: AgentMachineSpec): string {
  return JSON.stringify({
    image: spec.snapshot ? null : spec.image,
    snapshot: spec.snapshot || null,
    workdir: spec.workdir.replace(/\/+$/, "") || "/",
    aptPackages: spec.bootstrapTools ? [...new Set(spec.aptPackages)].sort() : [],
    bootstrapTools: spec.bootstrapTools,
    browser: spec.browser,
    desktop: spec.desktop === true,
    idleStopMinutes: spec.idleStopMinutes,
    maxFileBytes: spec.maxFileBytes ?? 512 * 1024 * 1024,
    sdkMode: spec.sdkMode,
  });
}

export class AgentBoxProvider implements SandboxBoxProvider {
  readonly scope = "agent" as const;
  attached = false;
  private readonly activity = new Set<string>();
  private pendingActivity: Promise<void> = Promise.resolve();
  private readonly processPollers = new Map<string, () => Promise<string>>();

  constructor(readonly manager: AgentMachineManager, readonly input: AgentMachineProviderInput) {}

  get browserEnabled(): boolean { return this.input.spec.browser; }

  async acquire(): Promise<AcquiredBox> {
    const box = await this.manager.acquire(this.input);
    this.attached = true;
    await this.manager.heartbeat(this);
    return box;
  }

  async release(): Promise<void> {
    this.attached = false;
    this.activity.clear();
    this.processPollers.clear();
    await this.pendingActivity;
    await this.manager.detach(this);
  }

  sessionDir(): string { return `/mnt/sessions/${this.input.sessionId}`; }
  procDir(): string { return `/var/lib/oma/procs/${this.input.sessionId}`; }

  async lockShared<T>(fn: () => Promise<T>): Promise<T> {
    let row = await this.manager.get(this.input.tenantId, this.input.agentId);
    if (!row) { await this.acquire(); row = await this.manager.get(this.input.tenantId, this.input.agentId); }
    return this.manager.withLock(row!.id, fn);
  }

  setActivityKey(key: string, active: boolean): void {
    if (active) this.activity.add(key); else this.activity.delete(key);
    this.pendingActivity = this.pendingActivity.then(async () => {
      if (!this.attached) return;
      await this.manager.heartbeat(this);
    }).catch((err) => { (this.manager.options.logger ?? console).warn("machine activity update failed", err); });
  }

  async setTurnActive(active: boolean): Promise<void> {
    const update = async () => {
      this.setActivityKey(`turn:${this.input.sessionId}`, active);
      await this.pendingActivity;
    };
    if (active) {
      // A turn may begin before any file/output/tool access attached this
      // executor. Acquire and publish its activity under the same lease
      // that stop uses, before allowing the model to run.
      await this.lockShared(async () => {
        await this.acquire();
        await update();
      });
    } else {
      const row = await this.manager.get(this.input.tenantId, this.input.agentId);
      if (row) await this.manager.withLock(row.id, update);
      else await update();
    }
  }

  watchProcess(id: string, poll: () => Promise<string>): void { this.processPollers.set(id, poll); }
  unwatchProcess(id: string): void { this.processPollers.delete(id); }

  async pollProcesses(): Promise<void> {
    for (const [id, poll] of this.processPollers) {
      try {
        if ((await poll()) !== "running") {
          this.processPollers.delete(id);
          this.activity.delete(`proc:${id}`);
        }
      } catch (err) { (this.manager.options.logger ?? console).warn(`machine process ${id} polling failed`, err); }
    }
    await this.pendingActivity;
  }

  flags(): { turnActive: boolean; bgProcesses: number; viewers: number } {
    return {
      turnActive: [...this.activity].some((key) => key.startsWith("turn:")),
      bgProcesses: [...this.activity].filter((key) => key.startsWith("proc:")).length,
      viewers: [...this.activity].filter((key) => key.startsWith("viewer:")).length,
    };
  }

  async getBrowserEndpoint(): Promise<SandboxBrowserEndpoint | null> {
    if (!this.input.spec.browser) return null;
    if (!this.manager.options.browserEndpoint) throw new Error("agent machine browser endpoint resolver is not configured");
    return this.lockShared(async () => {
      const box = await this.acquire();
      return this.manager.options.browserEndpoint!(box.sb, box.generation);
    });
  }
}
