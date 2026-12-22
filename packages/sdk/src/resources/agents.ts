import type { Client } from "../client.js";
import { withNextPage, type AgentDetail, type AgentSummary, type PaginatedResponse } from "../types.js";

export interface CreateAgentInput {
  name: string;
  model: string;
  system: string;
  tools?: unknown[];
  skills?: string[];
  mcp_servers?: unknown[];
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateAgentInput {
  name?: string;
  model?: string;
  system?: string;
  tools?: unknown[];
  skills?: string[];
  mcp_servers?: unknown[];
  description?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ListAgentsOptions {
  /** true = only archived agents, false = only active ones. Omit for both. */
  archived?: boolean;
  limit?: number;
  cursor?: string;
}

export class AgentsResource {
  constructor(private readonly client: Client) {}

  async list(opts: ListAgentsOptions = {}): Promise<PaginatedResponse<AgentSummary>> {
    const { archived, ...query } = opts;
    return withNextPage(
      await this.client.request<PaginatedResponse<AgentSummary>>("GET", "/v1/agents", {
        query: {
          ...query,
          status: archived === undefined ? undefined : archived ? "archived" : "active",
        },
      }),
    );
  }

  async get(agentId: string): Promise<AgentDetail> {
    return this.client.request<AgentDetail>("GET", `/v1/agents/${agentId}`);
  }

  async create(input: CreateAgentInput): Promise<AgentDetail> {
    return this.client.request<AgentDetail>("POST", "/v1/agents", { body: input });
  }

  async update(agentId: string, input: UpdateAgentInput): Promise<AgentDetail> {
    return this.client.request<AgentDetail>("PUT", `/v1/agents/${agentId}`, { body: input });
  }

  async delete(agentId: string): Promise<void> {
    await this.client.request("DELETE", `/v1/agents/${agentId}`);
  }
}
