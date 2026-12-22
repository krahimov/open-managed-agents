import { describe, it, expect } from "vitest";
import { sessionOAuth } from "../src/lib/session-oauth";
import type { AgentConfig } from "@open-managed-agents/shared";

const url = "https://mcp.slack.com/mcp";
const req = { type: "system.access_request", service: "slack", auth_kind: "mcp_oauth", mcp_server_url: url, request_id: "r" };
const grant = { ...req, type: "system.access_granted", vault_id: "v" };
const frozen = { id: "a", model: "gpt-6.3-astra", tools: [], mcp_servers: [] } as unknown as AgentConfig;

describe("session OAuth", () => {
  it("exposes a new server to the granting conversation only, without replacing its snapshot", () => {
    const { agent, vaultByUrl } = sessionOAuth(frozen, [req, grant, { ...grant, vault_id: "new" }]);
    expect(agent.mcp_servers).toEqual([{ name: "slack", type: "url", url }]);
    expect(agent.tools).toEqual([{ type: "mcp_toolset", mcp_server_name: "slack" }]);
    expect(frozen.mcp_servers).toEqual([]);
    expect([...vaultByUrl]).toEqual([[url, "new"]]);
  });
  it("gives the asking conversation an API key saved on its card", () => {
    const { agent, vaultByUrl } = sessionOAuth(frozen, [{ ...req, auth_kind: "mcp_api_key" }, grant]);
    expect(agent.mcp_servers).toEqual([{ name: "slack", type: "url", url }]);
    expect([...vaultByUrl]).toEqual([[url, "v"]]);
  });
  it("does not overwrite an existing server or its policy", () => {
    const { agent } = sessionOAuth(frozen, [req, grant]);
    expect(sessionOAuth(agent, [req, grant]).agent).toBe(agent);
  });
  it("ignores unpaired, out-of-order, wrong provider and wrong server events", () => {
    for (const events of [[grant], [grant, req], [req, { ...grant, request_id: "other" }],
      [req, { ...grant, service: "other" }], [req, { ...grant, mcp_server_url: url + "/other" }]]) {
      expect(sessionOAuth(frozen, events).vaultByUrl.size).toBe(0);
    }
  });
});
