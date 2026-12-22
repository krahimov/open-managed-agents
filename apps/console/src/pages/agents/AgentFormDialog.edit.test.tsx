import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { http, HttpResponse } from "msw";
import type { ModelCard } from "@open-managed-agents/api-types";

import { server } from "../../mocks/server";
import type { AgentRecord } from "../../types/agent";
import { AgentFormDialog } from "./AgentFormDialog";

const customTool = {
  type: "custom",
  name: "deploy",
  description: "Deploy the app",
  input_schema: { type: "object", properties: {} },
};
const githubToolset = {
  type: "mcp_toolset",
  mcp_server_name: "github",
  default_config: { permission_policy: { type: "always_ask" } },
};

const agent: AgentRecord = {
  id: "agent_1",
  name: "Triage Bot",
  model: { id: "claude-sonnet-4-6", speed: "fast" },
  system: "You triage issues.",
  description: "Triages GitHub issues",
  version: 3,
  tools: [
    {
      type: "agent_toolset_20260401",
      default_config: { enabled: true, permission_policy: { type: "always_allow" } },
      configs: [{ name: "web_search", enabled: false }],
    },
    githubToolset,
    customTool,
  ],
  mcp_servers: [{ name: "github", type: "url", url: "https://api.githubcopilot.com/mcp/" }],
  skills: [{ type: "anthropic", skill_id: "xlsx" }],
  metadata: { default_environment_id: "env_1", team: "platform" },
  created_at: "2026-09-01T00:00:00Z",
  _oma: { harness: "default", default_environment_id: "env_1" },
};

const modelCard: ModelCard = {
  id: "mc_1",
  model_id: "claude-sonnet-4-6",
  model: "claude-sonnet-4-6",
  provider: "ant",
  created_at: "2026-09-01T00:00:00Z",
};

let saved: Array<Record<string, unknown>> = [];

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
});

beforeEach(() => {
  saved = [];
  server.use(
    http.get("*/v1/composio/status", () => HttpResponse.json({ configured: false })),
    http.get("*/v1/environments", () =>
      HttpResponse.json({ data: [{ id: "env_1", name: "Default" }, { id: "env_2", name: "Other" }] }),
    ),
    http.get("*/v1/sandbox/config", () => HttpResponse.json({ provider: "subprocess" })),
    http.post("*/v1/agents/agent_1", async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      saved.push(body);
      return HttpResponse.json({ ...agent, ...body, version: 4 });
    }),
    http.get("*/v1/*", () => HttpResponse.json({ data: [] })),
  );
});

function renderEdit(
  props: { onSaved?: () => void; onOpenSetup?: () => void; onClose?: () => void; editAgent?: AgentRecord } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AgentFormDialog
          open
          onClose={props.onClose ?? (() => {})}
          editAgent={props.editAgent ?? agent}
          onSaved={props.onSaved}
          onOpenSetup={props.onOpenSetup}
          allAgents={[]}
          customSkills={[]}
          modelCards={[modelCard]}
          runtimes={[]}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Let the environment read land, so it cannot overwrite the prefill. */
const settle = () => new Promise((r) => setTimeout(r, 30));

async function saveAndRead(onSaved: ReturnType<typeof vi.fn>): Promise<Record<string, unknown>> {
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(saved).toHaveLength(1);
  return saved[0];
}

describe("AgentFormDialog edit mode", () => {
  it("starts from the agent's configuration, with no template step", async () => {
    renderEdit();
    expect(screen.getByRole("dialog", { name: "Edit Triage Bot" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back to templates" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Triage Bot");
    expect(screen.getByRole("textbox", { name: "Instructions" })).toHaveValue("You triage issues.");
    expect(screen.getByRole("tab", { name: /Skills\s*1/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /MCP servers\s*1/ })).toBeInTheDocument();
    expect(screen.getByText(/Saving creates version 4/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  });

  it("saves a new version without dropping what the form cannot edit", async () => {
    const onSaved = vi.fn();
    renderEdit({ onSaved });
    await settle();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Triage Bot 2" } });
    const body = await saveAndRead(onSaved);

    expect(body.version).toBe(3);
    expect(body.name).toBe("Triage Bot 2");
    // An unchanged model keeps its {id, speed}.
    expect(body.model).toEqual({ id: "claude-sonnet-4-6", speed: "fast" });
    expect(body.skills).toEqual([{ type: "anthropic", skill_id: "xlsx" }]);
    expect(body.mcp_servers).toEqual(agent.mcp_servers);
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools).toContainEqual(customTool);
    // A server's own permissions survive instead of being reset.
    expect(tools).toContainEqual(githubToolset);
    expect(tools[0]).toMatchObject({ type: "agent_toolset_20260401", configs: [{ name: "web_search", enabled: false }] });
    // Metadata untouched: not sent (the server merges per key).
    expect(body.metadata).toBeUndefined();
    const oma = body._oma as Record<string, unknown>;
    // Unchanged engine, reasoning, memory and vault servers are not re-sent.
    expect(oma).not.toHaveProperty("harness");
    expect(oma).not.toHaveProperty("reasoning_level");
    expect(oma).not.toHaveProperty("memory");
    expect(oma).not.toHaveProperty("vault_mcp_servers");
  });

  it("keeps _oma.vault_mcp_servers: all through an edit", async () => {
    const onSaved = vi.fn();
    renderEdit({ onSaved, editAgent: { ...agent, _oma: { ...agent._oma, vault_mcp_servers: "all" } } });
    await settle();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Triage Bot 2" } });
    const body = await saveAndRead(onSaved);
    // Unchanged: not re-sent, and in particular not cleared back to "declared".
    expect(body._oma as Record<string, unknown>).not.toHaveProperty("vault_mcp_servers");
  });

  it("carries _oma.mcp_tool_loading through the JSON view and sends it only when it changed", async () => {
    const onSaved = vi.fn();
    renderEdit({ onSaved, editAgent: { ...agent, _oma: { ...agent._oma, mcp_tool_loading: "deferred" } } });
    await settle();
    fireEvent.click(screen.getByRole("radio", { name: "JSON" }));
    const editor = (await screen.findByRole("textbox", { name: "Agent config as JSON" })) as HTMLTextAreaElement;
    const config = JSON.parse(editor.value) as { _oma?: Record<string, unknown> };
    expect(config._oma?.mcp_tool_loading).toBe("deferred");

    fireEvent.change(editor, { target: { value: JSON.stringify({ ...config, _oma: { ...config._oma, mcp_tool_loading: "eager" } }) } });
    fireEvent.click(screen.getByRole("radio", { name: "Form" }));
    const body = await saveAndRead(onSaved);
    expect((body._oma as Record<string, unknown>).mcp_tool_loading).toBe("eager");
  });

  it("does not re-send an unchanged mcp_tool_loading", async () => {
    const onSaved = vi.fn();
    renderEdit({ onSaved, editAgent: { ...agent, _oma: { ...agent._oma, mcp_tool_loading: "deferred" } } });
    await settle();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Triage Bot 2" } });
    const body = await saveAndRead(onSaved);
    expect(body._oma as Record<string, unknown>).not.toHaveProperty("mcp_tool_loading");
  });

  it("keeps an agent's Extra High and its legacy Instant until someone changes them", async () => {
    const onSaved = vi.fn();
    renderEdit({ onSaved, editAgent: { ...agent, _oma: { ...agent._oma, reasoning_level: "instant" } } });
    await settle();
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    // The legacy value is shown as itself, not mistaken for the default.
    expect(await screen.findByRole("combobox", { name: "Reasoning" })).toHaveTextContent("Instant");
    fireEvent.click(screen.getByRole("radio", { name: "JSON" }));
    const editor = (await screen.findByRole("textbox", { name: "Agent config as JSON" })) as HTMLTextAreaElement;
    expect((JSON.parse(editor.value) as { _oma: Record<string, unknown> })._oma.reasoning_level).toBe("instant");
  });

  it("an Off chosen for memory keeps the agent's store", async () => {
    const onSaved = vi.fn();
    renderEdit({ onSaved, editAgent: { ...agent, _oma: { ...agent._oma, memory: { mode: "shared", store_id: "memstore_1" } } } });
    await settle();
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    const memory = await screen.findByRole("radiogroup", { name: "Memory" });
    fireEvent.click(within(memory).getByRole("radio", { name: "Off" }));
    const body = await saveAndRead(onSaved);
    expect((body._oma as Record<string, unknown>).memory).toEqual({ mode: "off", store_id: "memstore_1" });
  });

  it("hands off to the setup chat", () => {
    const onOpenSetup = vi.fn();
    renderEdit({ onOpenSetup });
    fireEvent.click(screen.getByRole("button", { name: "Setup chat" }));
    expect(onOpenSetup).toHaveBeenCalledOnce();
  });

  it("closes on Escape when nothing changed, and asks once something did", async () => {
    const onClose = vi.fn();
    renderEdit({ onClose });
    await settle();

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Triage Bot 2" } });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.getByRole("alert")).toHaveTextContent("Discard your changes to this agent?");
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Triage Bot 2");

    // Cancel asks the same way, and Discard changes leaves.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes without asking once the change is undone", async () => {
    const onClose = vi.fn();
    renderEdit({ onClose });
    await settle();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Triage Bot 2" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Triage Bot" } });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("AgentFormDialog edit mode — engines", () => {
  const serverHas = (engines: string[]) =>
    server.use(http.get("*/v1/server_features", () => HttpResponse.json({ features: [], engines })));

  it("moving an agent onto an engine the server has since switched off is not saved", async () => {
    serverHas(["claude-agent-sdk"]);
    const onSaved = vi.fn();
    renderEdit({ onSaved });
    await settle();
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    const engines = within(await screen.findByRole("radiogroup", { name: "Engine" }));
    fireEvent.click(await engines.findByRole("radio", { name: /Claude Agent SDK/ }));
    serverHas([]); // the operator switched it off
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(/Claude Agent SDK is off on this server\. Choose another engine/)).toBeInTheDocument();
    expect(saved).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("an agent the operator approved by name can move onto an engine no new agent could use", async () => {
    // engines: what a new agent could run on. engine_agents: approved one by one.
    server.use(
      http.get("*/v1/server_features", () =>
        HttpResponse.json({ features: [], engines: [], engine_agents: { "codex-sdk": ["agent_1"] } }),
      ),
    );
    const onSaved = vi.fn();
    renderEdit({ onSaved });
    await settle();
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    const engines = within(await screen.findByRole("radiogroup", { name: "Engine" }));
    // Codex is on offer for this agent; Claude Agent SDK, approved for nobody, is not.
    const codex = await engines.findByRole("radio", { name: /Codex SDK/ });
    expect(engines.queryByRole("radio", { name: /Claude Agent SDK/ })).not.toBeInTheDocument();
    fireEvent.click(codex);
    expect(screen.queryByText(/is off on this server/)).not.toBeInTheDocument();
    const body = await saveAndRead(onSaved);
    expect((body._oma as Record<string, unknown>).harness).toBe("codex-sdk");
  });

  it("an approval of one agent does not put the engine on offer for another", async () => {
    server.use(
      http.get("*/v1/server_features", () =>
        HttpResponse.json({ features: [], engines: [], engine_agents: { "codex-sdk": ["agent_other"] } }),
      ),
    );
    renderEdit();
    await settle();
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    const engines = within(await screen.findByRole("radiogroup", { name: "Engine" }));
    await waitFor(() => expect(engines.queryByRole("radio", { name: /Codex SDK/ })).not.toBeInTheDocument());
  });

  it("an agent already on a switched-off engine can still have something else edited", async () => {
    serverHas([]);
    const onSaved = vi.fn();
    renderEdit({ onSaved, editAgent: { ...agent, _oma: { ...agent._oma, harness: "claude-agent-sdk" } } });
    await settle();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Triage Bot 2" } });
    const body = await saveAndRead(onSaved);
    expect(body.name).toBe("Triage Bot 2");
    expect((body._oma as Record<string, unknown> | undefined)?.harness).toBeUndefined();
  });
});

describe("AgentFormDialog edit mode: what a save keeps", () => {
  const rename = () =>
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed" } });
  const readOnly = {
    type: "agent_toolset_20260401",
    default_config: { enabled: false },
    configs: [{ name: "read", enabled: true }],
  };
  const bare = (tools: unknown[]) =>
    ({ ...agent, tools, mcp_servers: [], skills: [] }) as unknown as AgentRecord;

  it("renaming a read-only agent leaves its tools exactly as they were", async () => {
    const onSaved = vi.fn();
    renderEdit({ onSaved, editAgent: bare([readOnly]) });
    await settle();
    rename();
    expect((await saveAndRead(onSaved)).tools).toEqual([readOnly]);
  });

  it("keeps a tool that is on without a policy of its own when another tool changes", async () => {
    const onSaved = vi.fn();
    renderEdit({ onSaved, editAgent: bare([readOnly]) });
    await settle();
    fireEvent.click(screen.getByRole("tab", { name: /Tools/ }));
    expect(screen.getByRole("combobox", { name: "Permission for read" })).toHaveTextContent("On · Allow");
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Permission for bash" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "Ask first" }));
    const tools = (await saveAndRead(onSaved)).tools as Array<{ default_config: { enabled: boolean }; configs: unknown[] }>;
    expect(tools[0].default_config.enabled).toBe(false);
    expect(tools[0].configs).toEqual([
      { name: "read", enabled: true },
      { name: "bash", enabled: true, permission_policy: { type: "always_ask" } },
    ]);
  });

  it.each(["JSON", "YAML"])("a rename in %s keeps the model's speed", async (mode) => {
    const onSaved = vi.fn();
    renderEdit({ onSaved });
    await settle();
    fireEvent.click(screen.getByRole("radio", { name: mode }));
    const editor = (await screen.findByRole("textbox", { name: `Agent config as ${mode}` })) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: editor.value.replace("Triage Bot", "Renamed") } });
    const body = await saveAndRead(onSaved);
    expect(body.name).toBe("Renamed");
    expect(body.model).toEqual({ id: "claude-sonnet-4-6", speed: "fast" });
  });

  it("looking at the config and back leaves a new trigger as it was typed", async () => {
    renderEdit();
    await settle();
    fireEvent.click(screen.getByRole("tab", { name: /Triggers/ }));
    fireEvent.click(await screen.findByRole("switch"));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Daily check" } });
    for (const mode of ["YAML", "JSON", "Form"]) fireEvent.click(screen.getByRole("radio", { name: mode }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Daily check");

    // An edit of the config reaches the form without costing the trigger either.
    fireEvent.click(screen.getByRole("radio", { name: "JSON" }));
    const editor = screen.getByRole("textbox", { name: "Agent config as JSON" }) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: editor.value.replace("Triage Bot", "Renamed") } });
    fireEvent.click(screen.getByRole("radio", { name: "Form" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Daily check");
    fireEvent.click(screen.getByRole("tab", { name: /Basics/ }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Renamed");
  });
});

describe("AgentFormDialog edit mode: a new trigger and the config as code", () => {
  it.each(["JSON", "YAML"])("saving from %s creates the trigger set up in the form", async (mode) => {
    const rules: Array<Record<string, unknown>> = [];
    server.use(
      http.post("*/v1/agents/agent_1/ambient-rules", async ({ request }) => {
        rules.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ id: "rule_1" }, { status: 201 });
      }),
    );
    const onSaved = vi.fn();
    renderEdit({ onSaved });
    await settle();
    fireEvent.click(screen.getByRole("tab", { name: /Triggers/ }));
    fireEvent.click(await screen.findByRole("switch"));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Daily check" } });
    fireEvent.click(screen.getByRole("radio", { name: mode }));
    expect(screen.getByText(/is created with it/)).toBeInTheDocument();
    await saveAndRead(onSaved);
    expect(rules).toEqual([expect.objectContaining({ name: "Daily check" })]);
  });
});

describe("AgentFormDialog edit mode: a version saved elsewhere meanwhile", () => {
  const show = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (editAgent: AgentRecord) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AgentFormDialog open onClose={() => {}} editAgent={editAgent} allAgents={[]} customSkills={[]} modelCards={[modelCard]} runtimes={[]} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(ui(agent));
    return (next: AgentRecord) => view.rerender(ui(next));
  };
  const instructions = () => screen.getByRole("textbox", { name: "Instructions" });
  const v4: AgentRecord = { ...agent, version: 4, system: "You triage and label issues." };

  it("keeps unsaved edits, still guarded by the version they started from, until asked to load the new one", async () => {
    const refresh = show();
    await settle();
    fireEvent.change(instructions(), { target: { value: "unsaved" } });
    refresh(v4);
    expect(instructions()).toHaveValue("unsaved");
    expect(screen.getByText("Version 4 was saved while you were editing")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ version: 3, system: "unsaved" });
  });

  it("loads the new version on request", async () => {
    const refresh = show();
    await settle();
    fireEvent.change(instructions(), { target: { value: "unsaved" } });
    refresh(v4);
    fireEvent.click(screen.getByRole("button", { name: "Load version 4" }));
    expect(instructions()).toHaveValue(v4.system);
    expect(screen.queryByText(/was saved while you were editing/)).not.toBeInTheDocument();
  });

  it("follows the new version while nothing has been typed", async () => {
    const refresh = show();
    await settle();
    refresh(v4);
    expect(instructions()).toHaveValue(v4.system);
  });
});

describe("AgentFormDialog edit mode: MCP servers", () => {
  const odd = { name: "Bad Name", type: "url", url: "not-a-url" };

  it("an odd server the agent already has does not block an unrelated edit", async () => {
    const onSaved = vi.fn();
    renderEdit({ onSaved, editAgent: { ...agent, mcp_servers: [odd] } as AgentRecord });
    await settle();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed" } });
    expect((await saveAndRead(onSaved)).mcp_servers).toEqual([odd]);
  });
});
