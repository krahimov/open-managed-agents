// Slack reply bridge — guaranteed delivery for Slack-originated turns.
//
// The signal-protocol prompt instructs agents to post replies through the
// Slack MCP tools, and strong models usually comply — but "usually" is not
// a delivery guarantee (observed live: gpt-5.5 created the requested
// ambient rule, then wrote its confirmation as a plain agent.message that
// no human ever saw). This bridge closes the loop: after a harness turn
// whose triggering user.message carries Slack metadata, if the agent did
// NOT post to Slack itself, the platform mirrors the agent's final
// message into the originating channel/thread using the installation's
// bot token.
//
// Best-effort by design: every failure is logged and swallowed — a Slack
// outage or revoked token must never fail the turn itself.

import type { SqlClient } from "@open-managed-agents/sql-client";
import {
  CALL_MCP_TOOL_NAME,
  parseMcpToolName,
  type UserMessageEvent,
} from "@open-managed-agents/shared";
import { getLogger } from "@open-managed-agents/observability";

const log = getLogger("slack-reply-bridge");

/** Slack caps chat.postMessage text ~4k chars; leave headroom. */
const MAX_SLACK_TEXT = 3900;

interface SlackTriggerMeta {
  channelId?: string;
  threadTs?: string;
  eventTs?: string;
  userId?: string;
  signalKind?: string;
}

interface TurnEvent {
  type: string;
  payload: Record<string, unknown>;
}

/** Signals the agent is told to answer with silence (SLACK_SIGNAL_PROTOCOL_PROMPT
 *  in packages/slack): any Slack tool use keeps its closing text private. */
const SILENT_SIGNALS = new Set(["channel_scan_armed", "reaction_on_bot_message", "session_closed"]);

export interface SlackReplyBridgeDeps {
  sql: SqlClient;
  /** WebCryptoAesGcm(platformRootSecret, "integrations.tokens").decrypt */
  decryptToken(cipher: string): Promise<string>;
  fetchImpl?: typeof fetch;
}

export class NodeSlackReplyBridge {
  constructor(private readonly deps: SlackReplyBridgeDeps) {}

  /**
   * Mirror the turn's final agent.message to Slack when the agent didn't
   * post there natively. Call after runHarnessTurn completes for the
   * triggering event. No-op (single property read) for non-Slack turns.
   */
  async mirrorTurnReply(input: {
    tenantId: string;
    sessionId: string;
    triggerEvent: UserMessageEvent;
  }): Promise<void> {
    const slack = (input.triggerEvent.metadata as { slack?: SlackTriggerMeta } | undefined)
      ?.slack;
    if (!slack?.channelId) return;

    try {
      // Events of THIS turn = everything after the last user.message (the
      // work queue serializes turns per session, so the last user.message
      // is the trigger that just ran).
      const trigger = await this.deps.sql
        .prepare(
          `SELECT seq FROM session_events
           WHERE session_id = ? AND type = 'user.message'
           ORDER BY seq DESC LIMIT 1`,
        )
        .bind(input.sessionId)
        .first<{ seq: number }>();
      if (!trigger) return;

      const r = await this.deps.sql
        .prepare(
          `SELECT type, data FROM session_events
           WHERE session_id = ? AND seq > ?
           ORDER BY seq ASC`,
        )
        .bind(input.sessionId, trigger.seq)
        .all<{ type: string; data: string | Record<string, unknown> }>();
      const events = (r.results ?? []).map((e) => ({
        type: e.type,
        payload: (typeof e.data === "string" ? safeParse(e.data) : e.data) ?? {},
      }));

      // Agent already answered here through a Slack MCP tool? Then don't double-post.
      if (answeredNatively(events, slack)) return;

      const lastMessage = [...events]
        .reverse()
        .find((e) => e.type === "agent.message");
      if (!lastMessage) return;
      const content = (lastMessage.payload as { content?: Array<{ text?: string }> }).content;
      const text = Array.isArray(content)
        ? content.map((c) => c?.text ?? "").join("").trim()
        : "";
      if (!text) return;

      // Bot token via the session's thread binding → publication → installation.
      const tokenRow = await this.deps.sql
        .prepare(
          `SELECT si.access_token_cipher AS cipher
             FROM slack_thread_sessions ts
             JOIN slack_publications sp ON sp.id = ts.publication_id
             JOIN slack_installations si ON si.id = sp.installation_id
            WHERE ts.session_id = ? AND ts.tenant_id = ?
            LIMIT 1`,
        )
        .bind(input.sessionId, input.tenantId)
        .first<{ cipher: string | null }>();
      if (!tokenRow?.cipher) {
        log.warn(
          { op: "slack_reply_bridge.no_token", session_id: input.sessionId },
          "slack-bound session has no installation bot token",
        );
        return;
      }
      const token = await this.deps.decryptToken(tokenRow.cipher);

      const doFetch = this.deps.fetchImpl ?? fetch;
      const res = await doFetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          channel: slack.channelId,
          ...(slack.threadTs ? { thread_ts: slack.threadTs } : {}),
          text: text.length > MAX_SLACK_TEXT ? `${text.slice(0, MAX_SLACK_TEXT)}…` : text,
          unfurl_links: false,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (body.ok) {
        log.info(
          { op: "slack_reply_bridge.mirrored", session_id: input.sessionId, channel: slack.channelId },
          "mirrored agent reply to slack",
        );
      } else {
        log.warn(
          { op: "slack_reply_bridge.post_failed", session_id: input.sessionId, error: body.error ?? res.status },
          "slack mirror post failed",
        );
      }
    } catch (err) {
      log.warn(
        { err, op: "slack_reply_bridge.failed", session_id: input.sessionId },
        "slack reply bridge failed",
      );
    }
  }
}

function safeParse(s: string): Record<string, unknown> | null {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Whether the agent answered the triggering conversation itself. A call whose
 *  outcome or destination is unknown counts as an answer: a second copy of a
 *  reply is worse than relying on the agent's own post. */
function answeredNatively(events: TurnEvent[], slack: SlackTriggerMeta): boolean {
  const results = new Map<string, Record<string, unknown>>();
  for (const { type, payload } of events) {
    if (type === "agent.mcp_tool_result") results.set(String(payload.mcp_tool_use_id), payload);
    if (type === "agent.tool_result") results.set(String(payload.tool_use_id), payload);
  }
  return events.some(({ type, payload }) => {
    if (type !== "agent.mcp_tool_use" && type !== "agent.tool_use") return false;
    let name = String(payload.name ?? "");
    let input = asObject(payload.input);
    if (name === CALL_MCP_TOOL_NAME) {
      name = String(input.name ?? "");
      input = asObject(input.arguments);
    } else if (type === "agent.tool_use") {
      return false;
    }
    if (!/slack/i.test(name)) return false;
    if (slack.signalKind && SILENT_SIGNALS.has(slack.signalKind)) return true;
    return (
      isPostingTool(parseMcpToolName(name)?.tool ?? name) &&
      !isElsewhere(input, slack) &&
      !knownToHaveFailed(results.get(String(payload.id)))
    );
  });
}

function isPostingTool(tool: string): boolean {
  const words = new Set(
    tool.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z]+/),
  );
  const any = (...list: string[]) => list.some((w) => words.has(w));
  return (
    any("post", "send", "reply", "chat", "message") &&
    !any("search", "read", "get", "list", "draft", "schedule", "scheduled", "delete", "history", "permalink")
  );
}

/** True only when the call names a different conversation; a channel given by
 *  name, or not at all, cannot be told apart. */
function isElsewhere(input: Record<string, unknown>, slack: SlackTriggerMeta): boolean {
  const channel = String(input.channel_id ?? input.channel ?? "");
  if (/^[CDGUW][A-Z0-9]+$/.test(channel) && channel !== slack.channelId) {
    // Posting to a person lands in their direct message with the bot.
    return !(slack.channelId?.startsWith("D") && channel === slack.userId);
  }
  const thread = input.thread_ts;
  return Boolean(thread && slack.threadTs && thread !== slack.threadTs && thread !== slack.eventTs);
}

function knownToHaveFailed(result: Record<string, unknown> | undefined): boolean {
  if (!result) return false;
  const text = Array.isArray(result.content)
    ? result.content.map((b) => String((b as { text?: unknown } | null)?.text ?? "")).join("")
    : String(result.content ?? "");
  const body = safeParse(text);
  if (body && typeof body === "object" && "ok" in body) return body.ok === false;
  const failed =
    result.is_error === true ||
    /^\s*(\w*error\b|denied:|unknown deferred tool|invalid arguments for|tool "[^"]*" (failed:|requires user approval))/i.test(text);
  // Slack may have taken the message before the connection or process died.
  return failed && !/may have taken effect|tim(ed|e)[ -]?out|abort|terminated|socket|econnreset|fetch failed/i.test(text);
}

function asObject(value: unknown): Record<string, unknown> {
  const v = typeof value === "string" ? safeParse(value) : value;
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}
