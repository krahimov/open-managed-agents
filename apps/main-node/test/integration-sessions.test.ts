// Sessions the Node bridge opens for a Linear / GitHub / Slack event: the
// event itself has to reach the session, with the provider's tools attached.

import { afterEach, describe, expect, it, vi } from "vitest";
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
