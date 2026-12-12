/**
 * AcpSession — owns one ACP child + its client connection.
 *
 * Translates between the ACP SDK's request/response + notification model
 * and the higher-level AsyncIterable-of-events shape that callers want.
 *
 * SDK shape (@agentclientprotocol/sdk 2.x, ACP v1 wire):
 *   - `client().onNotification(...)/onRequest(...).connect(stream)` gives a
 *     ClientConnection whose `agent` context sends requests to the agent.
 *   - `session/prompt` is request/response; it resolves when the turn ends,
 *     with the turn's `stopReason`.
 *   - Streaming events (`session/update`) and agent→client requests
 *     (`session/request_permission`) arrive on the handlers we register.
 *
 * Our shape: `prompt(text)` returns AsyncIterable<unknown>. We collect
 * `session/update` params on a queue while the prompt runs, then end the
 * iterator when the prompt resolves. Each yielded value is either the raw
 * `SessionNotification` params (`{ sessionId, update }`) or a synthetic
 * event with a `type`:
 *   { type: "requestPermission", params, decision }  — a permission request and our answer
 *   { type: "promptComplete", response, stopReason } — the turn ended
 *   { type: "promptError", error }                   — the prompt request failed
 *
 * Updates the agent sends while `session/load` replays an old conversation
 * are history, not a new turn: they are dropped, never queued into the next
 * prompt's stream.
 */

import { client, ndJsonStream, type ClientConnection } from "@agentclientprotocol/sdk";
import type {
  AcpSession,
  AcpStopReason,
  AcpUsage,
  ChildHandle,
  PermissionDecision,
  PermissionRequest,
  PromptBlock,
  SessionOptions,
} from "./types.js";

interface ConstructDeps {
  /** Whatever the spawner produced — owned by this session, killed on dispose. */
  child: ChildHandle;
  /** Echoed from start() so callers can see how this session was configured. */
  options: SessionOptions;
  /** Stable id; AcpRuntime supplies one per start(). */
  id: string;
}

/** The protocol's answer to a permission request. */
type PermissionResponse =
  | { outcome: { outcome: "cancelled" } }
  | { outcome: { outcome: "selected"; optionId: string } };

const STDERR_TAIL_BYTES = 8 * 1024;
/** After a turn timeout's cancel, how long the agent has to end the turn. */
const CANCEL_GRACE_MS = 5_000;
const STOP_REASONS = new Set<AcpStopReason>(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]);

/**
 * Map a host decision onto the options the agent offered. Exported for
 * hosts and tests. Anything that cannot be honoured exactly refuses:
 * `reject_once` when offered, else `cancelled`.
 */
export function permissionResponse(
  request: Pick<PermissionRequest, "options">,
  decision: PermissionDecision,
): PermissionResponse {
  const options = Array.isArray(request.options) ? request.options : [];
  const byKind = (kind: string) => options.find((o) => o && o.kind === kind)?.optionId;
  const refuse = (): PermissionResponse => {
    const reject = byKind("reject_once");
    return reject ? { outcome: { outcome: "selected", optionId: reject } } : { outcome: { outcome: "cancelled" } };
  };
  if (decision === "cancelled") return { outcome: { outcome: "cancelled" } };
  if (decision === "reject_once") return refuse();
  if (decision === "allow_once") {
    const allow = byKind("allow_once");
    return allow ? { outcome: { outcome: "selected", optionId: allow } } : refuse();
  }
  if (decision && typeof decision === "object" && typeof decision.optionId === "string") {
    const offered = options.some((o) => o && o.optionId === decision.optionId);
    return offered ? { outcome: { outcome: "selected", optionId: decision.optionId } } : refuse();
  }
  return refuse();
}

export class AcpSessionImpl implements AcpSession {
  readonly id: string;
  readonly options: SessionOptions;

  /** Public read-only view of the agent-issued sessionId. Empty until init() resolves. */
  get acpSessionId(): string {
    return this.#sessionId ?? "";
  }
  get resumed(): boolean {
    return this.#resumed;
  }
  get loadSupported(): boolean {
    return this.#agentCapabilities.loadSession === true;
  }
  get agentCapabilities(): Record<string, unknown> {
    return this.#agentCapabilities;
  }
  get lastStopReason(): AcpStopReason | undefined {
    return this.#lastStopReason;
  }
  get lastUsage(): AcpUsage | undefined {
    return this.#lastUsage;
  }

  #child: ChildHandle;
  #conn!: ClientConnection;
  #sessionId!: string; // ACP-side session id (different from this.id)
  #disposed = false;
  #exited = false;
  #resumed = false;
  /** While true, `session/update` notifications are replayed history. */
  #loading = false;
  #promptInFlight = false;
  #agentCapabilities: Record<string, unknown> = {};
  #lastStopReason: AcpStopReason | undefined;
  #lastUsage: AcpUsage | undefined;
  #stderr = "";
  /**
   * Notifications from the agent that arrived while a prompt was in flight.
   * The handlers we register push here; the AsyncIterable returned by
   * prompt() pulls.
   */
  #pendingEvents: unknown[] = [];
  #waiters: Array<() => void> = [];

  constructor(deps: ConstructDeps) {
    this.id = deps.id;
    this.options = deps.options;
    this.#child = deps.child;
    void this.#child.exited.then(() => {
      this.#exited = true;
      // A child that dies mid-turn must not leave the prompt iterator waiting.
      this.#wake();
    });
    void this.#drainStderr();
  }

  /**
   * Initialize the SDK connection, run protocol handshake, and create (or
   * load) an ACP session. Must be awaited before prompt() is callable.
   * AcpRuntime.start does this and only returns the session once init
   * completes successfully.
   */
  async init(): Promise<void> {
    const stream = ndJsonStream(this.#child.stdin, this.#child.stdout);

    // We advertise no client capabilities: no fs/* and no terminal/*. An
    // agent that calls them anyway gets "method not found" from the SDK.
    const app = client({ name: "oma-acp-runtime" })
      .onNotification("session/update", ({ params }) => {
        const update = (params as { update?: { sessionUpdate?: string; used?: unknown; size?: unknown; cost?: unknown } })
          .update;
        if (update?.sessionUpdate === "usage_update" && typeof update.used === "number" && typeof update.size === "number") {
          this.#lastUsage = {
            used: update.used,
            size: update.size,
            ...(update.cost && typeof update.cost === "object" ? { cost: update.cost as AcpUsage["cost"] } : {}),
          };
        }
        if (this.#loading || !this.#promptInFlight) return;
        this.#pushEvent(params);
      })
      .onRequest("session/request_permission", async ({ params }) => {
        const request = params as unknown as PermissionRequest;
        let decision: PermissionDecision = "reject_once";
        if (this.options.onPermissionRequest) {
          try {
            decision = await this.options.onPermissionRequest(request);
          } catch {
            decision = "reject_once";
          }
        }
        const response = permissionResponse(request, decision);
        if (this.#promptInFlight) this.#pushEvent({ type: "requestPermission", params: request, decision: response });
        return response as never;
      });
    this.#conn = app.connect(stream);
    void this.#conn.closed.then(() => this.#wake());

    const agent = this.#conn.agent;
    const initResult = (await agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "oma", version: "1" },
    } as never)) as { agentCapabilities?: Record<string, unknown>; authMethods?: Array<{ id?: string }> };
    this.#agentCapabilities = initResult?.agentCapabilities ?? {};

    const authMethodId = this.options.authMethodId;
    if (authMethodId && (initResult?.authMethods ?? []).some((m) => m?.id === authMethodId)) {
      await agent.request("authenticate", { methodId: authMethodId } as never);
    }

    const cwd = this.options.agent.cwd ?? process.cwd();
    const mcpServers = this.options.mcpServers ?? [];

    // Resume an existing ACP session when asked and the agent can. A failed
    // load falls through to a fresh `session/new`: losing the agent's own
    // history is preferable to failing the chat, and `resumed` stays false
    // so the caller can re-seed the conversation.
    const wantsResume = this.options.resumeAcpSessionId;
    if (wantsResume && this.loadSupported) {
      this.#loading = true;
      try {
        await agent.request("session/load", { sessionId: wantsResume, cwd, mcpServers } as never);
        this.#sessionId = wantsResume;
        this.#resumed = true;
        return;
      } catch {
        // Unknown or deleted session: start a new one below.
      } finally {
        this.#loading = false;
      }
    }

    const newSession = (await agent.request("session/new", { cwd, mcpServers } as never)) as { sessionId: string };
    this.#sessionId = newSession.sessionId;
  }

  prompt(text: string | PromptBlock[], opts?: { abortSignal?: AbortSignal }): AsyncIterable<unknown> {
    if (this.#disposed) {
      throw new Error(`AcpSession ${this.id} is disposed`);
    }
    if (this.#promptInFlight) {
      throw new Error(`AcpSession ${this.id} already has a prompt in flight`);
    }
    return this.#promptIter(text, opts);
  }

  async cancel(): Promise<void> {
    if (this.#disposed || !this.#sessionId) return;
    await this.#conn.agent.notify("session/cancel", { sessionId: this.#sessionId } as never).catch(() => {
      /* best effort: the child may already be gone */
    });
  }

  async *#promptIter(text: string | PromptBlock[], opts?: { abortSignal?: AbortSignal }): AsyncIterable<unknown> {
    this.#promptInFlight = true;
    this.#pendingEvents = [];
    // Wire the abort signal through to ACP's cancel(). `session/prompt` only
    // ends when the agent says so; the agent answers a cancel with
    // stopReason "cancelled".
    const onAbort = () => void this.cancel();
    if (opts?.abortSignal?.aborted) onAbort();
    opts?.abortSignal?.addEventListener("abort", onAbort, { once: true });

    // Per-turn timeout: cancel the turn, then give the agent a moment to
    // answer before failing it ourselves.
    let expired = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const turnTimer = this.options.perTurnTimeoutMs
      ? setTimeout(() => {
          onAbort();
          graceTimer = setTimeout(() => {
            expired = true;
            this.#wake();
          }, CANCEL_GRACE_MS);
        }, this.options.perTurnTimeoutMs)
      : null;

    const prompt = typeof text === "string" ? [{ type: "text", text }] : text;
    let ended = false;
    const endPromise = this.#conn.agent
      .request("session/prompt", { sessionId: this.#sessionId, prompt } as never)
      .then(
        (response) => {
          const stopReason = (response as { stopReason?: string } | undefined)?.stopReason;
          this.#lastStopReason = STOP_REASONS.has(stopReason as AcpStopReason) ? (stopReason as AcpStopReason) : undefined;
          this.#pushEvent({ type: "promptComplete", response, stopReason: this.#lastStopReason });
        },
        (err) => {
          this.#pushEvent({ type: "promptError", error: err instanceof Error ? err.message : String(err) });
        },
      )
      .finally(() => {
        ended = true;
        this.#wake();
      });

    try {
      while (true) {
        if (this.#pendingEvents.length > 0) {
          yield this.#pendingEvents.shift();
          continue;
        }
        if (ended) break;
        if (!this.isAlive()) {
          yield {
            type: "promptError",
            error: `ACP agent exited during the turn${this.#stderr ? `: ${this.#stderr.trim().slice(-500)}` : ""}`,
          };
          break;
        }
        if (expired) {
          yield { type: "promptError", error: "ACP turn timed out" };
          break;
        }
        await new Promise<void>((resolve) => this.#waiters.push(resolve));
      }
    } finally {
      if (turnTimer) clearTimeout(turnTimer);
      if (graceTimer) clearTimeout(graceTimer);
      opts?.abortSignal?.removeEventListener("abort", onAbort);
      this.#promptInFlight = false;
      // Never leave a rejected request unhandled when the consumer stopped early.
      void endPromise.catch(() => {});
    }
  }

  async provideToolResult(toolCallId: string, result: unknown): Promise<void> {
    // ACP has no single "tool result" RPC: agents run their own tools, or
    // reach host tools over MCP servers passed in `session/new`.
    void toolCallId;
    void result;
    throw new Error("provideToolResult is not part of ACP; serve host tools over an MCP server instead");
  }

  isAlive(): boolean {
    // The connection closes when the child's stdout ends, which can be
    // observed before the process's exit event.
    return !this.#disposed && !this.#exited && !(this.#conn?.signal.aborted ?? false);
  }

  stderrTail(): string {
    return this.#stderr;
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#wake();
    try {
      this.#conn?.close();
    } catch {
      /* already closed */
    }
    await this.#child.kill("SIGTERM").catch(() => {
      /* already gone */
    });
  }

  async #drainStderr(): Promise<void> {
    // Always read stderr: a child whose stderr pipe fills up blocks.
    try {
      const reader = this.#child.stderr.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.#stderr = (this.#stderr + decoder.decode(value, { stream: true })).slice(-STDERR_TAIL_BYTES);
      }
    } catch {
      /* stream closed */
    }
  }

  /** Producer side of the event queue; called from the handlers. */
  #pushEvent(ev: unknown): void {
    this.#pendingEvents.push(ev);
    this.#wake();
  }

  /** Wakes every waiter so the iterator re-checks its state. */
  #wake(): void {
    while (this.#waiters.length > 0) this.#waiters.shift()!();
  }
}
