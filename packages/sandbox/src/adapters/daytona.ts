// Daytona SaaS implementation of SandboxExecutor.
//
// One DaytonaSandbox per session. Where its Daytona Sandbox (a managed Linux
// VM with FileSystem + Process APIs) comes from is decided by a
// `SandboxBoxProvider` (daytona-box-provider.ts): the default
// `SessionBoxProvider` creates a box per session on first use and deletes it
// on destroy; the agent-machine provider hands out a persistent per-agent
// box instead. Lazy-created on first use because sandbox boot is ~5–10s and
// the harness's first call is usually a real exec — we don't want to pay the
// latency before we know we need it.
//
// Background processes (`startProcess`) are Daytona process sessions, see
// daytona-process.ts.
//
// Driver dep is a peer with peerDependenciesMeta.optional so this package
// compiles + runs without `@daytonaio/sdk` installed. self-host deploys that
// want this adapter install it: `pnpm add @daytonaio/sdk`.
//
// Auth: pass apiKey in opts OR set DAYTONA_API_KEY in process.env.
//
// Outbound credential injection (oma-vault): on first sandbox creation we
// upload OMA_VAULT_CA_CERT into the box at /etc/ssl/oma-vault-ca.crt, then
// every exec gets HTTP(S)_PROXY / NODE_EXTRA_CA_CERTS / SSL_CERT_FILE /
// CURL_CA_BUNDLE pointing at the proxy + uploaded cert. The proxy URL must
// be reachable from inside the Daytona sandbox network — set OMA_VAULT_
// PROXY_URL to a public host (or a tunneled URL like ngrok) when running
// remote.
//
// Memory/output resources: Daytona containers do not reliably support FUSE
// installs, so this adapter avoids s3fs. It syncs the configured S3/R2 prefix
// through Daytona's file API into normal sandbox paths:
//   /mnt/memory/<storeName>
//   /mnt/session/outputs
// Writes are synced back to S3/R2 after each exec.
//
// SECURITY: Daytona runs each sandbox in an isolated VM so this is the
// safer choice for production / untrusted agents vs LocalSubprocessSandbox.

import type { ProcessHandle, SandboxExecResult, SandboxExecutor, SandboxFactory, SandboxProcessInfo } from "../ports";
import type { AgentMachineManager } from "../machines/manager";
import { readS3MemoryBucket } from "../ports";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { nanoid } from "nanoid";
import { getLogger } from "@open-managed-agents/observability";
import { withSessionProxyContext } from "./outbound-proxy";
import { secretsForCommand } from "./command-secrets";
import type {
  DaytonaExecuteResponse,
  DaytonaModule,
  DaytonaSandboxInstance,
} from "./daytona-types";
import { isDaytonaNotFound } from "./daytona-types";
import type { SandboxBoxProvider } from "./daytona-box-provider";
import { SessionBoxProvider } from "./daytona-box-provider";
import {
  DaytonaProcessHandle,
  buildEnvFileContents,
  buildProcessWrapperCommand,
} from "./daytona-process";

// Box creation params live next to the SessionBoxProvider; re-exported here
// so existing importers (test/unit/sandbox-storage-policy) keep working.
export { buildDaytonaCreateParams } from "./daytona-box-provider";

const moduleLogger = getLogger("daytona-sandbox");
const DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024;
const DEFAULT_WORKDIR = "/workspace";
const DEFAULT_TOOLS_READY_MARKER = "/tmp/.oma-daytona-tools-ready";
const DEFAULT_BOOTSTRAP_APT_PACKAGES = [
  "build-essential",
  "ca-certificates",
  "coreutils",
  "curl",
  "file",
  "findutils",
  "gawk",
  "git",
  "grep",
  "jq",
  "less",
  "procps",
  "python3",
  "python3-pip",
  "python3-venv",
  "ripgrep",
  "sed",
  "unzip",
  "zip",
];
// Bare `python` (agents reach for it first; Debian's python3 has none).
// A symlink rather than `python-is-python3` in the list above: that package
// does not exist before bullseye/focal, and one unknown package fails the
// whole all-or-nothing install. Never replaces an existing `python` (e.g.
// python-is-python2) and never fails the bootstrap.
export const DAYTONA_PYTHON_LINK_LINE =
  'if ! command -v python >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then ln -sf "$(command -v python3)" /usr/local/bin/python || true; fi';

export interface DaytonaSandboxOptions {
  /** Per-session identifier — used as the Sandbox label so existing
   *  sandboxes can be looked up after a process restart. */
  sessionId: string;
  /** Daytona API key. Falls back to DAYTONA_API_KEY env var. */
  apiKey?: string;
  /** Daytona API URL (when self-hosting). Falls back to DAYTONA_API_URL. */
  apiUrl?: string;
  /** Container image to run. Default: `node:22-bookworm`. The adapter
   *  bootstraps a coding-tool baseline on first use, so Debian/Ubuntu images
   *  with apt are strongly preferred. */
  image?: string;
  /** Directory used as cwd for agent commands. Defaults to /workspace. */
  workdir?: string;
  /** Install the default coding-tool baseline on sandbox creation. Defaults
   *  to true; set DAYTONA_BOOTSTRAP_TOOLS=false to skip. */
  bootstrapTools?: boolean;
  /** Apt package list for Daytona bootstrap. Defaults to Python, Git, curl,
   *  jq, ripgrep, build-essential, and common shell utilities. */
  bootstrapAptPackages?: string[];
  /** Default per-call timeout (ms). Per-call timeout overrides this. */
  defaultTimeoutMs?: number;
  /** Logger for debug/warn output. */
  logger?: { warn: (msg: string, ctx?: unknown) => void; log: (msg: string) => void };
  /** Optional S3/R2 bucket config for memory/output sync. When set,
   *  Daytona memory stores and session outputs are copied through the
   *  Daytona file API instead of FUSE-mounted. */
  memoryBucket?: {
    endpoint: string;       // e.g. https://s3.amazonaws.com or your minio
    accessKey: string;
    secretKey: string;
    bucketName: string;
    region?: string;
  };
  /** Per-file write ceiling inside the Daytona sandbox. This is a guardrail
   *  against accidentally filling the provider quota with generated blobs or
   *  workspace backup temp files. Defaults to 512 MiB. */
  maxFileBytes?: number;
  /** Delete the Daytona sandbox as soon as Daytona stops it. Defaults to true
   *  because durable state lives in the session log, R2 outputs, and memory
   *  stores, not in the sandbox's scratch filesystem. */
  ephemeral?: boolean;
  /** Owning tenant / OMA deployment id, stamped as labels on a per-session
   *  box (see `OMA_BOX_LABELS`). Ignored when `box` is supplied. */
  tenantId?: string;
  deploymentId?: string;
  /** Where the box comes from. Default: a `SessionBoxProvider` (create on
   *  first use, delete on destroy — today's per-session behaviour). Agent
   *  scope passes the per-agent machine provider instead. */
  box?: SandboxBoxProvider;
  /** Pre-loaded `@daytonaio/sdk` module (tests pass the in-memory fake).
   *  Default: dynamic import on first use. */
  daytonaModule?: DaytonaModule;
}

interface S3Runtime {
  client: { send(command: unknown): Promise<unknown> };
  ListObjectsV2Command: new (input: unknown) => unknown;
  GetObjectCommand: new (input: unknown) => unknown;
  PutObjectCommand: new (input: unknown) => unknown;
}

interface MountedMemoryStore {
  storeName: string;
  storeId: string;
  readOnly: boolean;
  mountPoint: string;
}

/** The stored version a box holds a copy of. */
interface MemoryFileVersion {
  etag?: string;
  hash: string;
}

/** Path in the memory store -> version last pulled or written by the box. */
type MemoryManifest = Map<string, MemoryFileVersion>;

interface MountedOutputs {
  tenantId: string;
  sessionId: string;
  mountPoint: string;
}

const OUTCOME_UNKNOWN =
  "The sandbox did not confirm this command, so it is unknown whether it ran. " +
  "It may have run partly or completely, or still be running. " +
  "Check for its effects before running it again.";

class CommandOutcomeUnknownError extends Error {
  constructor(reason: string) {
    super(`${reason}. ${OUTCOME_UNKNOWN}`);
    this.name = "CommandOutcomeUnknownError";
  }
}

export class DaytonaSandbox implements SandboxExecutor {
  private envVars: Record<string, string> = {};
  private commandSecrets: Array<{ prefix: string; secrets: Record<string, string> }> = [];
  private sandboxPromise: Promise<DaytonaSandboxInstance> | null = null;
  private readonly box: SandboxBoxProvider;
  private readonly daytonaModule: DaytonaModule | null;
  private logger: NonNullable<DaytonaSandboxOptions["logger"]>;
  private maxFileBytes: number;
  private s3RuntimePromise: Promise<S3Runtime> | null = null;
  private mountedMemoryStores = new Map<string, MountedMemoryStore>();
  /** Session scope only, see loadManifest. */
  private memoryManifests = new Map<string, MemoryManifest>();
  private memorySyncTail: Promise<unknown> = Promise.resolve();
  private mountedOutputs: MountedOutputs | null = null;
  /** Generation of the box `sandboxPromise` currently resolves to. */
  private currentGeneration: number | null = null;
  /** Generation the vault CA cert was last uploaded into. */
  private caGeneration: number | null = null;
  /** Generation the memory/outputs mounts were last materialised on; null
   *  while nothing is mounted. */
  private mountedGeneration: number | null = null;
  /** True while ensureSandbox() runs on behalf of withSandboxRecovery. */
  private recovering = false;
  private recoverFromSandboxId: string | null = null;
  /** In-flight replacement of a vanished box, shared by concurrent callers. */
  private recovery: { failedSandboxId: string; promise: Promise<DaytonaSandboxInstance> } | null = null;
  private processes = new Map<string, DaytonaProcessHandle>();
  /** `<box id>\0<dir>` for directories ensureParentDir created. */
  private createdDirs = new Set<string>();
  private processStartedAt = new Map<string, number>();

  constructor(private opts: DaytonaSandboxOptions) {
    this.maxFileBytes = normalizeMaxFileBytes(opts.maxFileBytes);
    this.logger = opts.logger ?? {
      warn: (msg, ctx) => console.warn(`[daytona-sandbox] ${msg}`, ctx ?? ""),
      log: (msg) => console.log(`[daytona-sandbox] ${msg}`),
    };
    this.daytonaModule = opts.daytonaModule ?? null;
    this.box = opts.box ?? new SessionBoxProvider({
      sessionId: opts.sessionId,
      tenantId: opts.tenantId,
      deploymentId: opts.deploymentId,
      apiKey: opts.apiKey,
      apiUrl: opts.apiUrl,
      image: opts.image,
      ephemeral: opts.ephemeral,
      daytonaModule: opts.daytonaModule,
      bootstrap: (sb) => this.bootstrapSandbox(sb),
      logger: this.logger,
    });
  }

  async exec(command: string, timeout?: number): Promise<string> {
    // Match @cloudflare/sandbox + LocalSubprocess: combined output, exit
    // suffix on non-zero. The harness's bash tool parser keys off this.
    const r = await this.run(command, timeout);
    return r.failed || r.exitCode === 0 ? r.output : `${r.output}\n[exit ${r.exitCode}]`;
  }

  async execWithStatus(command: string, timeout?: number): Promise<SandboxExecResult> {
    const { exitCode, output } = await this.run(command, timeout);
    return { exitCode, output };
  }

  private async run(command: string, timeout?: number): Promise<SandboxExecResult & { failed?: boolean }> {
    const failed = (reason: string) => ({ exitCode: 1, output: `[error: ${reason}]`, failed: true });
    const storagePolicyError = this.validateCommandStoragePolicy(command);
    if (storagePolicyError) return failed(storagePolicyError);
    let dispatched = false;
    let result: SandboxExecResult | null = null;
    try {
      return await this.withSandboxRecovery("exec", async (sb) => {
        dispatched = false;
        await this.syncMountedResourcesFromS3(sb);
        const env = this.buildEnv(command);
        const timeoutMs = timeout ?? this.opts.defaultTimeoutMs ?? 120_000;
        const guardedCommand = this.withFileSizeLimit(command);
        try {
          // Daytona's executeCommand timeout is in seconds; round up to the
          // nearest second so a 100ms timeout doesn't degenerate to 0.
          dispatched = true;
          const r = await sb.process.executeCommand(
            guardedCommand,
            this.workdir(),
            env,
            Math.max(1, Math.ceil(timeoutMs / 1000)),
          );
          const stdout = r.artifacts?.stdout ?? r.result ?? "";
          const stderr = r.artifacts?.stderr ?? "";
          result = {
            exitCode: r.exitCode,
            output: (stdout + (stderr ? `\n${stderr}` : "")).replace(/\s+$/, ""),
          };
          return result;
        } finally {
          await this.syncMountedResourcesToS3(sb).catch((err) => {
            this.logger.warn(`resource sync after exec failed: ${(err as Error).message}`);
          });
        }
      });
    } catch (err) {
      // The command is done and only the bookkeeping after it failed (e.g.
      // the machine lease): reporting an error would invite a second run.
      if (result) {
        this.logger.warn(`exec finished, but: ${(err as Error).message}`);
        return result;
      }
      const message = (err as Error).message;
      return failed(dispatched && !this.wasRefused(err) ? `${message}. ${OUTCOME_UNKNOWN}` : message);
    }
  }

  /** The provider answered that it did not take the request, so nothing ran.
   *  Any other failure after dispatch leaves the outcome open. 408 is a
   *  timeout of something that may have started. */
  private wasRefused(err: unknown): boolean {
    if (this.isSandboxGone(err)) return true;
    const status = (err as { statusCode?: unknown } | null)?.statusCode;
    return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
  }

  /** Id of the command in a process session made for exactly one command,
   *  or null when the provider does not show it (yet). */
  private async launchedCommandId(sb: DaytonaSandboxInstance, sessionName: string): Promise<string | null> {
    try {
      const session = (await sb.process.listSessions()).find((s) => s.sessionId === sessionName);
      return session?.commands?.[0]?.id ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Background process = one Daytona process session per command (see
   * daytona-process.ts). Returns null — so the bash tool falls back to
   * exec() — when the command violates the storage policy (exec() then
   * surfaces the same error text) or when it is certain that it was not
   * started. Throws when the command may have run: a fallback would run it
   * a second time.
   */
  async startProcess(command: string): Promise<ProcessHandle | null> {
    const storagePolicyError = this.validateCommandStoragePolicy(command);
    if (storagePolicyError) {
      this.logger.warn(`startProcess refused by storage policy: ${storagePolicyError}`);
      return null;
    }
    let started: DaytonaProcessHandle | null = null;
    try {
      return await this.withSandboxRecovery("startProcess", async (sb) => {
        await this.syncMountedResourcesFromS3(sb);
        const procId = `p${nanoid(10)}`;
        const procDir = this.box.procDir();
        const envFile = `${procDir}/${procId}.env`;
        const pidFile = `${procDir}/${procId}.pid`;
        const sessionName = `oma-proc-${procId}`;
        await this.runSetup(
          sb,
          `mkdir -p ${shellEscape(procDir)} && chmod 700 ${shellEscape(procDir)}`,
          "create process dir",
        );
        await sb.fs.uploadFile(
          Buffer.from(buildEnvFileContents(this.buildEnv(command)), "utf8"),
          envFile,
        );
        await this.runSetup(sb, `chmod 600 ${shellEscape(envFile)}`, "protect process env file");
        const wrapper = buildProcessWrapperCommand({
          procId,
          cwd: this.workdir(),
          envFile,
          pidFile,
          fileSizeBlocks: this.fileSizeBlocks(),
          command,
        });
        await sb.process.createSession(sessionName);
        let cmdId: string;
        try {
          cmdId = (await sb.process.executeSessionCommand(
            sessionName,
            { command: wrapper, runAsync: true },
          )).cmdId;
        } catch (err) {
          // Only the answer may have been lost, with the command running.
          const refused = this.wasRefused(err);
          const launched = refused ? null : await this.launchedCommandId(sb, sessionName);
          if (!launched) {
            await sb.process.deleteSession(sessionName).catch(() => { /* best effort */ });
            throw refused ? err : new CommandOutcomeUnknownError((err as Error).message);
          }
          cmdId = launched;
        }
        const handle = new DaytonaProcessHandle({
          sb,
          sessionName,
          cmdId,
          procId,
          pidFile,
          logger: this.logger,
          onTerminal: async () => {
            this.processes.delete(procId);
            this.processStartedAt.delete(procId);
            this.box.unwatchProcess?.(procId);
            this.box.setActivityKey?.(`proc:${procId}`, false);
            if (this.mountedMemoryStores.size > 0 || this.mountedOutputs) {
              await this.syncMountedResourcesToS3(sb).catch((err) => {
                this.logger.warn(
                  `resource sync after process ${procId} exit failed: ${(err as Error).message}`,
                );
              });
            }
          },
        });
        started = handle;
        await handle.resolvePid();
        this.processes.set(procId, handle);
        this.processStartedAt.set(procId, Date.now());
        this.box.watchProcess?.(procId, () => handle.getStatus());
        this.box.setActivityKey?.(`proc:${procId}`, true);
        this.logger.log(`started process ${procId} (pid ${handle.pid}) in session ${sessionName}`);
        return handle;
      });
    } catch (err) {
      if (err instanceof CommandOutcomeUnknownError) throw err;
      if (started) {
        // It runs; only bookkeeping after the launch failed.
        this.logger.warn(`process started, but: ${(err as Error).message}`);
        return started;
      }
      this.logger.warn(
        `startProcess failed: ${(err as Error).message} — falling back to exec()`,
      );
      return null;
    }
  }

  /** Keep the box alive while a long turn / background task is running. A
   *  no-op until the box exists — a keep-alive ping must never create one. */
  async renewActivityTimeout(): Promise<void> {
    if (!this.sandboxPromise) return;
    const sb = await this.ensureSandbox();
    await sb.refreshActivity();
  }

  async setTurnActive(active: boolean): Promise<void> {
    await this.box.setTurnActive?.(active);
  }

  sessionOutputsPath(): string {
    return `${this.box.sessionDir() ?? "/mnt/session"}/outputs`;
  }

  async getBrowserEndpoint() {
    return this.box.getBrowserEndpoint?.() ?? null;
  }

  sandboxCapabilities() {
    return { scope: this.box.scope, browser: this.box.browserEnabled === true };
  }

  async listProcesses(): Promise<SandboxProcessInfo[]> {
    return Promise.all([...this.processes.values()].map(async (handle) => ({
      id: handle.id, pid: handle.pid, startedAt: this.processStartedAt.get(handle.id) ?? 0,
      status: await handle.getStatus(),
    })));
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    this.envVars = { ...this.envVars, ...envVars };
  }

  registerCommandSecrets(commandPrefix: string, secrets: Record<string, string>): void {
    this.commandSecrets.push({ prefix: commandPrefix, secrets });
  }

  async setOutboundContext(opts?: { tenantId: string; sessionId: string }): Promise<void> {
    const proxyUrl = process.env.OMA_VAULT_PROXY_URL;
    const caCertPath = process.env.OMA_VAULT_CA_CERT;
    if (!proxyUrl || !caCertPath) return;
    // Defer the actual cert upload until the sandbox is created — we need
    // the box to exist before we can fs.uploadFile into it. The proxy URL
    // must be reachable from inside the Daytona sandbox network; if it's
    // a localhost URL the operator probably wants ngrok / a public URL
    // for remote deploys.
    if (proxyUrl.startsWith("http://localhost") || proxyUrl.startsWith("http://127.")) {
      this.logger.warn(
        `[daytona] OMA_VAULT_PROXY_URL points at localhost (${proxyUrl}) — ` +
        `this is unreachable from inside Daytona's network. Set a public URL ` +
        `or tunnel the vault (e.g. ngrok http 14322).`,
      );
    }
    this.pendingCaUpload = { hostPath: caCertPath };
    const inBoxCaPath = "/etc/ssl/oma-vault-ca.crt";
    const scopedProxyUrl = withSessionProxyContext(proxyUrl, opts);
    await this.setEnvVars({
      HTTP_PROXY: scopedProxyUrl,
      HTTPS_PROXY: scopedProxyUrl,
      http_proxy: scopedProxyUrl,
      https_proxy: scopedProxyUrl,
      NODE_EXTRA_CA_CERTS: inBoxCaPath,
      SSL_CERT_FILE: inBoxCaPath,
      CURL_CA_BUNDLE: inBoxCaPath,
    });
  }

  async readFile(path: string): Promise<string> {
    return this.withSandboxRecovery("readFile", async (sb) => {
      const buf = await sb.fs.downloadFile(this.normalise(path));
      return buf.toString("utf8");
    });
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    return this.withSandboxRecovery("readFileBytes", async (sb) => {
      const buf = await sb.fs.downloadFile(this.normalise(path));
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    });
  }

  async writeFile(path: string, content: string): Promise<string> {
    const target = this.normalise(path);
    this.assertAllowedWrite(target, Buffer.byteLength(content, "utf8"));
    return this.withSandboxRecovery("writeFile", async (sb) => {
      await this.uploadAndSync(sb, target, Buffer.from(content, "utf8"));
      return target;
    });
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    const target = this.normalise(path);
    this.assertAllowedWrite(target, bytes.byteLength);
    return this.withSandboxRecovery("writeFileBytes", async (sb) => {
      await this.uploadAndSync(sb, target, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      return target;
    });
  }

  private async uploadAndSync(sb: DaytonaSandboxInstance, target: string, body: Buffer): Promise<void> {
    const resolved = resolveDotSegments(target);
    const mount = [...this.mountedMemoryStores.values()]
      .find((m) => !m.readOnly && resolved.startsWith(`${m.mountPoint}/`));
    const rel = mount ? safeRelativePath(resolved.slice(mount.mountPoint.length + 1)) : null;
    if (!mount || !rel || !this.opts.memoryBucket) {
      await this.upload(sb, body, target);
      await this.syncAfterMutation(sb, target, body);
      return;
    }
    const conflict = await this.memorySync(async () => {
      let manifest: MemoryManifest | null = null;
      try {
        manifest = await this.loadManifest(sb, mount) ?? await this.syncMemoryStoreFromS3(sb, mount);
      } catch (err) {
        if (this.isSandboxGone(err)) throw err;
        this.logger.warn(`memory sync before file write failed: ${(err as Error).message}`);
      }
      await this.upload(sb, body, target);
      if (!manifest) return null;
      let lost: "changed" | "deleted" | null = null;
      try {
        lost = await this.putMemoryFile(sb, mount, manifest, rel, body);
        await this.saveManifest(sb, mount, manifest);
      } catch (err) {
        // The next exec or destroy resync still carries the file.
        this.logger.warn(`resource sync after file write failed: ${(err as Error).message}`);
      }
      return lost;
    });
    if (conflict) {
      throw new Error(
        `${target} was ${conflict} elsewhere since this sandbox last saw it, so this write was not saved. ` +
        (conflict === "changed" ? "Read it again and reapply your change." : "Write it again only if it should exist."),
      );
    }
  }

  /**
   * Write-back after a FILE-TOOL mutation. exec() already syncs mounted
   * resources in its finally (bash edits), but the write/edit tools go
   * through fs.uploadFile — without this, a file written into
   * /mnt/memory/<store>/ via the write tool never reached S3, so the
   * "durable" memory evaporated with the sandbox (verified live on prod
   * 2026-07-16: session 1 wrote codeword.md via the write tool, a fresh
   * session's mount came up empty). Scoped to mutations under a mounted
   * resource so plain workdir writes don't pay the sync round-trip.
   *
   * Only the written file is put, from the bytes already in hand. A full
   * resync listed the mount and downloaded every file in it again, so each
   * screenshot saved into outputs also paid for every earlier one.
   */
  private async syncAfterMutation(
    sb: DaytonaSandboxInstance,
    target: string,
    body: Buffer,
  ): Promise<void> {
    const where = this.mountedObjectKey(target);
    if (!where || !this.opts.memoryBucket) return;
    try {
      if (where === "resync") {
        // A path the key mapping cannot express: sync the mounts as before.
        await this.syncMountedResourcesToS3(sb);
        return;
      }
      if (body.byteLength > this.maxFileBytes) return;
      const s3 = await this.ensureS3Runtime();
      await s3.client.send(new s3.PutObjectCommand({
        Bucket: this.opts.memoryBucket.bucketName,
        Key: where.key,
        Body: body,
      }));
    } catch (err) {
      // The next exec or destroy resync still carries the file.
      this.logger.warn(`resource sync after file write failed: ${(err as Error).message}`);
    }
  }

  /** Where a write to `target` is written back: null outside every
   *  writable mount (read-only memory stores are never written back). */
  private mountedObjectKey(target: string): { key: string } | "resync" | null {
    // `..` / `.` segments may resolve into another mount than the prefix
    // names (or out of one): resolve them, and let the full resync write
    // back whatever lands under a mount.
    if (target.split("/").some((part) => part === "." || part === "..")) {
      const resolved = resolveDotSegments(target);
      return this.mountedObjectKey(resolved) ? "resync" : null;
    }
    const under = (mountPoint: string, prefix: string): { key: string } | "resync" | null => {
      if (!target.startsWith(`${mountPoint}/`)) return null;
      const rel = safeRelativePath(target.slice(mountPoint.length + 1));
      return rel ? { key: `${prefix}${rel}` } : "resync";
    };
    for (const mount of this.mountedMemoryStores.values()) {
      const hit = under(mount.mountPoint, `${mount.storeId}/`);
      if (hit) return mount.readOnly ? null : hit;
    }
    const outputs = this.mountedOutputs;
    return outputs
      ? under(outputs.mountPoint, `session-outputs/${outputs.tenantId}/${outputs.sessionId}/`)
      : null;
  }

  async destroy(): Promise<void> {
    if (this.box.scope === "session") await this.killTrackedProcesses();
    if (this.sandboxPromise) {
      try {
        const sb = await this.sandboxPromise;
        if (this.mountedMemoryStores.size > 0 || this.mountedOutputs) {
          await this.syncMountedResourcesToS3(sb).catch((err) => {
            this.logger.warn(`resource sync before destroy failed: ${(err as Error).message}`);
          });
        }
      } catch {
        // The box never came up; nothing to flush.
      }
    }
    try {
      await this.box.release();
    } catch (err) {
      this.logger.warn(`destroy failed: ${(err as Error).message}`);
    } finally {
      this.sandboxPromise = null;
      this.currentGeneration = null;
    }
  }

  private async killTrackedProcesses(): Promise<void> {
    const handles = [...this.processes.values()];
    this.processes.clear();
    if (handles.length === 0) return;
    await Promise.all(
      handles.map((h) =>
        h.kill("SIGTERM").catch((err) => {
          this.logger.warn(`kill of process ${h.id} during destroy failed: ${(err as Error).message}`);
        }),
      ),
    );
  }

  async mountMemoryStore(opts: {
    storeName: string;
    storeId: string;
    readOnly: boolean;
  }): Promise<void> {
    this.memoryBucketConfig("mountMemoryStore");
    await this.withSandboxRecovery("mountMemoryStore", async (sb) => {
      const mountPoint = `/mnt/memory/${opts.storeName}`;
      await this.runSetup(
        sb,
        this.box.scope === "agent"
          ? `mkdir -p ${shellEscape(mountPoint)}`
          : `mkdir -p /mnt/memory && rm -rf ${shellEscape(mountPoint)} && mkdir -p ${shellEscape(mountPoint)}`,
        "create memory mount",
      );
      const mount = { ...opts, mountPoint };
      this.mountedMemoryStores.set(opts.storeId, mount);
      this.memoryManifests.delete(opts.storeId);
      this.mountedGeneration = this.currentGeneration;
      await this.memorySync(() => this.syncMemoryStoreFromS3(sb, mount));
      this.logger.log(`mounted memory store ${opts.storeName} at ${mountPoint} ${opts.readOnly ? "(ro)" : ""}`);
    });
  }

  async mountSessionOutputs(opts: {
    tenantId: string;
    sessionId: string;
  }): Promise<void> {
    if (opts.sessionId !== this.opts.sessionId) throw new Error("outputs mount belongs to another session");
    if (this.box.scope === "session") this.memoryBucketConfig("mountSessionOutputs");
    await this.withSandboxRecovery("mountSessionOutputs", async (sb) => {
      const mountPoint = this.sessionOutputsPath();
      await this.runSetup(
        sb,
        this.box.scope === "agent"
          ? `mkdir -p ${shellEscape(mountPoint)}`
          : `mkdir -p /mnt/session && rm -rf ${shellEscape(mountPoint)} && mkdir -p ${shellEscape(mountPoint)}`,
        "create outputs mount",
      );
      this.mountedOutputs = { ...opts, mountPoint };
      this.mountedGeneration = this.currentGeneration;
      this.logger.log(`mounted session outputs at ${mountPoint}`);
    });
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private pendingCaUpload: { hostPath: string } | null = null;

  /** Daytona 404s a deleted/archived box with messages like
   *  "not found: sandbox <uuid> not found (it has been deleted)". Keep the
   *  match narrow — a missing FILE error must not trigger re-provisioning
   *  (see isDaytonaNotFound for why `instanceof DaytonaNotFoundError` alone
   *  is not enough). */
  private isSandboxGone(err: unknown): boolean {
    return isDaytonaNotFound(err, this.daytonaModule);
  }

  /**
   * Daytona auto-stops idle sandboxes and eventually deletes them
   * server-side, while the Node registry can hold this adapter (and its
   * cached sandbox handle) in memory for hours. Without recovery, every
   * exec/file op on such a session fails "sandbox <id> not found (it has
   * been deleted)" forever — seen live on prod 2026-07-25 (docs-agent
   * session bricked after 7h idle). Recovery: drop the dead handle,
   * provision a fresh box (bootstrap + CA upload re-run inside
   * ensureSandbox), replay recorded memory/output mounts so durable state
   * re-syncs from S3, then retry the operation once. Non-mounted workspace
   * files are gone with the old box — callers see a fresh workdir instead
   * of a permanent error loop.
   */
  private async withSandboxRecovery<T>(
    op: string,
    fn: (sb: DaytonaSandboxInstance) => Promise<T>,
  ): Promise<T> {
    return this.box.lockShared(async () => {
    const sb = await this.ensureSandbox();
    const promiseAtStart = this.sandboxPromise;
    // Agent scope: the provider may have swapped the box underneath us
    // (another session triggered a recreate). Mounts recorded on an older
    // generation have to be materialised again before touching the box.
    if (this.mountedGeneration !== null && this.mountedGeneration !== this.currentGeneration) {
      await this.replayMounts(sb);
    }
    try {
      return await fn(sb);
    } catch (err) {
      if (!this.isSandboxGone(err)) throw err;
      const fresh = await this.recoverFrom(sb, promiseAtStart, op);
      return await fn(fresh);
    }
    });
  }

  /**
   * Provision the replacement for `dead` exactly once, even when several
   * concurrent operations (parallel tool calls) observe the same gone box:
   * the first caller starts the recovery, later callers for the same box
   * join it, and a caller that failed after the recovery already finished
   * reuses the replacement instead of creating a third box (which leaked
   * the second one and ran the retried op on an orphan).
   */
  private async recoverFrom(
    dead: DaytonaSandboxInstance,
    promiseAtStart: Promise<DaytonaSandboxInstance> | null,
    op: string,
  ): Promise<DaytonaSandboxInstance> {
    if (this.recovery && this.recovery.failedSandboxId === dead.id) {
      return this.recovery.promise;
    }
    if (this.sandboxPromise && this.sandboxPromise !== promiseAtStart) {
      // Someone already swapped the box (recovery finished); its mounts were
      // replayed by that recovery.
      return this.sandboxPromise;
    }
    this.logger.warn(
      `sandbox deleted upstream during ${op} — provisioning a replacement`,
    );
    const promise = (async () => {
      this.sandboxPromise = null;
      this.recovering = true;
      this.recoverFromSandboxId = dead.id;
      let fresh: DaytonaSandboxInstance;
      try {
        fresh = await this.ensureSandbox();
      } finally {
        this.recovering = false;
        this.recoverFromSandboxId = null;
      }
      await this.replayMounts(fresh);
      return fresh;
    })();
    const entry = { failedSandboxId: dead.id, promise };
    this.recovery = entry;
    try {
      return await promise;
    } finally {
      if (this.recovery === entry) this.recovery = null;
    }
  }

  private async replayMounts(sb: DaytonaSandboxInstance): Promise<void> {
    this.mountedGeneration = this.currentGeneration;
    this.memoryManifests.clear();
    for (const mount of this.mountedMemoryStores.values()) {
      await this.runSetup(
        sb,
        this.box.scope === "agent"
          ? `mkdir -p ${shellEscape(mount.mountPoint)}`
          : `mkdir -p /mnt/memory && rm -rf ${shellEscape(mount.mountPoint)} && mkdir -p ${shellEscape(mount.mountPoint)}`,
        "re-create memory mount",
      );
    }
    if (this.mountedOutputs) {
      await this.runSetup(
        sb,
        `mkdir -p ${shellEscape(this.mountedOutputs.mountPoint)}`,
        "re-create outputs mount",
      );
    }
    if (this.mountedMemoryStores.size > 0 || this.mountedOutputs) {
      await this.syncMountedResourcesFromS3(sb).catch((err) => {
        this.logger.warn(
          `mount re-sync after sandbox recovery failed: ${(err as Error).message}`,
        );
      });
    }
  }

  private async ensureSandbox(): Promise<DaytonaSandboxInstance> {
    // A different session or host can stop/recreate an agent machine.
    // Re-resolve the durable provider identity while holding the lease.
    if (this.sandboxPromise && this.box.scope === "session") return this.sandboxPromise;
    const promise = (async () => {
      const acquired = await this.box.acquire({
        reason: this.recovering ? "recover" : "use",
        ...(this.recoverFromSandboxId ? { failedSandboxId: this.recoverFromSandboxId } : {}),
      });
      const sb = acquired.sb;
      this.currentGeneration = acquired.generation;

      // Apply pending CA upload now that the box exists (once per box
      // generation). If upload fails the per-exec env vars still point at
      // the missing path and outbound TLS will fail with cert errors —
      // surfaced naturally.
      if (
        this.pendingCaUpload &&
        (acquired.freshlyCreated || acquired.generation !== this.caGeneration)
      ) {
        try {
          const buf = await fs.readFile(this.pendingCaUpload.hostPath);
          await sb.fs.createFolder("/etc/ssl", "0755").catch(() => { /* exists */ });
          await sb.fs.uploadFile(buf, "/etc/ssl/oma-vault-ca.crt");
          this.caGeneration = acquired.generation;
          this.logger.log(`uploaded vault CA cert (${buf.byteLength} bytes)`);
        } catch (err) {
          this.logger.warn(
            `vault CA upload failed: ${(err as Error).message} — outbound ` +
            `TLS through oma-vault will fail with cert errors`,
          );
        }
      }
      return sb;
    })();
    this.sandboxPromise = promise;
    // Don't cache a failed provisioning attempt forever — the next call
    // retries (today's behaviour bricked the session on a transient error).
    promise.catch(() => {
      if (this.sandboxPromise === promise) this.sandboxPromise = null;
    });
    return promise;
  }

  private memoryBucketConfig(
    op: string,
  ): NonNullable<DaytonaSandboxOptions["memoryBucket"]> {
    const cfg = this.opts.memoryBucket;
    if (!cfg) {
      throw new Error(
        `DaytonaSandbox.${op}: no S3/R2 bucket config — set MEMORY_S3_ENDPOINT, ` +
        "MEMORY_S3_BUCKET, MEMORY_S3_ACCESS_KEY, and MEMORY_S3_SECRET_KEY so " +
        "remote memory/output resources can be synced.",
      );
    }
    return cfg;
  }

  private async ensureS3Runtime(): Promise<S3Runtime> {
    const cfg = this.opts.memoryBucket;
    if (!cfg) throw new Error("DaytonaSandbox: memoryBucket config missing");
    if (!this.s3RuntimePromise) {
      this.s3RuntimePromise = (async () => {
        const sdk = (await import(
          /* @vite-ignore */ "@aws-sdk/client-s3" as string
        )) as {
          S3Client: new (config: unknown) => { send(command: unknown): Promise<unknown> };
          ListObjectsV2Command: new (input: unknown) => unknown;
          GetObjectCommand: new (input: unknown) => unknown;
          PutObjectCommand: new (input: unknown) => unknown;
        };
        const client = new sdk.S3Client({
          region: cfg.region ?? process.env.MEMORY_S3_REGION ?? "auto",
          endpoint: cfg.endpoint,
          forcePathStyle: true,
          credentials: {
            accessKeyId: cfg.accessKey,
            secretAccessKey: cfg.secretKey,
          },
        });
        return {
          client,
          ListObjectsV2Command: sdk.ListObjectsV2Command,
          GetObjectCommand: sdk.GetObjectCommand,
          PutObjectCommand: sdk.PutObjectCommand,
        };
      })();
    }
    return this.s3RuntimePromise;
  }

  private async syncMountedResourcesFromS3(sb: DaytonaSandboxInstance): Promise<void> {
    for (const mount of this.mountedMemoryStores.values()) {
      await this.memorySync(() => this.syncMemoryStoreFromS3(sb, mount));
    }
  }

  private async syncMountedResourcesToS3(sb: DaytonaSandboxInstance): Promise<void> {
    if (!this.opts.memoryBucket) return;
    for (const mount of this.mountedMemoryStores.values()) {
      if (!mount.readOnly) await this.memorySync(() => this.syncMemoryStoreToS3(sb, mount));
    }
    if (this.mountedOutputs) {
      await this.syncDirectoryToS3(
        sb,
        this.mountedOutputs.mountPoint,
        `session-outputs/${this.mountedOutputs.tenantId}/${this.mountedOutputs.sessionId}/`,
      );
    }
  }

  /** One sync of the memory mounts at a time: parallel tool calls would act
   *  on each other's half-updated manifest. */
  private memorySync<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.memorySyncTail.then(fn);
    this.memorySyncTail = run.catch(() => { /* reported to its caller */ });
    return run;
  }

  /**
   * What the box last saw of the store in `mount`, or null when nothing is
   * known (first use, another store was mounted there, or the files come from
   * a release that kept no record). Agent scope keeps it on the box, next to
   * the files it describes: both outlive this process and are shared by every
   * session on that computer.
   */
  private async loadManifest(sb: DaytonaSandboxInstance, mount: MountedMemoryStore): Promise<MemoryManifest | null> {
    if (this.box.scope === "session") return this.memoryManifests.get(mount.storeId) ?? null;
    let text: string;
    try {
      text = (await sb.fs.downloadFile(memoryManifestPath(mount), 60)).toString("utf8");
    } catch (err) {
      if (this.isSandboxGone(err) || !isMissingPathError(err)) throw err;
      return null;
    }
    try {
      const parsed = JSON.parse(text) as { storeId?: unknown; files?: Record<string, MemoryFileVersion> };
      if (parsed.storeId !== mount.storeId || !parsed.files) return null;
      // The agent can write this file; a path in it must stay in the mount.
      return new Map(Object.entries(parsed.files).filter(([path]) => safeRelativePath(path) === path));
    } catch {
      return null;
    }
  }

  private async saveManifest(sb: DaytonaSandboxInstance, mount: MountedMemoryStore, manifest: MemoryManifest): Promise<void> {
    if (this.box.scope === "session") {
      this.memoryManifests.set(mount.storeId, manifest);
      return;
    }
    const path = memoryManifestPath(mount);
    const tmp = `${path}.${nanoid(6)}`;
    await this.runSetup(sb, `mkdir -p ${shellEscape(remoteDirname(path))}`, "create memory record dir");
    await sb.fs.uploadFile(
      Buffer.from(JSON.stringify({ storeId: mount.storeId, files: Object.fromEntries(manifest) })),
      tmp,
    );
    await this.runSetup(sb, `mv -f ${shellEscape(tmp)} ${shellEscape(path)}`, "save memory record");
  }

  /** Bring the mount up to date with the store. Files whose stored version
   *  did not change are left alone, so an edit not written back yet stays. */
  private async syncMemoryStoreFromS3(
    sb: DaytonaSandboxInstance,
    mount: MountedMemoryStore,
  ): Promise<MemoryManifest> {
    const cfg = this.opts.memoryBucket;
    if (!cfg) throw new Error("DaytonaSandbox: memoryBucket config missing");
    await this.runSetup(
      sb,
      `mkdir -p ${shellEscape(mount.mountPoint)} && chmod -R u+w ${shellEscape(mount.mountPoint)} 2>/dev/null || true`,
      `prepare memory mount ${mount.storeName}`,
    );
    const known = await this.loadManifest(sb, mount);
    const manifest: MemoryManifest = known ?? new Map();
    const local = new Set((await this.listSandboxFiles(sb, mount.mountPoint)).map((file) => file.path));
    const stored = new Set<string>();
    const s3 = await this.ensureS3Runtime();
    const prefix = `${mount.storeId}/`;
    let changed = !known;
    let complete = false;
    try {
      let continuationToken: string | undefined;
      do {
        const page = await s3.client.send(new s3.ListObjectsV2Command({
          Bucket: cfg.bucketName,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })) as {
          Contents?: Array<{ Key?: string; Size?: number; ETag?: string }>;
          IsTruncated?: boolean;
          NextContinuationToken?: string;
        };
        for (const obj of page.Contents ?? []) {
          if (!obj.Key || obj.Key === prefix || obj.Key.endsWith("/")) continue;
          const rel = safeRelativePath(obj.Key.slice(prefix.length));
          if (!rel) continue;
          stored.add(rel);
          if (obj.Size !== undefined && obj.Size > this.maxFileBytes) {
            this.logger.warn(`skipping oversized S3 object ${obj.Key} (${obj.Size} bytes)`);
            continue;
          }
          const seen = manifest.get(rel);
          // Read-only mounts are always restored: nothing local may stay.
          if (!mount.readOnly && seen?.etag && seen.etag === obj.ETag && local.has(rel)) continue;
          const got = await this.getMemoryObject(obj.Key);
          if (!got) {
            stored.delete(rel); // deleted since the listing
            continue;
          }
          if (got.body.byteLength > this.maxFileBytes) {
            this.logger.warn(`skipping oversized S3 object ${obj.Key} (${got.body.byteLength} bytes)`);
            continue;
          }
          await this.placeMemoryFile(sb, mount, rel, got.body);
          if (seen?.etag !== got.etag || seen?.hash !== sha256(got.body)) {
            manifest.set(rel, { etag: got.etag, hash: sha256(got.body) });
            changed = true;
          }
        }
        continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (continuationToken);

      for (const rel of [...manifest.keys()]) {
        if (stored.has(rel)) continue;
        // Deleted elsewhere since this box saw it.
        if (local.has(rel)) await this.removeMemoryFile(sb, mount, rel);
        manifest.delete(rel);
        changed = true;
      }
      if (!known) {
        // Without a record these could be new or deleted elsewhere. Writing
        // them back could undo a delete, so they are kept outside the mount.
        for (const rel of local) {
          if (stored.has(rel)) continue;
          // Only agent computers prepare /var/lib/oma for the sandbox user.
          const base = this.box.scope === "session" ? "/tmp/oma" : "/var/lib/oma";
          const aside = remoteJoin(`${base}/memory-set-aside/${encodeURIComponent(mount.storeName)}`, rel);
          await this.runSetup(
            sb,
            `mkdir -p ${shellEscape(remoteDirname(aside))} && mv -f ${shellEscape(remoteJoin(mount.mountPoint, rel))} ${shellEscape(aside)}`,
            "set aside unknown memory file",
          );
          this.logger.warn(`memory file ${rel} of store ${mount.storeName} is not in the store; moved to ${aside}`);
        }
      }
      complete = true;
    } finally {
      // A first pull that stopped halfway must stay "unknown": the files it
      // did not get to would otherwise count as new.
      if (changed && (complete || known)) await this.saveManifest(sb, mount, manifest);
    }
    if (mount.readOnly) {
      await this.runSetup(
        sb,
        `chmod -R a-w ${shellEscape(mount.mountPoint)} 2>/dev/null || true`,
        `mark memory mount ${mount.storeName} read-only`,
      );
    }
    return manifest;
  }

  /** Write back the files of the mount that differ from what was pulled. */
  private async syncMemoryStoreToS3(sb: DaytonaSandboxInstance, mount: MountedMemoryStore): Promise<void> {
    const manifest = await this.loadManifest(sb, mount);
    // Never pulled completely: nothing here can be told from a stale copy.
    if (!manifest) return;
    let changed = false;
    try {
      for (const file of await this.listSandboxFiles(sb, mount.mountPoint)) {
        const path = remoteJoin(mount.mountPoint, file.path);
        if (file.size > this.maxFileBytes) {
          this.logger.warn(`skipping oversized sandbox file ${path} (${file.size} bytes)`);
          continue;
        }
        const body = await sb.fs.downloadFile(path, 60);
        if (body.byteLength > this.maxFileBytes) {
          this.logger.warn(`skipping oversized sandbox file ${path} (${body.byteLength} bytes)`);
          continue;
        }
        if (manifest.get(file.path)?.hash === sha256(body)) continue;
        changed = true;
        const conflict = await this.putMemoryFile(sb, mount, manifest, file.path, body);
        if (conflict) {
          this.logger.warn(`memory file ${file.path} of store ${mount.storeName} was ${conflict} elsewhere; the edit made in the sandbox was dropped`);
        }
      }
    } finally {
      if (changed) await this.saveManifest(sb, mount, manifest);
    }
  }

  /**
   * Write one file to the store, only if the store still holds the version
   * this box saw. Otherwise the other writer wins: the local copy is replaced
   * and the return value says what happened to the stored file.
   */
  private async putMemoryFile(
    sb: DaytonaSandboxInstance,
    mount: MountedMemoryStore,
    manifest: MemoryManifest,
    rel: string,
    body: Buffer,
  ): Promise<"changed" | "deleted" | null> {
    const s3 = await this.ensureS3Runtime();
    const key = `${mount.storeId}/${rel}`;
    const seen = manifest.get(rel);
    try {
      const put = await s3.client.send(new s3.PutObjectCommand({
        Bucket: this.opts.memoryBucket!.bucketName,
        Key: key,
        Body: body,
        ...(!seen ? { IfNoneMatch: "*" } : seen.etag ? { IfMatch: seen.etag } : {}),
      })) as { ETag?: string } | undefined;
      manifest.set(rel, { etag: put?.ETag, hash: sha256(body) });
      return null;
    } catch (err) {
      // If-Match on a deleted key answers 404 on S3 and 412 on R2.
      if (!isPreconditionFailed(err) && !(seen && isMissingObject(err))) throw err;
      const current = await this.getMemoryObject(key);
      if (!current) {
        if (!seen) throw err; // created and deleted meanwhile: the next sync retries
        await this.removeMemoryFile(sb, mount, rel);
        manifest.delete(rel);
        return "deleted";
      }
      const hash = sha256(current.body);
      manifest.set(rel, { etag: current.etag, hash });
      // Our own write, whose answer was lost and which the SDK sent again.
      if (hash === sha256(body)) return null;
      if (current.body.byteLength <= this.maxFileBytes) await this.placeMemoryFile(sb, mount, rel, current.body);
      return "changed";
    }
  }

  private async getMemoryObject(key: string): Promise<{ body: Buffer; etag?: string } | null> {
    const s3 = await this.ensureS3Runtime();
    try {
      const got = await s3.client.send(new s3.GetObjectCommand({
        Bucket: this.opts.memoryBucket!.bucketName,
        Key: key,
      })) as { Body?: unknown; ETag?: string };
      return { body: await bodyToBuffer(got.Body), etag: got.ETag };
    } catch (err) {
      if (isMissingObject(err)) return null;
      throw err;
    }
  }

  private async placeMemoryFile(sb: DaytonaSandboxInstance, mount: MountedMemoryStore, rel: string, body: Buffer): Promise<void> {
    const path = remoteJoin(mount.mountPoint, rel);
    await this.runSetup(sb, `mkdir -p ${shellEscape(remoteDirname(path))}`, "create synced file parent");
    await sb.fs.uploadFile(body, path);
  }

  private async removeMemoryFile(sb: DaytonaSandboxInstance, mount: MountedMemoryStore, rel: string): Promise<void> {
    await this.runSetup(sb, `rm -f ${shellEscape(remoteJoin(mount.mountPoint, rel))}`, "remove deleted memory file");
  }

  private async syncDirectoryToS3(
    sb: DaytonaSandboxInstance,
    mountPoint: string,
    prefix: string,
  ): Promise<void> {
    const cfg = this.opts.memoryBucket;
    if (!cfg) throw new Error("DaytonaSandbox: memoryBucket config missing");
    const s3 = await this.ensureS3Runtime();
    for (const file of await this.listSandboxFiles(sb, mountPoint)) {
      if (file.size > this.maxFileBytes) {
        this.logger.warn(`skipping oversized sandbox file ${remoteJoin(mountPoint, file.path)} (${file.size} bytes)`);
        continue;
      }
      const remotePath = remoteJoin(mountPoint, file.path);
      const body = await sb.fs.downloadFile(remotePath, 60);
      if (body.byteLength > this.maxFileBytes) {
        this.logger.warn(`skipping oversized sandbox file ${remotePath} (${body.byteLength} bytes)`);
        continue;
      }
      await s3.client.send(new s3.PutObjectCommand({
        Bucket: cfg.bucketName,
        Key: `${prefix}${file.path}`,
        Body: body,
      }));
    }
  }

  private async listSandboxFiles(
    sb: DaytonaSandboxInstance,
    mountPoint: string,
  ): Promise<Array<{ path: string; size: number }>> {
    const r = await sb.process.executeCommand(
      `if [ -d ${shellEscape(mountPoint)} ]; then find ${shellEscape(mountPoint)} -type f -printf '%P\\t%s\\n'; fi`,
      undefined,
      undefined,
      60,
    );
    if (r.exitCode !== 0) {
      throw new Error(`list sandbox files failed: ${commandOutput(r)}`);
    }
    return responseStdout(r)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const tab = line.lastIndexOf("\t");
        if (tab <= 0) return null;
        const path = safeRelativePath(line.slice(0, tab));
        if (!path) return null;
        const size = Number(line.slice(tab + 1));
        return { path, size: Number.isFinite(size) ? size : 0 };
      })
      .filter((file): file is { path: string; size: number } => !!file);
  }

  private async runSetup(
    sb: DaytonaSandboxInstance,
    command: string,
    label: string,
  ): Promise<void> {
    const r = await sb.process.executeCommand(command, undefined, undefined, 60);
    if (r.exitCode !== 0) {
      throw new Error(`Daytona ${label} failed (exit=${r.exitCode}): ${commandOutput(r)}`);
    }
  }

  /**
   * Map sandbox-relative paths to absolute container paths. Mirror
   * LocalSubprocessSandbox: /workspace/foo → /workspace/foo (Daytona's
   * default workdir is /workspace anyway), absolute paths pass through.
   */
  private normalise(p: string): string {
    if (p.startsWith("/")) return p;
    return `${this.workdir()}/${p}`;
  }

  /**
   * Upload into a parent directory that exists. A directory this adapter
   * already created on this box skips the createFolder round trip; when
   * the upload then fails because the directory is gone (the agent may
   * have removed it), it is created and the upload retried once. Any other
   * failure surfaces as is (and the next write re-checks the directory).
   */
  private async upload(sb: DaytonaSandboxInstance, body: Buffer, target: string): Promise<void> {
    const dir = parentDir(target);
    const known = dir !== null && this.createdDirs.has(`${sb.id}\0${dir}`);
    if (!known) await this.ensureParentDir(sb, target);
    try {
      await sb.fs.uploadFile(body, target);
    } catch (err) {
      if (!known || this.isSandboxGone(err)) throw err;
      this.createdDirs.delete(`${sb.id}\0${dir}`);
      if (!isMissingPathError(err)) throw err;
      await this.ensureParentDir(sb, target);
      await sb.fs.uploadFile(body, target);
    }
  }

  private async ensureParentDir(sb: DaytonaSandboxInstance, filePath: string): Promise<void> {
    const dir = parentDir(filePath);
    if (dir === null) return;
    try {
      await sb.fs.createFolder(dir, "0755");
      if (this.createdDirs.size >= 256) this.createdDirs.clear();
      this.createdDirs.add(`${sb.id}\0${dir}`);
    } catch {
      // Already exists or permission denied; let the upload's own error
      // surface if the dir really isn't writable.
    }
  }

  private buildEnv(command: string): Record<string, string> {
    const out: Record<string, string> = {
      // Debian 12 marks the system Python externally managed (PEP 668), so
      // a bare `pip install pandas` refuses. Agent sandboxes are disposable;
      // let on-demand installs through. Environment env vars still win.
      PIP_BREAK_SYSTEM_PACKAGES: "1",
      ...this.envVars,
      OMA_SANDBOX_MAX_FILE_BYTES: String(this.maxFileBytes),
    };
    // Exact simple-command match only — see ./command-secrets.ts.
    Object.assign(out, secretsForCommand(command, this.commandSecrets));
    return out;
  }

  private fileSizeBlocks(): number {
    return Math.max(1, Math.floor(this.maxFileBytes / 512));
  }

  private withFileSizeLimit(command: string): string {
    return `ulimit -f ${this.fileSizeBlocks()}; ${command}`;
  }

  private async bootstrapSandbox(sb: DaytonaSandboxInstance): Promise<void> {
    const bootstrapTools = this.opts.bootstrapTools ?? true;
    const script = buildDaytonaBootstrapScript({
      workdir: this.workdir(),
      bootstrapTools,
      aptPackages: this.opts.bootstrapAptPackages ?? DEFAULT_BOOTSTRAP_APT_PACKAGES,
      extraLines: bootstrapTools ? [DAYTONA_PYTHON_LINK_LINE] : [],
    });
    const result = await sb.process.executeCommand(script, undefined, undefined, 300);
    if (result.exitCode !== 0) {
      throw new Error(
        `Daytona sandbox bootstrap failed (exit=${result.exitCode}): ` +
        `${result.artifacts?.stderr ?? result.artifacts?.stdout ?? result.result ?? ""}`,
      );
    }
  }

  private workdir(): string {
    const dir = this.opts.workdir?.trim() || DEFAULT_WORKDIR;
    return dir.startsWith("/") ? dir.replace(/\/+$/, "") || "/" : `/${dir.replace(/\/+$/, "")}`;
  }

  private validateCommandStoragePolicy(command: string): string | null {
    if (/(^|[^\w/])\/mnt\/_oma_storage(?:\/|$)/.test(command)) {
      return (
        "Direct sandbox access to /mnt/_oma_storage is blocked. Use " +
        "/mnt/session/outputs for small final artifacts, /mnt/memory for " +
        "configured memory stores, or the appropriate MCP/provider upload tool."
      );
    }
    if (/\b(fallocate|mkfile)\b/i.test(command)) {
      return "Large preallocation commands are blocked in Daytona sandboxes.";
    }
    if (/\btruncate\b[\s\S]*\s-s\s*[0-9]+[gGtT]/.test(command)) {
      return "Large truncate allocations are blocked in Daytona sandboxes.";
    }
    if (/\bdd\b[\s\S]*\bof=/i.test(command) && /\b(if=\/dev\/zero|if=\/dev\/random|if=\/dev\/urandom|count=)/i.test(command)) {
      return "Bulk dd writes are blocked in Daytona sandboxes.";
    }
    return null;
  }

  private assertAllowedWrite(target: string, bytes: number): void {
    if (target === "/mnt/_oma_storage" || target.startsWith("/mnt/_oma_storage/")) {
      throw new Error(
        "Direct writes to /mnt/_oma_storage are blocked. Use " +
        "/mnt/session/outputs, /mnt/memory, or a provider MCP upload flow.",
      );
    }
    if (bytes > this.maxFileBytes) {
      throw new Error(
        `Sandbox write rejected: ${bytes} bytes exceeds the Daytona per-file ` +
        `limit of ${this.maxFileBytes} bytes.`,
      );
    }
  }
}

/** Shell-escape an arbitrary string for safe inclusion in a `sh -c` command. */
function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function commandOutput(result: {
  artifacts?: { stdout?: string; stderr?: string };
  result?: string;
}): string {
  const parts = [
    result.artifacts?.stderr,
    result.artifacts?.stdout,
    result.result,
  ].filter((part): part is string => !!part && part.trim().length > 0);
  return parts.join("\n").trim();
}

function responseStdout(result: DaytonaExecuteResponse): string {
  return result.artifacts?.stdout ?? result.result ?? "";
}

async function bodyToBuffer(body: unknown): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body);
  if (typeof (body as { transformToByteArray?: unknown }).transformToByteArray === "function") {
    const bytes = await (body as { transformToByteArray: () => Promise<Uint8Array> })
      .transformToByteArray();
    return Buffer.from(bytes);
  }
  if (typeof (body as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function") {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error("unsupported S3 body type");
}

function sha256(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

function s3ErrorStatus(err: unknown): number | undefined {
  return (err as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
}

/** 409 is S3's answer when two conditional writes meet. */
function isPreconditionFailed(err: unknown): boolean {
  const status = s3ErrorStatus(err);
  return (err as { name?: string } | null)?.name === "PreconditionFailed" || status === 412 || status === 409;
}

/** The object is gone. A missing bucket is a configuration error, not this. */
function isMissingObject(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === "NoSuchKey" || name === "NotFound" || (s3ErrorStatus(err) === 404 && name !== "NoSuchBucket");
}

function memoryManifestPath(mount: MountedMemoryStore): string {
  return `/var/lib/oma/memory/${encodeURIComponent(mount.storeName)}.json`;
}

/** `/a/b/../c/./d` → `/a/c/d` (never above `/`). */
function resolveDotSegments(absPath: string): string {
  const out: string[] = [];
  for (const part of absPath.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

/** An upload that failed because its parent directory does not exist. */
function isMissingPathError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENOENT" || /no such file|not found|does not exist|ENOENT/i.test(message);
}

function parentDir(filePath: string): string | null {
  const slash = filePath.lastIndexOf("/");
  return slash <= 0 ? null : filePath.slice(0, slash);
}

function safeRelativePath(value: string): string | null {
  const parts = value
    .split("/")
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  if (parts.some((part) => part === "." || part === ".." || part.includes("\0"))) {
    return null;
  }
  return parts.join("/");
}

function remoteJoin(base: string, relativePath: string): string {
  return `${base.replace(/\/+$/, "")}/${relativePath.replace(/^\/+/, "")}`;
}

function remoteDirname(remotePath: string): string {
  const i = remotePath.lastIndexOf("/");
  return i <= 0 ? "/" : remotePath.slice(0, i);
}

function normalizeMaxFileBytes(value: number | undefined): number {
  if (!Number.isFinite(value) || value === undefined || value <= 0) {
    return DEFAULT_MAX_FILE_BYTES;
  }
  return Math.floor(value);
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function parseCsv(value: string | undefined): string[] | undefined {
  const parts = value
    ?.split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return parts && parts.length > 0 ? parts : undefined;
}

export function buildDaytonaBootstrapScript(opts: {
  workdir?: string;
  bootstrapTools: boolean;
  aptPackages: string[];
  /** Idempotency marker. Default `/tmp/.oma-daytona-tools-ready` (session
   *  scope); agent machines use a path under /var/lib/oma that survives
   *  stop/start and cannot be resurrected by a workspace restore. */
  markerPath?: string;
  /** Extra shell lines appended after the tool install, before `cd`. */
  extraLines?: string[];
}): string {
  const workdir = shellEscape(opts.workdir || DEFAULT_WORKDIR);
  const marker = opts.markerPath || DEFAULT_TOOLS_READY_MARKER;
  const packageList = opts.aptPackages
    .filter(Boolean)
    .map(shellEscape)
    .join(" ");
  const installTools = opts.bootstrapTools && packageList.length > 0
    ? [
        "if command -v apt-get >/dev/null 2>&1; then",
        "  export DEBIAN_FRONTEND=noninteractive",
        "  apt-get update -qq",
        `  apt-get install -y -qq --no-install-recommends ${packageList}`,
        "else",
        "  echo 'apt-get not found; cannot bootstrap Daytona coding tools' >&2",
        "  exit 127",
        "fi",
      ].join("\n")
    : "true";
  // The default marker is emitted verbatim (script text pinned by tests);
  // custom markers are quoted and get their parent dir created.
  const isDefaultMarker = marker === DEFAULT_TOOLS_READY_MARKER;
  const markerRef = isDefaultMarker ? marker : shellEscape(marker);
  const markerDir = marker.slice(0, marker.lastIndexOf("/")) || "/";
  return [
    "set -e",
    `mkdir -p ${workdir}`,
    ...(isDefaultMarker ? [] : [`mkdir -p ${shellEscape(markerDir)}`]),
    `if [ ! -f ${markerRef} ]; then`,
    installTools,
    `  touch ${markerRef}`,
    "fi",
    ...(opts.extraLines ?? []),
    `cd ${workdir}`,
  ].join("\n");
}

// ── Factory (DIP entry point) ───────────────────────────────────────

export const sandboxFactory: SandboxFactory = async (ctx, env) => {
  let box: SandboxBoxProvider | undefined;
  if (env.SANDBOX_SCOPE === "agent") {
    const binding = ctx.machines;
    const manager = binding?.manager as AgentMachineManager | undefined;
    if (!binding || !binding.spec || typeof manager?.provider !== "function") {
      throw new Error("agent sandbox scope requires an agent machine manager and machine specification");
    }
    box = manager.provider({ tenantId: binding.tenantId, agentId: binding.agentId, sessionId: ctx.sessionId, spec: binding.spec });
  }
  return new DaytonaSandbox({
    box,
    sessionId: ctx.sessionId,
    tenantId: ctx.tenantId,
    deploymentId: env.OMA_DEPLOYMENT_ID || undefined,
    apiKey: env.DAYTONA_API_KEY,
    apiUrl: env.DAYTONA_API_URL,
    image: env.SANDBOX_IMAGE,
    workdir: ctx.machines?.spec?.workdir ?? env.DAYTONA_WORKDIR,
    memoryBucket: readS3MemoryBucket(env),
    maxFileBytes: parsePositiveInt(env.DAYTONA_MAX_FILE_BYTES),
    ephemeral: parseBoolean(env.DAYTONA_EPHEMERAL, true),
    bootstrapTools: parseBoolean(env.DAYTONA_BOOTSTRAP_TOOLS, true),
    bootstrapAptPackages: parseCsv(env.DAYTONA_BOOTSTRAP_APT_PACKAGES),
    // Production loads the real SDK lazily; only tests inject a module.
    daytonaModule: undefined,
  });
};
