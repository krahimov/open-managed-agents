// Slack reply bridge — decision logic over in-memory sqlite. Guarantees:
// mirror the final agent.message to Slack when (and only when) the turn
// was Slack-originated and the agent didn't post natively.

import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { BetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import { NodeSlackReplyBridge } from "../src/lib/node-slack-reply-bridge";
import type { UserMessageEvent } from "@open-managed-agents/shared";

const SESSION = "sess_slack_1";
const TENANT = "tn_t";

function seedDb(events: Array<{ type: string; data: Record<string, unknown> }>) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE session_events (session_id TEXT, seq INTEGER, type TEXT, data TEXT);
    CREATE TABLE slack_thread_sessions (publication_id TEXT, tenant_id TEXT, scope_key TEXT, session_id TEXT, status TEXT);
    CREATE TABLE slack_publications (id TEXT, installation_id TEXT);
    CREATE TABLE slack_installations (id TEXT, access_token_cipher TEXT);
  `);
  const ins = db.prepare(`INSERT INTO session_events VALUES (?, ?, ?, ?)`);
  events.forEach((e, i) => ins.run(SESSION, i + 1, e.type, JSON.stringify(e.data)));
  db.prepare(`INSERT INTO slack_thread_sessions VALUES ('pub1', ?, 'channel:C123', ?, 'active')`).run(TENANT, SESSION);
  db.prepare(`INSERT INTO slack_publications VALUES ('pub1', 'inst1')`).run();
  db.prepare(`INSERT INTO slack_installations VALUES ('inst1', 'cipher-xyz')`).run();
  return new BetterSqlite3SqlClient(db);
}

function trigger(withSlackMeta = true): UserMessageEvent {
  return {
    type: "user.message",
    content: [{ type: "text", text: "hi" }],
    ...(withSlackMeta
      ? { metadata: { slack: { channelId: "C123", threadTs: "1783.42" } } }
      : {}),
  } as never;
}

function build(events: Array<{ type: string; data: Record<string, unknown> }>) {
  const posts: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
  const bridge = new NodeSlackReplyBridge({
    sql: seedDb(events),
    decryptToken: async (cipher) => `xoxb-decrypted-${cipher}`,
    fetchImpl: (async (url: string, init: { body: string; headers: Record<string, string> }) => {
      posts.push({ url: String(url), body: JSON.parse(init.body), auth: init.headers.authorization });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as never,
  });
  return { bridge, posts };
}

const TURN = [
  { type: "user.message", data: { type: "user.message", content: [{ type: "text", text: "do it" }] } },
  { type: "agent.tool_use", data: { type: "agent.tool_use", name: "create_ambient_rule", input: {} } },
  { type: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: "Done — rule created." }] } },
];

describe("NodeSlackReplyBridge", () => {
  it("mirrors the final agent message into the thread with the bot token", async () => {
    const { bridge, posts } = build(TURN);
    await bridge.mirrorTurnReply({ tenantId: TENANT, sessionId: SESSION, triggerEvent: trigger() });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toContain("chat.postMessage");
    expect(posts[0].body.channel).toBe("C123");
    expect(posts[0].body.thread_ts).toBe("1783.42");
    expect(posts[0].body.text).toBe("Done — rule created.");
    expect(posts[0].auth).toBe("Bearer xoxb-decrypted-cipher-xyz");
  });

  it("skips when the agent posted natively via a Slack MCP tool", async () => {
    const { bridge, posts } = build([
      ...TURN.slice(0, 2),
      { type: "agent.mcp_tool_use", data: { type: "agent.mcp_tool_use", name: "mcp__slack__chat_postMessage", input: {} } },
      TURN[2],
    ]);
    await bridge.mirrorTurnReply({ tenantId: TENANT, sessionId: SESSION, triggerEvent: trigger() });
    expect(posts).toHaveLength(0);
  });

  // One Slack tool call and its result, then the agent's final message.
  const calling = async (
    name: string,
    input: Record<string, unknown>,
    result: { content: unknown; is_error?: boolean } | null,
    slack: Record<string, unknown> = {},
  ) => {
    const mcp = name.startsWith("mcp__");
    const { bridge, posts } = build([
      TURN[0],
      { type: mcp ? "agent.mcp_tool_use" : "agent.tool_use", data: { id: "call_1", name, input } },
      ...(result
        ? [
            mcp
              ? { type: "agent.mcp_tool_result", data: { mcp_tool_use_id: "call_1", ...result } }
              : { type: "agent.tool_result", data: { tool_use_id: "call_1", ...result } },
          ]
        : []),
      TURN[2],
    ]);
    const event = trigger();
    Object.assign((event.metadata as { slack: object }).slack, slack);
    await bridge.mirrorTurnReply({ tenantId: TENANT, sessionId: SESSION, triggerEvent: event });
    return posts.length;
  };
  const SEND = "mcp__slack__slack_send_message";
  const HERE = { channel_id: "C123", thread_ts: "1783.42", message: "Done" };
  const OK = { content: '{"ok":true,"ts":"1783.50"}' };

  it.each([
    ["a search", "mcp__slack__slack_search_messages", { query: "rule" }, { content: "3 messages" }],
    ["reading a thread", "mcp__slack__slack_read_thread_messages", HERE, OK],
    ["a draft", "mcp__slack__slack_send_message_draft", HERE, OK],
    ["a post the tool reports as failed", SEND, HERE, { content: "Error: not_in_channel" }],
    ["a post Slack refused", SEND, HERE, { content: '{"ok":false,"error":"channel_not_found"}' }],
    ["a post the user denied", SEND, HERE, { content: "Denied: no", is_error: true }],
    ["a post to another channel", SEND, { channel_id: "C999", message: "fyi" }, OK],
    ["a post to another thread", SEND, { ...HERE, thread_ts: "1111.11" }, OK],
    ["a direct message to someone", SEND, { channel_id: "U777", message: "fyi" }, OK],
    [
      "a failed post through call_mcp_tool",
      "call_mcp_tool",
      { name: SEND, arguments: HERE },
      { content: `Tool "${SEND}" failed: not_in_channel` },
    ],
  ])("still delivers the reply after %s", async (_what, name, input, result) => {
    expect(await calling(name, input, result)).toBe(1);
  });

  it.each([
    ["the reply was posted", SEND, HERE, OK],
    ["the reply was posted at the top of the channel", SEND, { channel_id: "C123", message: "Done" }, OK],
    ["the channel was given by name", SEND, { channel: "#general", text: "Done" }, OK],
    ["the reply was posted by the thread tool", "mcp__slack__slack_reply_to_thread", HERE, OK],
    ["the reply was posted through call_mcp_tool", "call_mcp_tool", { name: SEND, arguments: JSON.stringify(HERE) }, OK],
    ["the result was never recorded", SEND, HERE, null],
    [
      "the process died while posting",
      SEND,
      HERE,
      { content: `Tool call "${SEND}" was interrupted: It MAY have taken effect.`, is_error: true },
    ],
    ["the post timed out", SEND, HERE, { content: "TimeoutError: The operation timed out" }],
  ])("does not post twice when %s", async (_what, name, input, result) => {
    expect(await calling(name, input, result)).toBe(0);
  });

  it("does not post twice when a retry got through, or in a direct message", async () => {
    const { bridge, posts } = build([
      TURN[0],
      { type: "agent.mcp_tool_use", data: { id: "a", name: SEND, input: HERE } },
      { type: "agent.mcp_tool_result", data: { mcp_tool_use_id: "a", content: "Error: ratelimited" } },
      { type: "agent.mcp_tool_use", data: { id: "b", name: SEND, input: HERE } },
      { type: "agent.mcp_tool_result", data: { mcp_tool_use_id: "b", ...OK } },
      TURN[2],
    ]);
    await bridge.mirrorTurnReply({ tenantId: TENANT, sessionId: SESSION, triggerEvent: trigger() });
    expect(posts).toHaveLength(0);
    const dm = { channelId: "D55", userId: "U777" };
    expect(await calling(SEND, { channel_id: "U777", message: "Done" }, OK, dm)).toBe(0);
  });

  it("stays silent after reading Slack when the signal asks for no reply", async () => {
    const read = ["mcp__slack__slack_search_messages", { query: "x" }, { content: "none" }] as const;
    for (const signalKind of ["channel_scan_armed", "reaction_on_bot_message", "session_closed"]) {
      expect(await calling(...read, { signalKind })).toBe(0);
    }
    expect(await calling(...read, { signalKind: "direct_invocation" })).toBe(1);
  });

  it("no-ops for non-Slack turns and for turns with no agent message", async () => {
    const { bridge, posts } = build(TURN);
    await bridge.mirrorTurnReply({ tenantId: TENANT, sessionId: SESSION, triggerEvent: trigger(false) });
    expect(posts).toHaveLength(0);

    const empty = build([TURN[0], TURN[1]]);
    await empty.bridge.mirrorTurnReply({ tenantId: TENANT, sessionId: SESSION, triggerEvent: trigger() });
    expect(empty.posts).toHaveLength(0);
  });

  it("swallows failures (slack 500) without throwing", async () => {
    const sql = seedDb(TURN);
    const bridge = new NodeSlackReplyBridge({
      sql,
      decryptToken: async () => "xoxb",
      fetchImpl: (async () => new Response("oops", { status: 500 })) as never,
    });
    await expect(
      bridge.mirrorTurnReply({ tenantId: TENANT, sessionId: SESSION, triggerEvent: trigger() }),
    ).resolves.toBeUndefined();
  });
});
