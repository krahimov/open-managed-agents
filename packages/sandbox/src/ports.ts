// Runtime-agnostic sandbox port. Originally lived in
// apps/agent/src/harness/interface.ts as the `SandboxExecutor` and
// `ProcessHandle` interfaces; lifted here so non-CF runtimes (Node host,
// future deployments) can implement the same shape without taking on the
// apps/agent → cloudflare:workers → @cloudflare/sandbox import chain.
//
// Implementations:
//   - CloudflareSandbox  (apps/agent/src/runtime/sandbox.ts) — wraps the
//     @cloudflare/sandbox container SDK + DO storage. Stays where it is
//     so its CF-only deps don't bleed into this package.
//   - LocalSubprocessSandbox (./adapters/local-subprocess.ts) — Node
//     child_process + per-session workdir. Local dev. NO security
//     isolation — runs on the host filesystem. Don't ship to prod with
//     untrusted agents.
//   - E2BSandbox (TODO) — wraps @e2b/sdk for Firecracker microVM
//     isolation. Production self-host path.

export interface ProcessHandle {
  id: string;
  pid: number;
  kill(signal: string): Promise<void>;
  getLogs(): Promise<{ stdout: string; stderr: string }>;
  getStatus(): Promise<string>;
}

/** Per-call execution options. */
export interface SandboxExecOptions {
  /**
   * Cancel the command (turn interrupt / lease loss). Backends that honor
   * it kill the command's whole process tree and resolve promptly; others
   * may ignore it (callers stop waiting on their own).
   */
  signal?: AbortSignal;
}

/** A finished command with its status kept apart from what it printed. */
export interface SandboxExecResult {
  /** 0 only when the command ran and succeeded. A signal is 128 + its
   *  number (143 for a timeout); a provider failure is 1. */
  exitCode: number;
  output: string;
}

export interface SandboxExecutor {
  exec(command: string, timeout?: number, opts?: SandboxExecOptions): Promise<string>;
  /** `exec` for hosts that report the status themselves. The text `exec`
   *  returns cannot carry it: a command may print the same markers. */
  execWithStatus?(command: string, timeout?: number, opts?: SandboxExecOptions): Promise<SandboxExecResult>;
  /** Start a process without blocking. Returns handle for kill/status/logs. */
  startProcess?(command: string): Promise<ProcessHandle | null>;
  /** Set global environment variables for all subsequent exec calls. */
  setEnvVars?(envVars: Record<string, string>): Promise<void>;
  /** Native git checkout (if supported by sandbox). */
  gitCheckout?(repoUrl: string, options: { branch?: string; targetDir?: string }): Promise<unknown>;
  /** Register secrets injected only for commands matching a prefix (e.g. "git", "gh"). */
  registerCommandSecrets?(commandPrefix: string, secrets: Record<string, string>): void;
  /**
   * Bind the outbound handler with this session's identifying context.
   * On CF the handler intercepts container HTTPS requests and RPCs into
   * the main worker for vault credential injection. On other backends it's
   * a no-op or implementation-specific.
   *
   * `egress` is the session environment's effective allow-list
   * (`resolveEgressPolicy` in @open-managed-agents/shared; null/absent =
   * unrestricted). The CF handler enforces it per request; Node adapters
   * ignore it because oma-vault looks the policy up itself from the signed
   * session identity.
   */
  setOutboundContext?(opts: {
    tenantId: string;
    sessionId: string;
    egress?: { allowedHosts: string[] } | null;
  }): Promise<void>;
  /**
   * Hand the (tenant, env, session) tuple to the OmaSandbox container DO so
   * its onActivityExpired hook (sleepAfter teardown) records the final
   * /workspace snapshot scoped to this session.
   */
  setBackupContext?(opts: {
    tenantId: string;
    environmentId: string;
    sessionId: string;
  }): Promise<void>;
  /**
   * Trigger an immediate /workspace snapshot via OmaSandbox. Used by the
   * explicit-destroy path to capture state before sandbox.destroy() wipes
   * the container.
   */
  snapshotWorkspaceNow?(): Promise<void>;
  readFile(path: string): Promise<string>;
  /** Read raw bytes — required for binary-safe `POST /v1/sessions/:id/files`
   *  promotion. Optional so adapters that only see text can omit it. */
  readFileBytes?(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: string): Promise<string>;
  /**
   * Write raw bytes. Use this for binary files (PDFs, images, archives) —
   * the string-based writeFile would corrupt them via UTF-8 round-tripping.
   */
  writeFileBytes?(path: string, bytes: Uint8Array): Promise<string>;
  /**
   * Mount a memory store into the sandbox at /mnt/memory/<storeName>/.
   * On CF backed by R2 + FUSE; on Node we hydrate by copying. Read-only
   * mounts reject writes.
   */
  mountMemoryStore?(opts: {
    storeName: string;
    storeId: string;
    readOnly: boolean;
  }): Promise<void>;
  /**
   * Mount FILES_BUCKET at /mnt/session/outputs/ scoped to (tenantId, sessionId)
   * via R2 prefix. Anything the agent writes here appears in real time via
   * the caller-facing GET /v1/sessions/:id/outputs endpoint. AMA-aligned
   * "magic dir" pattern — agent uses standard file tools, no extra tool.
   */
  mountSessionOutputs?(opts: {
    tenantId: string;
    sessionId: string;
  }): Promise<void>;
  /**
   * Snapshot /workspace into durable storage. Returns a serializable
   * handle; null on failure. CF: squashfs → R2. Node: tar → S3 (when wired).
   */
  createWorkspaceBackup?(opts: {
    name?: string;
    ttlSec: number;
  }): Promise<{ id: string; dir: string; localBucket?: boolean } | null>;
  /**
   * Restore a previously-created backup into /workspace. Returns
   * `{ok:true}` on success, `{ok:false, error?}` when the backup is
   * missing/expired/etc. Best-effort: callers treat ok=false as "/workspace
   * is empty, proceed". Matches the apps/agent SandboxExecutor signature so
   * adapters can satisfy both ports without divergence.
   */
  restoreWorkspaceBackup?(handle: {
    id: string;
    dir: string;
    localBucket?: boolean;
  }): Promise<{ ok: boolean; error?: string }>;
  /** Destroy the sandbox — kills processes, unmounts, stops. */
  destroy?(): Promise<void>;
  /**
   * Tell the sandbox container "I'm still active". Resets CF Container's
   * sleepAfter inactivity timer; long-running bg tasks keep the box alive
   * via this. No-op on impls that don't auto-sleep.
   */
  renewActivityTimeout?(): Promise<void>;
  /** Mark a turn active while the model or tools are running remotely. */
  setTurnActive?(active: boolean): Promise<void>;
  /**
   * Absolute directory the platform guidance names as "the session outputs
   * dir" for THIS session. Session-scoped adapters return the legacy
   * `/mnt/session/outputs`; agent-scoped adapters (one box shared by every
   * session of an agent) return a per-session dir such as
   * `/mnt/sessions/<sid>/outputs`. Absent ⇒ callers assume the default
   * (`DEFAULT_SESSION_OUTPUTS_DIR`) and the system prompt text is unchanged.
   */
  sessionOutputsPath?(): string;
  /**
   * Resolve a CDP endpoint for a browser running INSIDE the sandbox (agent
   * machines run Chromium behind an in-box proxy). `null` when the sandbox
   * has no browser (browser disabled, or the adapter cannot host one).
   * The returned `headers` carry the provider's preview auth token — they
   * must never be forwarded to clients; main-node connects on their behalf.
   */
  getBrowserEndpoint?(): Promise<SandboxBrowserEndpoint | null>;
  /**
   * Enumerate background processes started through `startProcess` that this
   * executor still tracks (both scopes). Used by the machine routes'
   * `GET …/machine/processes` and by keep-alive bookkeeping.
   */
  listProcesses?(): Promise<SandboxProcessInfo[]>;
  /**
   * Static capability flags of this executor. Named `sandboxCapabilities`
   * (not `capabilities`) so it cannot be confused with
   * `SandboxOrchestrator.capabilities(sandbox)`, which introspects the
   * optional-method surface instead.
   */
  sandboxCapabilities?(): SandboxExecutorCapabilities;
}

/** Default mount point for per-session outputs (session scope, and the
 *  path the platform guidance names when an executor does not override
 *  `sessionOutputsPath()`). */
export const DEFAULT_SESSION_OUTPUTS_DIR = "/mnt/session/outputs";

/**
 * CDP endpoint of a browser hosted inside a sandbox. `wsUrl` is the
 * browser-level DevTools websocket (`…/devtools/browser/<id>`), `httpUrl`
 * the matching `http(s)://` base for `/json/*` calls, `headers` the auth
 * headers required by the provider's preview proxy, `generation` the box
 * generation the endpoint was resolved against (a recreated box invalidates
 * cached endpoints).
 */
export interface SandboxBrowserEndpoint {
  wsUrl: string;
  httpUrl: string;
  headers: Record<string, string>;
  generation: number;
  /** Absolute download directory inside the computer, shared with file tools. */
  downloadsPath?: string;
}

/** One tracked background process, as reported by `listProcesses()`. */
export interface SandboxProcessInfo {
  id: string;
  pid: number;
  status: string;
  /** ms epoch */
  startedAt: number;
  command?: string;
}

/** Static capability flags reported by `SandboxExecutor.sandboxCapabilities()`. */
export interface SandboxExecutorCapabilities {
  /** `session`: one box per session (today's default). `agent`: one
   *  persistent box shared by every session of the agent. */
  scope: "session" | "agent";
  /** Whether `getBrowserEndpoint()` can return a live in-box browser. */
  browser: boolean;
}

// ─── Factory contract ──────────────────────────────────────────────────
//
// Dependency-inversion entry point. Every adapter exports a single
// `sandboxFactory: SandboxFactory`; the host (main-node, future shells)
// only knows the provider name → import path map and never reads any
// adapter-specific env var. Adding a new adapter is "create file +
// register name in the map" — host code doesn't grow.
//
// Each factory reads its own env vars off the SandboxFactoryEnv arg
// (just `process.env` repackaged for testability). All factories see
// the same shared `ctx` (sessionId, per-session workdir, memory root)
// so adapters that don't need them just ignore them — the host never
// branches on which subset to pass.

export interface SandboxFactoryContext {
  /** Per-session id — adapters use it for naming, scoping, etc. */
  sessionId: string;
  /** Per-session host workdir. LocalSubprocess uses this as the cwd
   *  for child processes; remote / VM adapters can ignore it. */
  workdir: string;
  /** Memory blob root on the host. Adapters that mount memory stores
   *  via symlink (LocalSubprocess) read from this; remote adapters
   *  (Daytona/E2B) use provider-specific S3/R2 mount or sync paths. */
  memoryRoot?: string;
  /** Session-outputs root on the host. LocalSubprocess symlinks
   *  per-(tenant, session) dirs under here when mountSessionOutputs
   *  is called; remote adapters that don't host-mount can ignore it. */
  outputsRoot?: string;
  /** Owning tenant. Optional so existing hosts/tests that build a context
   *  with only the per-session fields keep compiling; agent-scoped
   *  adapters require it (together with `agentId` and `machines`). */
  tenantId?: string;
  /** Owning agent, when the session has one. `null`/absent ⇒ no agent
   *  machine can be bound and adapters fall back to session scope. */
  agentId?: string | null;
  /** Agent-machine binding handed in by the host when it runs an
   *  `AgentMachineManager`. Absent ⇒ session scope regardless of env. */
  machines?: AgentMachineBinding;
}

/**
 * Host → adapter handle for the per-agent persistent machine manager.
 * `manager` is typed `unknown` here because the concrete
 * `AgentMachineManager` port lives in `./machines/ports` (later slice);
 * adapters narrow it themselves. Kept in the factory context (not env) so
 * the manager instance — which owns DB rows, locks and SDK handles — is
 * passed by reference, never re-created per session.
 */
export interface AgentMachineBinding {
  tenantId: string;
  agentId: string;
  manager: unknown;
  spec?: import("./machines/ports").AgentMachineSpec;
}

/** Read-only view of process env handed to the factory. Whole `process.env`
 *  is fine in practice — adapters cherry-pick the keys they care about
 *  (e.g. BoxRun reads `BOXRUN_URL`, E2B reads `E2B_API_KEY`). */
export type SandboxFactoryEnv = Readonly<Record<string, string | undefined>>;

export type SandboxFactory = (
  ctx: SandboxFactoryContext,
  env: SandboxFactoryEnv,
) => Promise<SandboxExecutor>;

// ─── Shared adapter helpers ─────────────────────────────────────────
//
// Lives here (not in any specific adapter file) so adapters can share
// without cross-importing each other — cross-imports drag Node-only
// modules into the CF Worker type-check graph (which excludes the
// individual adapter files).

/** Pluck S3-compatible memory-bucket config out of process env. Returns
 *  undefined when any required key is missing — adapters interpret that
 *  as "no remote memory mount available". Both Daytona and E2B share
 *  this shape (S3/R2 bucket config). */
export function readS3MemoryBucket(env: SandboxFactoryEnv):
  | { endpoint: string; accessKey: string; secretKey: string; bucketName: string; region?: string }
  | undefined {
  const e = env.MEMORY_S3_ENDPOINT;
  const a = env.MEMORY_S3_ACCESS_KEY;
  const s = env.MEMORY_S3_SECRET_KEY;
  const b = env.MEMORY_S3_BUCKET;
  const r = env.MEMORY_S3_REGION;
  return e && a && s && b
    ? { endpoint: e, accessKey: a, secretKey: s, bucketName: b, ...(r ? { region: r } : {}) }
    : undefined;
}
