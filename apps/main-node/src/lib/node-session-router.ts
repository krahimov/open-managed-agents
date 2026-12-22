// Node SessionRouter — wraps the existing SessionRegistry + SqlEventLog +
// EventStreamHub behind the runtime-agnostic SessionRouter contract.
// Used by `@open-managed-agents/http-routes` to mount the same
// /v1/sessions/* paths the CF worker mounts, sharing one source of
// route handlers across runtimes.

import { constants as osConstants } from "node:os";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { SqlEventLog, deleteSessionEvents } from "@open-managed-agents/event-log/sql";
import type {
  SessionEvent,
  StoredEvent,
  UserDefineOutcomeEvent,
} from "@open-managed-agents/shared";
import {
  buildTrajectory,
  generateEventId,
  generateOutcomeId,
  type SessionRecord,
  type EnvironmentConfig,
} from "@open-managed-agents/shared";
import { outcomeVerdictsFromEvents } from "@open-managed-agents/session-runtime";
import { isSpecEvent } from "@open-managed-agents/api-types";
import { SessionArchivedError } from "@open-managed-agents/sessions-store";
import { getLogger } from "@open-managed-agents/observability";

const moduleLog = getLogger("node-session-router");
import type {
  SessionRouter,
  SessionInitParams,
  SessionEventsPage,
  SessionEventsQuery,
  SessionFullStatus,
  SessionExecResult,
  SessionAppendResult,
  SessionStreamFrame,
  SessionStreamHandle,
  TurnInputEvent,
} from "@open-managed-agents/session-runtime";
import type { SessionRegistry } from "../registry.js";
import type { EventStreamHub } from "./event-stream-hub.js";
import type { NodeSessionWorkQueue, PendingWorkRow } from "./node-session-work-queue.js";
import type { NodeSessionWakeups } from "./node-session-wakeups.js";

interface NodeSessionRouterDeps {
  sql: SqlClient;
  hub: EventStreamHub;
  registry: SessionRegistry;
  newEventLog: (sessionId: string) => SqlEventLog;
  workQueue?: NodeSessionWorkQueue;
  /** Tokens the usage ledger holds for a session, null when it has none. */
  recordedUsage?: (sessionId: string) => Promise<{ input_tokens: number; output_tokens: number } | null>;
  wakeups?: Pick<NodeSessionWakeups, "cancelAll" | "deleteAll">;
}

/** Tell live clients that queued inputs will never run. */
export function publishCancelledInputs(hub: EventStreamHub, sessionId: string, rows: PendingWorkRow[]): void {
  for (const row of rows) {
    hub.publish(sessionId, {
      type: "system.user_message_cancelled",
      event_id: row.event_id,
      pending_seq: row.pending_seq,
      session_thread_id: row.session_thread_id,
      cancelled_at: row.cancelled_at ?? Date.now(),
    } as unknown as SessionEvent);
  }
}

/** Events that queue a turn instead of landing in the log on arrival. */
const QUEUE_INPUT_TYPES = new Set([
  "user.message",
  "user.tool_confirmation",
  "user.custom_tool_result",
]);

export class NodeSessionRouter implements SessionRouter {
  constructor(private deps: NodeSessionRouterDeps) {}

  /** Persist then publish exactly the stored row (with its seq). */
  private async appendAndPublish(sessionId: string, event: SessionEvent): Promise<SessionEvent> {
    const stored = await this.deps.newEventLog(sessionId).appendAsync(event);
    this.deps.hub.publish(sessionId, stored);
    return stored;
  }

  async init(_sessionId: string, params: SessionInitParams): Promise<void> {
    // Node has no warmup-on-init step (sandbox is lazy on first event).
    // We still need to persist any init events so trajectory + SSE see them.
    if (!params.initEvents?.length) return;
    for (const ev of params.initEvents) {
      await this.appendAndPublish(_sessionId, ev);
    }
  }

  async destroy(sessionId: string): Promise<void> {
    // First, so nothing uses the sandbox while it goes away.
    await this.deps.workQueue?.discardSession(sessionId);
    // Best-effort sandbox teardown via registry. On Node this is a no-op
    // when the entry isn't realized yet.
    await this.deps.registry.destroy(sessionId);
    // Hub disposal — drop SSE writers.
    this.deps.hub.closeSession?.(sessionId);
  }

  async archived(sessionId: string): Promise<void> {
    await this.deps.wakeups?.cancelAll(sessionId);
    await this.deps.workQueue?.cancelQueued(sessionId);
  }

  async purge(sessionId: string): Promise<void> {
    // Again: input may have been accepted between destroy and the row delete.
    await this.deps.workQueue?.discardSession(sessionId);
    await this.deps.wakeups?.deleteAll(sessionId);
    await deleteSessionEvents(this.deps.sql, sessionId);
  }

  async refreshResources(sessionId: string): Promise<void> {
    const row = await this.deps.sql
      .prepare(`SELECT tenant_id FROM sessions WHERE id = ?`)
      .bind(sessionId)
      .first<{ tenant_id: string }>();
    if (!row) return;
    await this.deps.registry.refreshResources(sessionId, row.tenant_id);
  }

  async mountFileResource(
    sessionId: string,
    resource: { fileId: string; mountPath?: string },
  ): Promise<string | null> {
    const row = await this.deps.sql
      .prepare(`SELECT tenant_id FROM sessions WHERE id = ?`)
      .bind(sessionId)
      .first<{ tenant_id: string }>();
    if (!row) return null;
    return this.deps.registry.mountFileResource(sessionId, row.tenant_id, resource);
  }

  async appendEvent(
    sessionId: string,
    event: SessionEvent,
  ): Promise<SessionAppendResult> {
    if (event.type === "user.interrupt") {
      await this.interruptWith(sessionId, event);
      return { status: 202, body: '{"accepted":true,"interrupted":true}' };
    }
    if (event.type === "user.define_outcome") {
      return this.defineOutcome(sessionId, event as UserDefineOutcomeEvent);
    }
    if (!QUEUE_INPUT_TYPES.has(event.type)) {
      await this.appendAndPublish(sessionId, event);
      return { status: 202, body: JSON.stringify({ accepted: true }) };
    }

    // Queue inputs are held in the pending queue (session_work_items) and
    // promoted into the event log when their turn starts — AMA semantics:
    // `processed_at` stays null until the agent picks the event up, and a
    // message sent mid-turn can't interleave into the running answer.
    const input = event as SessionEvent & { id?: string; processed_at?: string };
    input.id ??= generateEventId();
    delete input.processed_at;

    // Look up the agent_id off the sessions row; SessionRegistry expects
    // (sid, tenantId, agentId, event).
    const row = await this.deps.sql
      .prepare(`SELECT tenant_id, agent_id, archived_at FROM sessions WHERE id = ?`)
      .bind(sessionId)
      .first<{ tenant_id: string; agent_id: string | null; archived_at: number | string | null }>();
    if (!row) return { status: 404, body: JSON.stringify({ error: "Session not found" }) };
    if (row.archived_at != null) {
      return { status: 409, body: JSON.stringify({ error: new SessionArchivedError().message }) };
    }
    if (!row.agent_id) {
      // Nothing will ever run a turn for this session; keep the record.
      await this.appendAndPublish(sessionId, input);
      return { status: 202, body: JSON.stringify({ accepted: true }) };
    }

    if (this.deps.workQueue) {
      const queued = await this.deps.workQueue.enqueue({
        tenantId: row.tenant_id,
        sessionId,
        agentId: row.agent_id,
        event: input,
      });
      if (queued.created) {
        // Outbox notification (OMA extension, chunks opt-in on SSE): lets
        // clients render the queued input now and correlate it with the
        // system.user_message_promoted frame the turn emits later.
        this.deps.hub.publish(sessionId, {
          type: "system.user_message_pending",
          event_id: queued.eventId,
          pending_seq: queued.pendingSeq,
          enqueued_at: queued.enqueuedAt,
          session_thread_id:
            (input as { session_thread_id?: string }).session_thread_id ?? "sthr_primary",
          event: input,
        } as unknown as SessionEvent);
      }
      void this.deps.workQueue.wake(sessionId).catch((err) => {
        moduleLog.error(
          { err, op: "node_session_router.work_queue_failed", session_id: sessionId },
          "session work queue failed",
        );
      });
    } else {
      // No durable queue (tests / embedded use): run in-process. The
      // machine promotes the event into the log at turn start.
      const entry = await this.deps.registry.getOrCreate(sessionId, row.tenant_id);
      void entry.machine
        .runTurn(row.agent_id, input as unknown as TurnInputEvent)
        .catch((err) => {
          moduleLog.error({ err, op: "node_session_router.harness_turn_failed", session_id: sessionId }, "harness turn failed");
        });
    }
    return { status: 202, body: JSON.stringify({ accepted: true }) };
  }

  /**
   * AMA user.interrupt: flush queued inputs for the session, abort the
   * running turn (this process immediately; another replica on its next
   * lease heartbeat), and record the interrupt. The aborted turn ends
   * itself with session.status_idle; when no turn was running but queued
   * inputs were flushed we emit that idle here (CF parity — a no-op
   * interrupt emits nothing).
   */
  private async interruptWith(sessionId: string, event: SessionEvent): Promise<void> {
    // Record the interrupt first so it precedes the aborted turn's idle.
    await this.appendAndPublish(sessionId, event);
    const { cancelled, runningCount } = this.deps.workQueue
      ? await this.deps.workQueue.requestCancel(sessionId)
      : { cancelled: [], runningCount: 0 };
    const hadLocalTurn = await this.deps.registry.interrupt(sessionId);
    publishCancelledInputs(this.deps.hub, sessionId, cancelled);
    if (!hadLocalTurn && runningCount === 0 && cancelled.length > 0) {
      await this.appendAndPublish(sessionId, {
        type: "session.status_idle",
        stop_reason: { type: "end_turn" },
      } as SessionEvent);
    }
  }

  /**
   * user.define_outcome: validate, mint the outcome id, record it. The
   * outcome supervisor picks it up when the next turn ends (the active
   * outcome is derived from the event log — see activeOutcomeFromEvents).
   */
  private async defineOutcome(
    sessionId: string,
    e: UserDefineOutcomeEvent,
  ): Promise<SessionAppendResult> {
    const hasRubric =
      typeof e.rubric === "string"
        ? e.rubric.trim().length > 0
        : !!e.rubric && (
            (e.rubric.type === "text" && !!e.rubric.content) ||
            (e.rubric.type === "file" && !!e.rubric.file_id)
          );
    if (!hasRubric && !e.verifier) {
      return {
        status: 400,
        body: JSON.stringify({
          error: "user.define_outcome requires at least one of `rubric` or `verifier`",
        }),
      };
    }
    const outcome_id =
      e.outcome_id && e.outcome_id.startsWith("outc_") ? e.outcome_id : generateOutcomeId();
    await this.appendAndPublish(sessionId, { ...e, outcome_id } as SessionEvent);
    return { status: 202, body: JSON.stringify({ accepted: true, outcome_id }) };
  }

  async getEvents(
    sessionId: string,
    opts: SessionEventsQuery = {},
  ): Promise<SessionEventsPage> {
    const log = this.deps.newEventLog(sessionId);
    const events = await log.getEventsAsync(opts.afterSeq);
    const limit = opts.limit ?? 100;
    const ordered = opts.order === "desc" ? [...events].reverse() : events;
    const data = ordered.slice(0, limit) as unknown as StoredEvent[];
    return { data, has_more: events.length > limit };
  }

  async getThreadEvents(
    sessionId: string,
    threadId: string,
    opts: SessionEventsQuery = {},
  ): Promise<SessionEventsPage> {
    // Filter by session_thread_id at the SQL level so primary-thread
    // legacy rows (NULL thread id) only land on the primary view.
    const after = opts.afterSeq ?? -1;
    const limit = opts.limit ?? 100;
    const rows = await this.deps.sql
      .prepare(
        `SELECT seq, type, data, ts FROM session_events
          WHERE session_id = ? AND seq > ?
            AND COALESCE(session_thread_id, 'sthr_primary') = ?
          ORDER BY seq LIMIT ?`,
      )
      .bind(sessionId, after, threadId, limit + 1)
      .all<{ seq: number; type: string; data: string; ts: number }>();
    const list = (rows.results ?? []).slice(0, limit).map((row) => {
      const ev = JSON.parse(row.data) as StoredEvent;
      ev.seq = row.seq;
      return ev;
    });
    return { data: list, has_more: (rows.results?.length ?? 0) > limit };
  }

  async streamEvents(
    sessionId: string,
    opts: {
      threadId?: string;
      lastEventId?: number;
      replay?: boolean;
      include?: string[];
    } = {},
  ): Promise<SessionStreamHandle> {
    const buf: SessionStreamFrame[] = [];
    // Replay frames form a prefix of buf until consumed. They must not use
    // up the separate allowance for live events arriving during that drain.
    let bufferedReplay = 0;
    let waker: ((v: IteratorResult<SessionStreamFrame>) => void) | null = null;
    let closed = false;
    const needsReplay = opts.replay || opts.lastEventId !== undefined;
    let replaying = needsReplay;
    type StreamEvent = SessionEvent & { seq?: number };
    const pendingLive: StreamEvent[] = [];
    let replayedThrough = opts.lastEventId ?? -1;

    // Spec-vs-extension filter. When `include` doesn't contain "chunks",
    // only Anthropic-spec event types pass through (defaults to spec-only,
    // matching Anthropic Managed Agents wire behavior).
    const includeChunks = (opts.include ?? []).includes("chunks");
    const passes = (raw: string): boolean => {
      if (includeChunks) return true;
      try {
        const t = (JSON.parse(raw) as { type?: string }).type;
        return typeof t === "string" && isSpecEvent(t);
      } catch {
        // Malformed frame — drop. Live broadcasts should always be valid JSON.
        return false;
      }
    };

    const enqueue = (ev: StreamEvent, replayFrame = false) => {
      if (closed) return;
      const tid =
        (ev as { session_thread_id?: string }).session_thread_id ??
        "sthr_primary";
      if (opts.threadId && tid !== opts.threadId) return;
      const raw = JSON.stringify(ev);
      if (!passes(raw)) return;
      const frame: SessionStreamFrame = { data: raw };
      if (waker) {
        const w = waker;
        waker = null;
        w({ value: frame, done: false });
      } else if (replayFrame || buf.length - bufferedReplay < 1024) {
        buf.push(frame);
        if (replayFrame) bufferedReplay++;
      }
    };

    const enqueueLive = (ev: StreamEvent, replayFrame = false) => {
      // A durable event can appear in both the SQL snapshot and a hub
      // callback, including a delayed callback after replay has finished.
      // Keep this watermark tied to the snapshot, not live arrival order:
      // a late event absent from history must still reach the client.
      if (ev.seq !== undefined && ev.seq <= replayedThrough) return;
      enqueue(ev, replayFrame);
    };

    const writer = {
      closed: false,
      write(ev: StreamEvent) {
        if (closed) return;
        if (replaying) pendingLive.push(ev);
        else enqueueLive(ev);
      },
      close() {
        if (closed) return;
        closed = true;
        this.closed = true;
        pendingLive.length = 0;
        if (waker) {
          const w = waker;
          waker = null;
          w({ value: undefined as unknown as SessionStreamFrame, done: true });
        }
      },
    };
    // Subscribe BEFORE awaiting the SQL snapshot. Events committed after
    // that snapshot are buffered, then delivered after history, so neither
    // side of the replay/live handoff can lose them.
    const sinceSeq = this.deps.hub.lastSeq ? await this.deps.hub.lastSeq(sessionId) : undefined;
    const detach = this.deps.hub.attach(sessionId, writer, sinceSeq);
    try {
      if (needsReplay && includeChunks && this.deps.workQueue) {
        // Outbox replay (CF parity): a reconnecting chunks-enabled client
        // sees queued inputs without a separate GET /pending.
        for (const row of await this.deps.workQueue.listPending(sessionId)) {
          enqueue({
            type: "system.user_message_pending",
            event_id: row.event_id,
            pending_seq: row.pending_seq,
            enqueued_at: row.enqueued_at,
            session_thread_id: row.session_thread_id,
            event: row.event,
          } as unknown as StreamEvent, true);
        }
      }
      if (needsReplay) {
        const history = await this.deps.newEventLog(sessionId)
          .getEventsAsync(opts.lastEventId ?? undefined);
        for (const ev of history as StreamEvent[]) {
          if (ev.seq !== undefined) replayedThrough = Math.max(replayedThrough, ev.seq);
          // History is already fetched in full; the live backlog limit must
          // not silently truncate it before the caller can start reading.
          enqueue(ev, true);
        }
        for (const ev of pendingLive) enqueueLive(ev, true);
        pendingLive.length = 0;
      }
      replaying = false;
    } catch (error) {
      writer.close();
      detach();
      throw error;
    }

    return {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (buf.length > 0) {
              if (bufferedReplay > 0) bufferedReplay--;
              return Promise.resolve({ value: buf.shift()!, done: false });
            }
            if (closed) {
              return Promise.resolve({
                value: undefined as unknown as SessionStreamFrame,
                done: true,
              });
            }
            return new Promise<IteratorResult<SessionStreamFrame>>((resolve) => {
              waker = resolve;
            });
          },
        };
      },
      close() {
        writer.close();
        detach();
      },
    };
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.interruptWith(sessionId, { type: "user.interrupt" } as SessionEvent);
  }

  async exec(
    sessionId: string,
    body: { command: string; timeout_ms?: number },
  ): Promise<SessionExecResult> {
    const row = await this.deps.sql
      .prepare(`SELECT tenant_id FROM sessions WHERE id = ?`)
      .bind(sessionId)
      .first<{ tenant_id: string }>();
    if (!row) {
      return { exit_code: 1, output: "session not found", truncated: false };
    }
    const entry = await this.deps.registry.getOrCreate(sessionId, row.tenant_id);
    const timeoutMs = body.timeout_ms ?? 60_000;
    if (entry.sandbox.execWithStatus) {
      const r = await entry.sandbox.execWithStatus(body.command, timeoutMs);
      return { exit_code: r.exitCode, output: r.output, truncated: false };
    }
    // A sandbox that only has the text form: "exit=N\n<output>" or
    // "<output>\n[exit N]", and "[error: ...]" when it could not run it.
    const out = await entry.sandbox.exec(body.command, timeoutMs);
    const prefix = /^exit=(-?\d+|\?)\n([\s\S]*)$/.exec(out);
    if (prefix) {
      return {
        exit_code: prefix[1] === "?" ? 1 : parseInt(prefix[1], 10),
        output: prefix[2],
        truncated: false,
      };
    }
    if (/^\[error: [\s\S]*\]$/.test(out)) return { exit_code: 1, output: out, truncated: false };
    const suffix = /(?:^|\n)\[exit (?:(?:exit=)?(-?\d+)|signal=(\w+))\]\s*$/.exec(out);
    if (!suffix) return { exit_code: 0, output: out, truncated: false };
    const signal = suffix[2] as keyof typeof osConstants.signals | undefined;
    return {
      exit_code: signal ? 128 + (osConstants.signals[signal] ?? 0) : parseInt(suffix[1], 10),
      output: out.slice(0, suffix.index).replace(/\s+$/, ""),
      truncated: false,
    };
  }

  async getFullStatus(sessionId: string): Promise<SessionFullStatus | null> {
    // Node has no DO-side live state: status comes from the row, usage and
    // verdicts from the event log.
    const sess = await this.deps.sql
      .prepare(`SELECT status FROM sessions WHERE id = ?`)
      .bind(sessionId)
      .first<{ status: string }>();
    if (!sess) return null;
    const log = this.deps.newEventLog(sessionId);
    const events = await log.getEventsAsync();
    let input = 0;
    let output = 0;
    let spans = 0;
    for (const ev of events) {
      if (ev.type !== "span.model_request_end" && ev.type !== "span.compaction_summarize_end") continue;
      const u = (ev as { model_usage?: { input_tokens?: number; output_tokens?: number } }).model_usage;
      if (!u) continue;
      spans++;
      input += u.input_tokens ?? 0;
      output += u.output_tokens ?? 0;
    }
    // The SDK harnesses emit no model spans; their tokens are only in the
    // usage ledger.
    const usage = spans > 0
      ? { input_tokens: input, output_tokens: output }
      : (await this.deps.recordedUsage?.(sessionId)) ?? { input_tokens: 0, output_tokens: 0 };
    return {
      status: sess.status,
      usage,
      outcome_evaluations: outcomeVerdictsFromEvents(events) as SessionFullStatus["outcome_evaluations"],
    };
  }

  async readSandboxFile(
    sessionId: string,
    path: string,
  ): Promise<ArrayBuffer | null> {
    const row = await this.deps.sql
      .prepare(`SELECT tenant_id FROM sessions WHERE id = ?`)
      .bind(sessionId)
      .first<{ tenant_id: string }>();
    if (!row) return null;
    const entry = await this.deps.registry.getOrCreate(sessionId, row.tenant_id);
    if (!entry.sandbox.readFileBytes) return null;
    const bytes = await entry.sandbox.readFileBytes(path);
    return bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
  }

  async triggerDebugRecovery(
    sessionId: string,
    _token: string,
  ): Promise<{ status: number; body: string }> {
    // Node injects a synthetic session.error so the SSE consumer sees a
    // recovery probe land. Mirrors the package handler's previous inline
    // implementation.
    const last = await this.appendAndPublish(sessionId, {
      type: "session.error",
      error: "debug_recovery",
      message: "synthetic recovery event injected via __debug_recovery__",
    } as unknown as SessionEvent);
    return { status: 202, body: JSON.stringify({ injected: last }) };
  }

  async getTrajectory(
    session: SessionRecord,
    helpers: { fetchEnvironmentConfig: () => Promise<EnvironmentConfig | null> },
  ): Promise<unknown> {
    const log = this.deps.newEventLog(session.id);
    return buildTrajectory(session, {
      fetchAllEvents: async () => (await log.getEventsAsync()) as unknown as StoredEvent[],
      fetchFullStatus: async () => this.getFullStatus(session.id),
      fetchEnvironmentConfig: helpers.fetchEnvironmentConfig,
    });
  }

  async listThreads(sessionId: string): Promise<unknown> {
    const rows = await this.deps.sql
      .prepare(
        `SELECT DISTINCT COALESCE(session_thread_id, 'sthr_primary') AS id
           FROM session_events WHERE session_id = ?`,
      )
      .bind(sessionId)
      .all<{ id: string }>();
    return { data: (rows.results ?? []).map((r) => ({ id: r.id })) };
  }

  async getThread(
    sessionId: string,
    threadId: string,
  ): Promise<{ status: number; body: string }> {
    const r = await this.deps.sql
      .prepare(
        `SELECT 1 AS one FROM session_events
          WHERE session_id = ? AND COALESCE(session_thread_id, 'sthr_primary') = ? LIMIT 1`,
      )
      .bind(sessionId, threadId)
      .first<{ one: number }>();
    if (!r && threadId !== "sthr_primary") {
      return { status: 404, body: JSON.stringify({ error: "Thread not found" }) };
    }
    return { status: 200, body: JSON.stringify({ id: threadId }) };
  }

  async archiveThread(
    _sessionId: string,
    threadId: string,
  ): Promise<{ status: number; body: string }> {
    if (threadId === "sthr_primary") {
      return { status: 400, body: JSON.stringify({ error: "Cannot archive primary thread" }) };
    }
    // Node has no thread-row to flip; reflect the call back as 200 so
    // SDK callers can chain idempotently. Future SQL migration could
    // add a session_threads table for hard archive semantics.
    return { status: 200, body: JSON.stringify({ id: threadId, archived: true }) };
  }

  async getPending(
    sessionId: string,
    opts?: { rawSearch?: string },
  ): Promise<{ status: number; body: string }> {
    // AMA pending queue: queue inputs accepted but not yet promoted into
    // the event log (session_work_items rows in status='pending'). Same
    // response shape as the CF SessionDO GET /pending.
    const params = new URLSearchParams(opts?.rawSearch ?? "");
    const threadId = params.get("session_thread_id") ?? "sthr_primary";
    const includeCancelled = params.get("include_cancelled") === "true";
    const rows = this.deps.workQueue
      ? await this.deps.workQueue.listPending(sessionId, { includeCancelled })
      : [];
    const data = rows
      .filter((r) => r.session_thread_id === threadId)
      .map((r) => ({
        pending_seq: r.pending_seq,
        enqueued_at: r.enqueued_at,
        session_thread_id: r.session_thread_id,
        type: r.type,
        event_id: r.event_id,
        cancelled_at: r.cancelled_at,
        data: r.event,
      }));
    return {
      status: 200,
      body: JSON.stringify({ data, has_more: false }),
    };
  }

  async getLlmCallBody(
    _tenantId: string,
    _sessionId: string,
    _eventId: string,
  ): Promise<
    | { status: number; body: BodyInit; contentType: string; contentLength?: number }
    | { status: 404 | 500 | 501; body: string; contentType: "application/json" }
  > {
    // LLM-body persistence requires a blob store (R2 on CF). Single-host
    // Node has no equivalent today; return 501 with a clear remediation.
    return {
      status: 501,
      body: JSON.stringify({
        error: "LLM call body persistence is CF-only (requires FILES_BUCKET R2 binding)",
      }),
      contentType: "application/json",
    };
  }
}
