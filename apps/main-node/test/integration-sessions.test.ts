// Sessions the Node bridge opens for a Linear / GitHub / Slack event: the
// event itself has to reach the session, with the provider's tools attached.

import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionGoneError } from "@open-managed-agents/integrations-core";
import { HOME, USER, integrationsHarness, type Harness } from "./_helpers/integrations";

let h: Harness;
afterEach(() => h?.cleanup());

const event = {
  type: "user.message",
  content: [{ type: "text", text: "the first mention" }],
  metadata: { slack: { channelId: "C1", threadTs: "1.1" } },
};
const input = (agentId: string, over: Record<string, unknown> = {}) =>
  ({
    userId: USER,
    agentId,
    environmentId: "env_local",
    vaultIds: [],
    mcpServers: [],
    metadata: { slack: { channelId: "C1" } },
    initialEvent: event,
    ...over,
  }) as never;

describe("a session opened for an integration event", () => {
  it("receives the event that opened it, once, with its metadata", async () => {
    h = await integrationsHarness();
    const agent = await h.createAgent(HOME);
    const { sessionId } = await h.containers.slack.sessions.create(input(agent.id));
    expect(h.appended).toEqual([
      expect.objectContaining({
        sessionId,
        tenantId: HOME,
        event: { type: "user.message", content: event.content, metadata: event.metadata },
      }),
    ]);
  });

  it("is removed when the event cannot be delivered, so a retry starts clean", async () => {
    h = await integrationsHarness({
      appendUserEvent: vi.fn().mockRejectedValue(new Error("database is down")),
    });
    const agent = await h.createAgent(HOME);
    await expect(h.containers.slack.sessions.create(input(agent.id))).rejects.toThrow("database is down");
    const rows = await h.sql.prepare(`SELECT id FROM sessions`).bind().all<{ id: string }>();
    expect(rows.results).toEqual([]);
  });

  it("has the provider's MCP server and toolset, visible to session preparation", async () => {
    const prepared: unknown[] = [];
    h = await integrationsHarness({
      prepareAgentSnapshot: async (_tenant, _vaults, agent) => {
        prepared.push(agent.mcp_servers);
        return agent;
      },
    });
    const agent = await h.createAgent(HOME);
    const server = { name: "slack", url: "https://mcp.slack.com/mcp" };
    const { sessionId } = await h.containers.slack.sessions.create(
      input(agent.id, { mcpServers: [server], vaultIds: ["vlt_1"] }),
    );
    const snapshot = (await h.sessions.get({ tenantId: HOME, sessionId }))!.agent_snapshot as unknown as {
      mcp_servers: unknown[];
      tools: Array<{ type: string; mcp_server_name?: string }>;
    };
    expect(snapshot.mcp_servers).toEqual([{ ...server, type: "url" }]);
    expect(snapshot.tools.filter((t) => t.mcp_server_name === "slack")).toHaveLength(1);
    expect(prepared).toEqual([[{ ...server, type: "url" }]]);
  });

  it("keeps the agent's own entry when it already declares the server", async () => {
    h = await integrationsHarness();
    const own = { name: "slack", type: "url", url: "https://slack-proxy.example/mcp" };
    const agent = await h.createAgent(HOME, {
      mcp_servers: [own],
      tools: [{ type: "mcp_toolset", mcp_server_name: "slack" }],
    });
    const { sessionId } = await h.containers.slack.sessions.create(
      input(agent.id, { mcpServers: [{ name: "slack", url: "https://mcp.slack.com/mcp" }] }),
    );
    const snapshot = (await h.sessions.get({ tenantId: HOME, sessionId }))!.agent_snapshot as unknown as {
      mcp_servers: unknown[];
    };
    expect(snapshot.mcp_servers).toEqual([own]);
  });
});

describe("a thread or issue whose session has ended", () => {
  it.each(["archive", "delete"] as const)("is told so after %s, and nothing is queued", async (end) => {
    h = await integrationsHarness();
    const agent = await h.createAgent(HOME);
    const { sessions } = h.containers.slack;
    const { sessionId } = await sessions.create(input(agent.id));
    await sessions.resume(USER, sessionId, event);
    await h.sessions[end]({ tenantId: HOME, sessionId });
    await expect(sessions.resume(USER, sessionId, event)).rejects.toBeInstanceOf(SessionGoneError);
    expect(h.appended).toHaveLength(2);
  });

  it("forgets only the session that ended, not one opened since", async () => {
    h = await integrationsHarness();
    const { sessionScopes } = h.containers.slack;
    const { githubIssueSessions } = h.containers.github;
    const now = Date.now();
    await sessionScopes.insert({
      tenantId: HOME, publicationId: "pub", scopeKey: "C1:1.1", sessionId: "sess_new", status: "active", createdAt: now,
    });
    const issue = { tenantId: HOME, publicationId: "pub", issueId: "acme/api#1", nowMs: now };
    await githubIssueSessions.claimPending(issue);
    await githubIssueSessions.fulfillPending("pub", issue.issueId, "sess_new");

    await sessionScopes.forgetSession("pub", "C1:1.1", "sess_old");
    await githubIssueSessions.forgetSession("pub", issue.issueId, "sess_old");
    expect((await sessionScopes.getByScope("pub", "C1:1.1"))?.sessionId).toBe("sess_new");
    expect((await githubIssueSessions.getByIssue("pub", issue.issueId))?.sessionId).toBe("sess_new");

    await sessionScopes.forgetSession("pub", "C1:1.1", "sess_new");
    await githubIssueSessions.forgetSession("pub", issue.issueId, "sess_new");
    expect(await sessionScopes.getByScope("pub", "C1:1.1")).toBeNull();
    expect(await githubIssueSessions.getByIssue("pub", issue.issueId)).toBeNull();
  });

  it("GitHub: takes over a claim left by a process that died, but not a live one", async () => {
    h = await integrationsHarness();
    const { githubIssueSessions } = h.containers.github;
    const now = Date.now();
    const claim = (nowMs: number) =>
      githubIssueSessions.claimPending({ tenantId: HOME, publicationId: "pub", issueId: "acme/api#1", nowMs });
    expect(await claim(now)).toBe(true);
    expect(await claim(now + 30_000)).toBe(false);
    expect(await claim(now + 61_000)).toBe(true);
    await githubIssueSessions.fulfillPending("pub", "acme/api#1", "sess_1");
    expect(await claim(now + 600_000)).toBe(false);
  });
});
