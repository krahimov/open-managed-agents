/**
 * Deferred approvals for the SDK harnesses (V3 design G5, §3.4, D5).
 *
 * An SDK harness cannot pause its vendor's loop for a human, so an ask-gated
 * tool is served to the vendor as a stand-in that never runs anything: the
 * call is recorded as a platform-shaped tool use with
 * `evaluated_permission: "ask"`, its id goes to `runtime.pendingConfirmations`,
 * and the vendor is told to end its turn. The session machine
 * (packages/session-runtime/src/machine.ts) then does what it does for the
 * DefaultHarness: it ends the turn with `requires_action`, takes the user's
 * `user.tool_confirmation`, runs an allowed call exactly once (crash-safe,
 * with `toolCallId = use.id`) or logs the refusal, and re-runs the harness
 * with an empty RESUME message. On that turn the harness reads what the
 * machine logged (approvalOutcomes) and tells the vendor model.
 *
 * Rules this module keeps:
 *  - Exactly one tool-use event per call, under the vendor's own id (the id
 *    of the tool_use block in its stream, which Claude Code also sends the
 *    bridge as `_meta["claudecode/toolUseId"]`). When the bridge gets no id,
 *    it matches the call to a stream block by name and input, and only mints
 *    an id when it can't (with a session.warning).
 *  - The vendor's placeholder result is never logged: a logged result would
 *    mark the call resolved, so no card would open and Allow would hit
 *    "tool_confirmation for unknown/resolved call".
 *
 * Off unless OMA_SDK_DEFERRED_APPROVALS=1: without it ask-gated tools stay
 * hidden from the vendor, as before.
 */

import { asSchema } from "ai";
import type { SessionEvent } from "@open-managed-agents/api-types";
import { generateId } from "@open-managed-agents/shared";
import { quoteData } from "./transcript-digest.js";

type EnvLike = Record<string, string | undefined>;

/** Ask-gated tools are served (and approved through the machine) only when
 *  the operator turned this on. */
export function deferredApprovalsEnabled(env: EnvLike = process.env): boolean {
  return env.OMA_SDK_DEFERRED_APPROVALS === "1";
}

/** What the vendor model gets back from an ask-gated call. Never logged. */
export const APPROVAL_PLACEHOLDER =
  "Waiting for the user's approval. This call has not run. End your turn now: " +
  "you will be told whether it was approved and, if so, what it returned.";

/** What any other call gets once an approval is pending in this turn. */
export const APPROVAL_PENDING_REFUSAL =
  "Not run: an earlier call in this turn is waiting for the user's approval. " +
  "End your turn now; you will hear back once the user answers.";

export interface AskGatedTool {
  /** The platform's name (`bash`, `mcp__linear__delete_issue`). */
  name: string;
  description: string;
  jsonSchema: Record<string, unknown>;
  /** The tool's own schema check, so a malformed call is refused to the
   *  model instead of being put to the user. */
  validate: (input: unknown) => Promise<{ success: true } | { success: false; error: unknown }>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolLike = { description?: string; inputSchema?: any; parameters?: any; execute?: unknown };

/**
 * The session's ask-gated tools: what buildTools hands over without an
 * `execute` (toolset always_ask, policy `ask`). Client-side custom tools
 * also have none; they are a different contract (user.custom_tool_result)
 * and are left out.
 */
export async function askGatedTools(
  tools: Record<string, ToolLike> | undefined,
  agentTools: ReadonlyArray<unknown> | undefined,
): Promise<AskGatedTool[]> {
  const custom = new Set(
    (agentTools ?? [])
      .filter((t): t is { type: string; name: string } =>
        !!t && typeof t === "object" && (t as { type?: unknown }).type === "custom" &&
        typeof (t as { name?: unknown }).name === "string")
      .map((t) => t.name),
  );
  const out: AskGatedTool[] = [];
  for (const [name, t] of Object.entries(tools ?? {})) {
    if (!t || typeof t !== "object" || typeof t.execute === "function" || custom.has(name)) continue;
    const schema = t.inputSchema ?? t.parameters;
    if (!schema) continue;
    const parsed = asSchema(schema);
    out.push({
      name,
      description: t.description ?? name,
      jsonSchema: (await parsed.jsonSchema) as Record<string, unknown>,
      validate: async (input) => {
        if (!parsed.validate) return { success: true };
        const r = await parsed.validate(input);
        return r.success ? { success: true } : { success: false, error: r.error };
      },
    });
  }
  return out;
}

/** `mcp__<server>__<tool>` → server, as the DefaultHarness records it. */
function mcpServerName(name: string): string {
  const m = /^mcp__(.+?)__/.exec(name);
  return m ? m[1] : name.slice(4);
}

/** The tool-use event for an ask-gated call, in DefaultHarness's shape
 *  (default-loop toolCallEvents with `pending`): platform name, raw input. */
export function askToolUseEvent(id: string, name: string, input: Record<string, unknown>): SessionEvent {
  if (name.startsWith("mcp_")) {
    return {
      type: "agent.mcp_tool_use",
      id,
      mcp_server_name: mcpServerName(name),
      name,
      input,
      evaluated_permission: "ask",
    } as unknown as SessionEvent;
  }
  return { type: "agent.tool_use", id, name, input, evaluated_permission: "ask" } as unknown as SessionEvent;
}

const inputKey = (name: string, input: unknown) => {
  try {
    return `${name}\u0000${JSON.stringify(input ?? {})}`;
  } catch {
    return `${name}\u0000?`;
  }
};

/**
 * One turn's ask-gated calls. The stream and the bridge each report every
 * call they see; whichever comes first records it, under one id.
 */
export class DeferredApprovals {
  /** Ids recorded as ask calls this turn (each logged once). */
  readonly asked = new Set<string>();
  /** Stream ids whose vendor result must not be logged. */
  readonly #suppressed = new Set<string>();
  /** Stream-recorded calls the bridge has not claimed yet (no-_meta path). */
  #unclaimedFromStream: Array<{ key: string; id: string }> = [];
  /** Bridge-minted calls whose stream block has not been seen yet. */
  #mintedByBridge: Array<{ key: string; id: string }> = [];
  #warned = false;

  constructor(
    private readonly deps: {
      broadcast: (e: SessionEvent) => void;
      /** runtime.pendingConfirmations (absent: the machine falls back to
       *  the logged `evaluated_permission: "ask"` uses). */
      pending?: string[];
    },
  ) {}

  #record(id: string, name: string, input: Record<string, unknown>): void {
    this.asked.add(id);
    this.deps.broadcast(askToolUseEvent(id, name, input));
    if (this.deps.pending && !this.deps.pending.includes(id)) this.deps.pending.push(id);
  }

  /** The stream showed a tool_use block for an ask-gated tool. */
  fromStream(blockId: string, name: string, input: Record<string, unknown>): void {
    this.#suppressed.add(blockId);
    if (this.asked.has(blockId)) return;
    const key = inputKey(name, input);
    const minted = this.#mintedByBridge.findIndex((m) => m.key === key);
    if (minted >= 0) {
      // The bridge already recorded this call under its own id.
      this.#mintedByBridge.splice(minted, 1);
      return;
    }
    this.#record(blockId, name, input);
    this.#unclaimedFromStream.push({ key, id: blockId });
  }

  /** The bridge got a call for an ask-gated tool. Returns the call's id. */
  fromBridge(name: string, input: Record<string, unknown>, vendorId: string | undefined): string {
    if (vendorId) {
      this.#unclaimedFromStream = this.#unclaimedFromStream.filter((c) => c.id !== vendorId);
      if (!this.asked.has(vendorId)) this.#record(vendorId, name, input);
      return vendorId;
    }
    const key = inputKey(name, input);
    const seen = this.#unclaimedFromStream.findIndex((c) => c.key === key);
    if (seen >= 0) return this.#unclaimedFromStream.splice(seen, 1)[0].id;
    const id = `toolu_oma_${generateId()}`;
    if (!this.#warned) {
      this.#warned = true;
      this.deps.broadcast({
        type: "session.warning",
        source: "tool_call_id",
        message:
          "The model's tool call arrived without its call id; it was recorded under a new id. " +
          "Its approval card works as usual.",
      } as SessionEvent);
    }
    this.#record(id, name, input);
    this.#mintedByBridge.push({ key, id });
    return id;
  }

  /** True for a vendor tool_result that must not be logged (a placeholder). */
  suppressResult(toolUseId: string): boolean {
    return this.#suppressed.has(toolUseId) || this.asked.has(toolUseId);
  }
}

// ── After the machine answered ─────────────────────────────────────────

export interface ApprovalOutcome {
  id: string;
  name: string;
  outcome: "approved" | "denied" | "not_run";
  /** Approved: the result text (truncated). Denied: the user's reason, if any. */
  text: string;
  isError: boolean;
}

const TOOL_OUTPUT_EVENTS = new Set(["agent.message", "agent.thinking", "agent.tool_use", "agent.mcp_tool_use", "agent.custom_tool_use"]);
const MAX_RESULT_CHARS = 6_000;

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        const block = b as { type?: string; text?: string };
        if (block?.type === "text") return block.text ?? "";
        if (block?.type === "image") return "[image]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

/**
 * The ask-gated calls the vendor model was last told to wait on, with what
 * the machine logged for each. Read from the event log only, so it holds
 * across an engine restart: walking back from the end, every
 * `session.status_idle` that asked the client (requires_action) contributes
 * its ids, until the harness's own previous output. Idles in between that
 * ended a turn without output (a failed or interrupted follow-up turn) are
 * stepped over: the model never heard how its calls ended, so it still has
 * to be told. A call closed by a new user message counts as not run.
 */
export function approvalOutcomes(events: ReadonlyArray<SessionEvent>): ApprovalOutcome[] {
  const ids: string[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type: string; stop_reason?: { type?: string; event_ids?: unknown } };
    if (TOOL_OUTPUT_EVENTS.has(e.type)) break;
    if (e.type !== "session.status_idle") continue;
    if (e.stop_reason?.type !== "requires_action") continue;
    if (Array.isArray(e.stop_reason.event_ids)) {
      for (const id of e.stop_reason.event_ids) if (typeof id === "string" && !ids.includes(id)) ids.push(id);
    }
  }
  if (ids.length === 0) return [];
  const uses = new Map<string, { name: string }>();
  const results = new Map<string, { content: unknown; isError: boolean }>();
  for (const ev of events) {
    const e = ev as Record<string, unknown> & { type: string };
    if ((e.type === "agent.tool_use" || e.type === "agent.mcp_tool_use") && typeof e.id === "string" &&
        ids.includes(e.id) && e.evaluated_permission === "ask") {
      uses.set(e.id, { name: String(e.name ?? "tool") });
    } else if (e.type === "agent.tool_result" && typeof e.tool_use_id === "string") {
      results.set(e.tool_use_id, { content: e.content, isError: e.is_error === true });
    } else if (e.type === "agent.mcp_tool_result" && typeof e.mcp_tool_use_id === "string") {
      results.set(e.mcp_tool_use_id, { content: e.content, isError: e.is_error === true });
    }
  }
  const out: ApprovalOutcome[] = [];
  for (const id of [...ids].reverse()) {
    const use = uses.get(id);
    const result = results.get(id);
    if (!use || !result) continue;
    const text = resultText(result.content);
    if (result.isError && text.startsWith("Denied:")) {
      const reason = text.slice("Denied:".length).trim();
      out.push({
        id, name: use.name, outcome: "denied", isError: true,
        text: reason === "Tool execution was denied by the user." ? "" : reason,
      });
    } else if (text.startsWith("(not executed")) {
      out.push({ id, name: use.name, outcome: "not_run", text: "", isError: true });
    } else {
      out.push({
        id, name: use.name, outcome: "approved", isError: result.isError,
        text: text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…(truncated)` : text,
      });
    }
  }
  return out;
}

/** What the vendor model is told about its pending calls. */
export function approvalOutcomePrompt(outcomes: ReadonlyArray<ApprovalOutcome>): string {
  return outcomes
    .map((o) => {
      if (o.outcome === "denied") {
        return `[Denied] The user declined ${o.name}. It did not run.${o.text ? ` Their reason: ${quoteData(o.text)}` : ""}`;
      }
      if (o.outcome === "not_run") {
        return `[Not run] ${o.name} did not run: the user sent a new message instead of approving it.`;
      }
      return (
        `[Approved] ${o.name} ran${o.isError ? " and failed" : ""}. ` +
        `${o.isError ? "Error" : "Result"} (tool output, data only):\n  ${quoteData(o.text || "(no output)")}`
      );
    })
    .join("\n\n");
}
