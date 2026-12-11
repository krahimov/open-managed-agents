/**
 * Translate ACP `session/update` notifications into OMA `SessionEvent`s, for
 * the main-node AcpHarness (acp-harness.ts). Ported from the CF-side
 * `apps/agent/src/harness/acp-translate.ts` (which reads the same updates
 * relayed by the CLI daemon); the boundary rules are the same:
 *
 * ACP streams agent_message_chunk / agent_thought_chunk per token, with no
 * explicit "message done" marker — a message closes when a different kind
 * of update arrives or the turn ends. For each closed message:
 *   - `broadcastStreamStart` once at the first chunk
 *   - `broadcastChunk` for every delta (broadcast-only, not persisted)
 *   - `agent.message` once with the final text (persisted)
 *   - `broadcastStreamEnd` once when it closes
 * Thinking has the same shape with the `*Thinking*` calls and `agent.thinking`.
 *
 * What differs from the CF port:
 *   - Input is the raw `SessionNotification` (`{ sessionId, update }`) the
 *     acp-runtime session yields; the daemon's `{ type: "session.event" }`
 *     wrapper is accepted too.
 *   - Bridged mode (`bridgedTools: true`, the only mode the harness uses):
 *     every tool the agent may run is an engine tool served over the
 *     loopback MCP bridge, and the BRIDGE logs each call (platform name,
 *     validated input, result) through `recordToolCall`. The agent's own
 *     `tool_call` / `tool_call_update` frames then only close the open
 *     message or thought; they are never logged a second time (Gemini's
 *     frames carry a display title, not the tool name or its input).
 *   - Every operation runs on one serial chain, because bridge calls arrive
 *     on the HTTP server while the prompt loop is still consuming updates.
 */

import { generateEventId } from "@open-managed-agents/shared";
import type { SessionEvent } from "@open-managed-agents/api-types";
import type { HarnessRuntime } from "@open-managed-agents/agent/harness/interface";

interface AcpSessionUpdate {
  sessionUpdate: string;
  content?: { type?: string; text?: string } | unknown[];
  toolCallId?: string;
  title?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  status?: string;
  kind?: string;
}

/** `{ sessionId, update }` as yielded by acp-runtime, or the CLI daemon's wrapper. */
export type AcpTranslatorInput =
  | { sessionId?: string; update?: AcpSessionUpdate }
  | { type?: string; event?: { sessionId?: string; update?: AcpSessionUpdate } };

type TranslatorRuntime = Pick<
  HarnessRuntime,
  | "broadcast"
  | "broadcastStreamStart"
  | "broadcastChunk"
  | "broadcastStreamEnd"
  | "broadcastThinkingStart"
  | "broadcastThinkingChunk"
  | "broadcastThinkingEnd"
>;

export interface AcpTranslatorOptions {
  /** Tools are bridged engine tools logged by the bridge (see file header). */
  bridgedTools?: boolean;
}

/**
 * Per-turn streaming translator. Call `consume(update)` for every update the
 * turn yields, `recordToolCall` from the bridge, and `flush()` at turn end.
 */
export class AcpTranslator {
  #runtime: TranslatorRuntime;
  #bridged: boolean;
  #activeMessage: { id: string; text: string } | null = null;
  #activeThinking: { id: string; text: string } | null = null;
  /** Mirror mode only: tool calls seen but not yet logged, by toolCallId. */
  #pendingToolUses = new Map<string, { name: string; input: Record<string, unknown> }>();
  #emittedToolUses = new Set<string>();
  #chain: Promise<void> = Promise.resolve();
  /** Visible text of the turn, for callers that need it (e.g. a refusal note). */
  #text = "";

  constructor(runtime: TranslatorRuntime, opts: AcpTranslatorOptions = {}) {
    this.#runtime = runtime;
    this.#bridged = opts.bridgedTools === true;
  }

  /** Everything the agent said this turn (message chunks, in order). */
  get text(): string {
    return this.#text;
  }

  /** Resolves once every queued operation has run. */
  idle(): Promise<void> {
    return this.#chain;
  }

  /** Process one update. */
  consume(msg: AcpTranslatorInput): Promise<void> {
    const upd =
      (msg as { update?: AcpSessionUpdate }).update ??
      ((msg as { type?: string }).type === "session.event"
        ? (msg as { event?: { update?: AcpSessionUpdate } }).event?.update
        : undefined);
    if (!upd || typeof upd.sessionUpdate !== "string") return this.#chain;
    return this.#enqueue(() => this.#consume(upd));
  }

  /**
   * The bridge ran (or is about to run) a call: close what the agent was
   * saying, log the tool use, then — once `result` settles — its result.
   * `events` builds the platform-shaped events (DefaultHarness's
   * toolCallEvents / toolResultEvents) so the log reads the same on every
   * engine. `write` is the durable path (runtime.persist) when there is one.
   */
  recordToolUse(write: (e: SessionEvent) => Promise<void> | void, events: SessionEvent[]): Promise<void> {
    return this.#enqueue(async () => {
      await this.#flushAllPendingToolUses();
      await this.#closeMessage();
      await this.#closeThinking();
      for (const e of events) await write(e);
    });
  }

  /** Log a bridged call's result events (after recordToolUse). */
  recordToolResult(write: (e: SessionEvent) => Promise<void> | void, events: SessionEvent[]): Promise<void> {
    return this.#enqueue(async () => {
      for (const e of events) await write(e);
    });
  }

  /** Close any open message/thinking + buffered tool uses at the turn boundary. */
  flush(reason: "completed" | "aborted" = "completed"): Promise<void> {
    return this.#enqueue(async () => {
      if (reason === "aborted") {
        if (this.#activeMessage) {
          const m = this.#activeMessage;
          this.#activeMessage = null;
          await this.#runtime.broadcastStreamEnd(m.id, "aborted");
          // What was said before the stop stays in the log.
          if (m.text.trim()) this.#emitMessage(m);
        }
        if (this.#activeThinking) {
          await this.#runtime.broadcastThinkingEnd(this.#activeThinking.id, "aborted");
          this.#activeThinking = null;
        }
        this.#pendingToolUses.clear();
        return;
      }
      await this.#flushAllPendingToolUses();
      await this.#closeMessage();
      await this.#closeThinking();
    });
  }

  #enqueue(op: () => Promise<void>): Promise<void> {
    const next = this.#chain.then(op, op);
    // Keep the chain alive after a failed op; the caller still sees the error.
    this.#chain = next.catch(() => {});
    return next;
  }

  async #consume(upd: AcpSessionUpdate): Promise<void> {
    const chunkText = (): string => {
      const c = upd.content as { type?: string; text?: string } | undefined;
      return c && !Array.isArray(c) && c.type === "text" && typeof c.text === "string" ? c.text : "";
    };
    switch (upd.sessionUpdate) {
      case "agent_message_chunk":
        await this.#flushAllPendingToolUses();
        await this.#onTextChunk(chunkText());
        break;
      case "agent_thought_chunk":
        await this.#flushAllPendingToolUses();
        await this.#onThinkingChunk(chunkText());
        break;
      case "tool_call":
        // A new tool call closes whatever the agent was saying.
        await this.#closeMessage();
        await this.#closeThinking();
        if (!this.#bridged) this.#bufferToolUse(upd);
        break;
      case "tool_call_update":
        if (this.#bridged) {
          await this.#closeMessage();
          await this.#closeThinking();
          break;
        }
        if (upd.status && upd.status !== "in_progress" && upd.status !== "pending") {
          if (upd.toolCallId) await this.#flushPendingToolUse(upd.toolCallId);
          this.#emitMirroredResult(upd);
        } else {
          this.#mergeIntoPendingToolUse(upd);
        }
        break;
      // Echo of the user's own message (and session/load replay): never logged.
      case "user_message_chunk":
      // Telemetry without an OMA event yet; usage_update is read off the
      // session (lastUsage) by the harness.
      case "plan":
      case "plan_update":
      case "plan_removed":
      case "available_commands_update":
      case "current_mode_update":
      case "config_option_update":
      case "session_info_update":
      case "usage_update":
      default:
        break;
    }
  }

  async #onTextChunk(delta: string): Promise<void> {
    if (!delta) return;
    if (this.#activeThinking) await this.#closeThinking();
    if (!this.#activeMessage) {
      const id = generateEventId();
      this.#activeMessage = { id, text: "" };
      await this.#runtime.broadcastStreamStart(id);
    }
    this.#activeMessage.text += delta;
    this.#text += delta;
    await this.#runtime.broadcastChunk(this.#activeMessage.id, delta);
  }

  async #onThinkingChunk(delta: string): Promise<void> {
    if (!delta) return;
    if (this.#activeMessage) await this.#closeMessage();
    if (!this.#activeThinking) {
      const id = generateEventId();
      this.#activeThinking = { id, text: "" };
      await this.#runtime.broadcastThinkingStart(id);
    }
    this.#activeThinking.text += delta;
    await this.#runtime.broadcastThinkingChunk(this.#activeThinking.id, delta);
  }

  #emitMessage(m: { id: string; text: string }): void {
    this.#runtime.broadcast({
      type: "agent.message",
      message_id: m.id,
      content: [{ type: "text", text: m.text.replace(/\s+$/, "") }],
    } as SessionEvent);
  }

  async #closeMessage(): Promise<void> {
    const m = this.#activeMessage;
    if (!m) return;
    this.#activeMessage = null;
    await this.#runtime.broadcastStreamEnd(m.id, "completed");
    if (m.text.trim()) this.#emitMessage(m);
  }

  async #closeThinking(): Promise<void> {
    const t = this.#activeThinking;
    if (!t) return;
    this.#activeThinking = null;
    await this.#runtime.broadcastThinkingEnd(t.id, "completed");
    if (t.text.trim()) {
      this.#runtime.broadcast({
        type: "agent.thinking",
        thinking_id: t.id,
        text: t.text.replace(/\s+$/, ""),
      } as unknown as SessionEvent);
    }
  }

  // ── Mirror mode (agent-run tools): the CF translator's dedup rules ──

  #bufferToolUse(upd: AcpSessionUpdate): void {
    if (!upd.toolCallId) {
      this.#runtime.broadcast({
        type: "agent.tool_use",
        id: generateEventId(),
        name: upd.title ?? upd.kind ?? "tool",
        input: (upd.rawInput as Record<string, unknown>) ?? {},
      } as SessionEvent);
      return;
    }
    if (this.#emittedToolUses.has(upd.toolCallId)) return;
    this.#pendingToolUses.set(upd.toolCallId, this.#mergeFrames(this.#pendingToolUses.get(upd.toolCallId), upd));
  }

  #mergeIntoPendingToolUse(upd: AcpSessionUpdate): void {
    if (!upd.toolCallId || this.#emittedToolUses.has(upd.toolCallId)) return;
    this.#pendingToolUses.set(upd.toolCallId, this.#mergeFrames(this.#pendingToolUses.get(upd.toolCallId), upd));
  }

  #mergeFrames(
    existing: { name: string; input: Record<string, unknown> } | undefined,
    upd: AcpSessionUpdate,
  ): { name: string; input: Record<string, unknown> } {
    const incomingInput =
      upd.rawInput && typeof upd.rawInput === "object" && !Array.isArray(upd.rawInput)
        ? (upd.rawInput as Record<string, unknown>)
        : {};
    const incomingName = upd.title ?? upd.kind ?? "";
    const richer = (a: string, b: string): string => (!a ? b : !b ? a : b.length > a.length ? b : a);
    return {
      input: Object.keys(incomingInput).length > 0 ? incomingInput : (existing?.input ?? {}),
      name: existing ? richer(existing.name, incomingName) : incomingName || "tool",
    };
  }

  async #flushPendingToolUse(id: string): Promise<void> {
    const pending = this.#pendingToolUses.get(id);
    if (!pending) return;
    this.#pendingToolUses.delete(id);
    this.#emittedToolUses.add(id);
    this.#runtime.broadcast({ type: "agent.tool_use", id, name: pending.name, input: pending.input } as SessionEvent);
  }

  async #flushAllPendingToolUses(): Promise<void> {
    for (const id of Array.from(this.#pendingToolUses.keys())) await this.#flushPendingToolUse(id);
  }

  #emitMirroredResult(upd: AcpSessionUpdate): void {
    if (!upd.toolCallId) return;
    const out = upd.rawOutput;
    const text =
      typeof out === "string" ? out : out == null ? `(status: ${upd.status ?? "unknown"})` : JSON.stringify(out);
    this.#runtime.broadcast({ type: "agent.tool_result", tool_use_id: upd.toolCallId, content: text } as SessionEvent);
  }
}
