import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { http, HttpResponse } from "msw";
import type { ModelCard } from "@open-managed-agents/api-types";

import { server } from "../../mocks/server";
import { AgentFormDialog } from "./AgentFormDialog";

// Prod's list order: the agent-computer environment comes first.
const computerEnv = {
  id: "env_computer",
  name: "Agent computer",
  config: { type: "cloud", sandbox: { provider: "daytona", scope: "agent", browser: true, desktop: true } },
};
const ordinaryEnv = {
  id: "env_ordinary",
  name: "Default Daytona sandbox",
  config: { type: "cloud", sandbox: { provider: "daytona" } },
};

const modelCard: ModelCard = {
  id: "mc_1",
  model_id: "sonnet",
  model: "claude-sonnet-4-6",
  provider: "ant",
  is_default: true,
  created_at: "2026-09-01T00:00:00Z",
};

let environments: unknown[] = [];
/** When set, GET /v1/environments waits for this before answering. */
let environmentsGate: Promise<void> | null = null;
let created: Array<Record<string, unknown>> = [];

beforeAll(() => {
  // Radix Select measures and scrolls its listbox; jsdom has neither.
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
  environments = [computerEnv, ordinaryEnv];
  environmentsGate = null;
  created = [];
  window.localStorage.clear();
  server.use(
    http.get("*/v1/composio/status", () => HttpResponse.json({ configured: false })),
    http.get("*/v1/environments", async () => {
      if (environmentsGate) await environmentsGate;
      return HttpResponse.json({ data: environments });
    }),
    http.get("*/v1/sandbox/config", () => HttpResponse.json({ provider: "daytona" })),
    http.get("*/v1/model_cards", () => HttpResponse.json({ data: [modelCard] })),
    http.post("*/v1/agents", async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      created.push(body);
      return HttpResponse.json({ ...body, id: "agent_new", version: 1, created_at: "2026-11-13T00:00:00Z" });
    }),
    http.post("*/v1/sessions", () => HttpResponse.json({ id: "sess_setup" })),
    http.post("*/v1/sessions/sess_setup/events", () => HttpResponse.json({ data: [] })),
    http.get("*/v1/*", () => HttpResponse.json({ data: [] })),
  );
});

afterEach(() => {
  window.localStorage.clear();
});

function renderCreate({ onClose = vi.fn(), cards = [modelCard] }: { onClose?: () => void; cards?: ModelCard[] } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (open: boolean) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AgentFormDialog open={open} onClose={onClose} allAgents={[]} customSkills={[]} modelCards={cards} runtimes={[]} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(ui(true));
  return { onClose, close: () => view.rerender(ui(false)), open: () => view.rerender(ui(true)) };
}

async function pickBlank() {
  fireEvent.click(await screen.findByRole("button", { name: /Blank agent/ }));
}

/** The config the form would submit, as the JSON editor shows it. */
async function currentConfig(): Promise<Record<string, unknown>> {
  fireEvent.click(screen.getByRole("radio", { name: "JSON" }));
  const editor = (await screen.findByRole("textbox", { name: "Agent config as JSON" })) as HTMLTextAreaElement;
  return JSON.parse(editor.value) as Record<string, unknown>;
}

describe("New agent — default environment", () => {
  it("does not default a new agent to the agent-computer environment listed first", async () => {
    renderCreate();
    await pickBlank();
    await waitFor(async () => expect((await currentConfig()).metadata).toMatchObject({ default_environment_id: "env_ordinary" }));
  });

  it("leaves the environment unset when only agent-computer environments exist", async () => {
    environments = [computerEnv];
    renderCreate();
    await pickBlank();
    await new Promise((r) => setTimeout(r, 20));
    const config = await currentConfig();
    expect((config.metadata as Record<string, unknown> | undefined)?.default_environment_id).toBeUndefined();
  });

  it("names a persistent agent computer as one in the Sandbox list", async () => {
    renderCreate();
    await pickBlank();
    fireEvent.click(screen.getByRole("tab", { name: /Sandbox/ }));
    const trigger = await screen.findByRole("combobox");
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(await screen.findByRole("option", { name: /^Agent computer/ })).toHaveTextContent("A persistent agent computer");
    expect(screen.getByRole("option", { name: /Default Daytona sandbox/ })).not.toHaveTextContent("persistent agent computer");
  });
});

describe("New agent — reasoning and memory", () => {
  it("stores no reasoning level for the default (Medium) and offers no Instant", async () => {
    renderCreate();
    await pickBlank();
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    const reasoning = await screen.findByRole("combobox", { name: "Reasoning" });
    expect(reasoning).toHaveTextContent("Medium (default)");
    fireEvent.keyDown(reasoning, { key: "Enter" });
    const labels = (await screen.findAllByRole("option")).map((o) => o.textContent ?? "");
    expect(labels.some((l) => l.startsWith("Extra High"))).toBe(true);
    expect(labels.some((l) => l.startsWith("Instant"))).toBe(false);
    fireEvent.keyDown(await screen.findByRole("listbox"), { key: "Escape" });
    const config = await currentConfig();
    expect((config._oma as Record<string, unknown> | undefined)?.reasoning_level).toBeUndefined();
  });

  it("keeps a pasted Extra High through the form and back", async () => {
    renderCreate();
    await pickBlank();
    const config = await currentConfig();
    const editor = screen.getByRole("textbox", { name: "Agent config as JSON" });
    fireEvent.change(editor, { target: { value: JSON.stringify({ ...config, _oma: { reasoning_level: "xhigh" } }) } });
    fireEvent.click(screen.getByRole("radio", { name: "Form" }));
    expect(((await currentConfig())._oma as Record<string, unknown>).reasoning_level).toBe("xhigh");
  });

  it("an Off someone chose is written, so a trigger does not turn memory on", async () => {
    renderCreate();
    await pickBlank();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Morning digest" } });
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    const memory = await screen.findByRole("radiogroup", { name: "Memory" });
    // Untouched, nothing is stored: the server's own default applies.
    expect(((await currentConfig())._oma as Record<string, unknown> | undefined)?.memory).toBeUndefined();
    fireEvent.click(screen.getByRole("radio", { name: "Form" }));
    fireEvent.click(within(await screen.findByRole("radiogroup", { name: "Memory" })).getByRole("radio", { name: "Shared" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Memory" })).getByRole("radio", { name: "Off" }));
    expect(memory).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect((created[0]._oma as Record<string, unknown>).memory).toEqual({ mode: "off" });
  });

  it("with a trigger and no choice, says memory comes on with it and leaves the field to the server", async () => {
    renderCreate();
    await pickBlank();
    fireEvent.click(screen.getByRole("tab", { name: /Triggers/ }));
    fireEvent.click(await screen.findByRole("switch"));
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    expect(await screen.findByText(/On because this agent has a trigger/)).toBeInTheDocument();
    expect(within(screen.getByRole("radiogroup", { name: "Memory" })).getByRole("radio", { name: "Shared" })).toBeChecked();
    expect(((await currentConfig())._oma as Record<string, unknown> | undefined)?.memory).toBeUndefined();
  });
});

describe("New agent — sections and leaving", () => {
  it("opens a blank agent on Basics, where the name is", async () => {
    renderCreate();
    await pickBlank();
    expect(screen.getByRole("tab", { name: /Basics/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("textbox", { name: "Name" })).toBeInTheDocument();
  });

  it("Escape in the open environment list closes only the list", async () => {
    const { onClose } = renderCreate();
    await pickBlank();
    fireEvent.click(screen.getByRole("tab", { name: /Sandbox/ }));
    const trigger = await screen.findByRole("combobox");
    fireEvent.keyDown(trigger, { key: "Enter" });
    const listbox = await screen.findByRole("listbox");
    fireEvent.keyDown(listbox, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "New agent" })).toBeInTheDocument();
  });

  it("Escape closes an untouched form, even after the defaults filled in, and keeps no draft", async () => {
    let release!: () => void;
    environmentsGate = new Promise((r) => (release = r));
    const { onClose } = renderCreate();
    // The template is picked before the environments arrive, so the default
    // environment (and model key) fill the form in afterwards.
    await pickBlank();
    await act(async () => release());
    await new Promise((r) => setTimeout(r, 20));

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(Object.keys(window.localStorage).filter((k) => k.startsWith("oma-agent-draft"))).toEqual([]);
  });

  it("Escape on a changed form keeps it as a draft that comes back on the next open", async () => {
    const view = renderCreate();
    await pickBlank();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Invoice helper" } });

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(view.onClose).toHaveBeenCalledOnce();

    view.close();
    view.open();
    expect(await screen.findByText("Picking up where you left off")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Invoice helper");

    // Start over throws it away.
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    expect(await screen.findByRole("button", { name: /Blank agent/ })).toBeInTheDocument();
    view.close();
    view.open();
    expect(await screen.findByRole("button", { name: /Blank agent/ })).toBeInTheDocument();
  });

  it("Cancel keeps YAML edits as a draft too", async () => {
    const view = renderCreate();
    await pickBlank();
    fireEvent.click(screen.getByRole("radio", { name: "YAML" }));
    const editor = (await screen.findByRole("textbox", { name: "Agent config as YAML" })) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: editor.value.replace(/^name: .*$/m, "name: From YAML") } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(view.onClose).toHaveBeenCalledOnce();
    view.close();
    view.open();
    // Back in the editor it was written in; the form shows it too.
    expect(((await screen.findByRole("textbox", { name: "Agent config as YAML" })) as HTMLTextAreaElement).value).toContain("name: From YAML");
    fireEvent.click(screen.getByRole("radio", { name: "Form" }));
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("From YAML");
  });

  it("a created agent leaves no draft behind", async () => {
    const view = renderCreate();
    await pickBlank();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Invoice helper" } });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    view.close();
    view.open();
    await screen.findByText("Picking up where you left off");
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(created).toHaveLength(1));
    await waitFor(() => expect(Object.keys(window.localStorage).filter((k) => k.startsWith("oma-agent-draft"))).toEqual([]));
  });

  it("ignores Escape while an input method is composing text", async () => {
    const { onClose } = renderCreate();
    await pickBlank();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
  });
});

// Prod 2026-11-24: the form offered "Claude Agent SDK" on a server that has
// it switched off. The agent was created and its first turn failed.
describe("New agent — engines this server has", () => {
  /** `engines` undefined: a server that does not name its engines. */
  const serverHas = (engines: string[] | undefined, features: string[] = ["usage"]) =>
    server.use(http.get("*/v1/server_features", () => HttpResponse.json({ features, ...(engines ? { engines } : {}) })));

  const openEngines = async () => {
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    return within(await screen.findByRole("radiogroup", { name: "Engine" }));
  };

  /** Put `_oma.harness` into the config through the JSON editor, and stay there. */
  const pasteHarness = async (harness: string) => {
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Loan processor" } });
    const config = await currentConfig();
    const editor = screen.getByRole("textbox", { name: "Agent config as JSON" });
    fireEvent.change(editor, { target: { value: JSON.stringify({ ...config, _oma: { harness } }) } });
  };

  /** Like pasteHarness, from another section: go to Basics for the name first. */
  const pasteHarnessFrom = async (harness: string) => {
    fireEvent.click(screen.getByRole("tab", { name: /Basics/ }));
    await pasteHarness(harness);
  };

  it("offers a host engine only where the server switched it on", async () => {
    serverHas(["codex-sdk"]);
    renderCreate();
    await pickBlank();
    const engines = await openEngines();
    expect(await engines.findByRole("radio", { name: /Codex SDK/ })).toBeInTheDocument();
    await waitFor(() => expect(engines.queryByRole("radio", { name: /Claude Agent SDK/ })).not.toBeInTheDocument());
    expect(engines.getByRole("radio", { name: /Managed loop/ })).toBeChecked();
  });

  it("starts a new Codex agent on Astra instead of inheriting a Claude model", async () => {
    serverHas(["codex-sdk"]);
    renderCreate();
    await pickBlank();
    const engines = await openEngines();
    fireEvent.click(await engines.findByRole("radio", { name: /Codex SDK/ }));
    expect(await screen.findByDisplayValue("gpt-6.3-astra")).toBeInTheDocument();
  });

  it("does not offer a new agent an engine only some existing agents were approved for", async () => {
    server.use(
      http.get("*/v1/server_features", () =>
        HttpResponse.json({ features: [], engines: [], engine_agents: { "codex-sdk": ["agent_existing"] } }),
      ),
    );
    renderCreate();
    await pickBlank();
    const engines = await openEngines();
    await waitFor(() => expect(engines.queryByRole("radio", { name: /Codex SDK/ })).not.toBeInTheDocument());
    // …and a pasted config on it is not created either.
    await pasteHarnessFrom("codex-sdk");
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByText(/Codex SDK is off on this server/)).toBeInTheDocument();
    expect(created).toHaveLength(0);
  });

  it("offers every engine on a server that lists them", async () => {
    serverHas(["codex-sdk", "claude-agent-sdk"]);
    renderCreate();
    await pickBlank();
    const engines = await openEngines();
    fireEvent.click(engines.getByRole("radio", { name: /Claude Agent SDK/ }));
    expect(await screen.findByText("Runs on the server host")).toBeInTheDocument();
    expect(screen.queryByText(/is off on this server/)).not.toBeInTheDocument();
  });

  it("offers every engine on a server that does not name its engines (the release before this one)", async () => {
    // That server answers /v1/server_features, just without `engines`.
    serverHas(undefined, ["workspace_access", "usage", "ambient_run_now"]);
    renderCreate();
    await pickBlank();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Loan processor" } });
    const engines = await openEngines();
    fireEvent.click(engines.getByRole("radio", { name: /Claude Agent SDK/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect((created[0]._oma as Record<string, unknown>).harness).toBe("claude-agent-sdk");
  });

  it("a config already on a switched-off engine says so and is not created", async () => {
    serverHas(["codex-sdk"]);
    renderCreate();
    await pickBlank();
    await pasteHarness("claude-agent-sdk");
    fireEvent.click(screen.getByRole("radio", { name: "Form" }));

    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByText(/Claude Agent SDK is off on this server\. Choose another engine/)).toBeInTheDocument();
    expect(created).toHaveLength(0);

    // The form lands on the engine, with the saved one marked.
    const engines = within(await screen.findByRole("radiogroup", { name: "Engine" }));
    const claude = engines.getByRole("radio", { name: /Claude Agent SDK/ });
    expect(claude).toBeChecked();
    expect(within(claude).getByText("Off on this server")).toBeInTheDocument();

    // Another engine clears it and the agent is created on that one.
    fireEvent.click(engines.getByRole("radio", { name: /Managed loop/ }));
    await waitFor(() => expect(engines.queryByRole("radio", { name: /Claude Agent SDK/ })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect((created[0]._oma as Record<string, unknown> | undefined)?.harness).toBeUndefined();
  });

  it.each(["JSON", "YAML"])("Create from the %s editor does not get past a switched-off engine either", async (editor) => {
    serverHas(["codex-sdk"]);
    renderCreate();
    await pickBlank();
    await pasteHarness("claude-agent-sdk");
    if (editor === "YAML") fireEvent.click(screen.getByRole("radio", { name: "YAML" }));
    // Still in the editor: this path posts the config as written.
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByText(/Claude Agent SDK is off on this server/)).toBeInTheDocument();
    expect(created).toHaveLength(0);
  });

  it("checks the field the API reads: a top-level harness does not vouch for _oma.harness", async () => {
    serverHas(["codex-sdk"]);
    renderCreate();
    await pickBlank();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Loan processor" } });
    const config = await currentConfig();
    const editor = screen.getByRole("textbox", { name: "Agent config as JSON" });
    fireEvent.change(editor, {
      target: { value: JSON.stringify({ ...config, harness: "default", _oma: { harness: "claude-agent-sdk" } }) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByText(/Claude Agent SDK is off on this server/)).toBeInTheDocument();
    expect(created).toHaveLength(0);
  });

  it("a feature list with a broken engines field is not read as every engine being on", async () => {
    server.use(http.get("*/v1/server_features", () => HttpResponse.json({ features: ["usage"], engines: null })));
    renderCreate();
    await pickBlank();
    await pasteHarness("claude-agent-sdk");
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByText(/Could not confirm that this server runs Claude Agent SDK/)).toBeInTheDocument();
    expect(created).toHaveLength(0);
  });

  it("asks the server again at create: an engine switched off since the form opened is not used", async () => {
    serverHas(["claude-agent-sdk"]);
    renderCreate();
    await pickBlank();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Loan processor" } });
    const engines = await openEngines();
    fireEvent.click(await engines.findByRole("radio", { name: /Claude Agent SDK/ }));
    serverHas([]); // the operator switched it off
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByText(/Claude Agent SDK is off on this server\. Choose another engine/)).toBeInTheDocument();
    expect(created).toHaveLength(0);
    // The fresh answer reaches the form as well: the engine is now marked.
    expect(await screen.findByText("Off on this server")).toBeInTheDocument();
  });

  it("does not create on a host engine while the server cannot be asked", async () => {
    server.use(http.get("*/v1/server_features", () => new HttpResponse(null, { status: 503 })));
    renderCreate();
    await pickBlank();
    await pasteHarness("claude-agent-sdk");
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByText(/Could not confirm that this server runs Claude Agent SDK/)).toBeInTheDocument();
    expect(created).toHaveLength(0);
    // The managed loop needs no such answer.
    fireEvent.click(screen.getByRole("radio", { name: "Form" }));
    const engines = await openEngines();
    fireEvent.click(engines.getByRole("radio", { name: /Managed loop/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(created).toHaveLength(1));
  });
});

describe("New agent: a draft left in the code editor", () => {
  it.each([
    ["YAML", "name: Extractor\ntools:\n  - type: custom\n    name: extract\nmetadata:\n  team: foo\n"],
    ["JSON", '{\n  "name": "Half done",\n  "system": "Work in progress"'],
  ])("comes back in %s word for word, custom tools and unfinished text included", async (mode, text) => {
    const view = renderCreate();
    await pickBlank();
    fireEvent.click(screen.getByRole("radio", { name: mode }));
    const label = `Agent config as ${mode}`;
    fireEvent.change(await screen.findByRole("textbox", { name: label }), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    view.close();
    view.open();
    expect(await screen.findByRole("textbox", { name: label })).toHaveValue(text);
    expect(screen.getByText("Picking up where you left off")).toBeInTheDocument();
    // Leaving again without typing keeps it.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    view.close();
    view.open();
    expect(await screen.findByRole("textbox", { name: label })).toHaveValue(text);
    // Start over is offered here too.
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    expect(await screen.findByRole("button", { name: /Blank agent/ })).toBeInTheDocument();
  });

  it("asks before closing when the browser cannot keep the draft", async () => {
    const { onClose } = renderCreate();
    await pickBlank();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Invoice helper" } });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    setItem.mockRestore();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("New agent: no model key yet", () => {
  it("creates on the server's default model, the one the code view shows", async () => {
    renderCreate({ cards: [] });
    await pickBlank();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "First agent" } });
    expect((await currentConfig()).model).toBe("claude-sonnet-4-6");
    fireEvent.click(screen.getByRole("radio", { name: "Form" }));
    fireEvent.click(screen.getByRole("tab", { name: /Model and engine/ }));
    expect(await screen.findByText(/runs on claude-sonnet-4-6 with the server's own key/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0].model).toBe("claude-sonnet-4-6");
  });
});

describe("New agent: MCP servers", () => {
  it("asks for a name and an http(s) address before anything is created", async () => {
    renderCreate();
    await pickBlank();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "First agent" } });
    fireEvent.click(screen.getByRole("tab", { name: /MCP servers/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Add server" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add a server by URL" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "URL" }), { target: { value: "not-a-url" } });
    // Nothing is said while it is still being typed.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: /Basics/ }));

    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    expect(await screen.findByText("Give the server a name.")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "URL" })).toHaveAttribute("aria-invalid", "true");
    expect(created).toHaveLength(0);

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "github" } });
    fireEvent.change(screen.getByRole("textbox", { name: "URL" }), { target: { value: "https://mcp.example.com/mcp" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create agent" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0].mcp_servers).toEqual([{ name: "github", type: "url", url: "https://mcp.example.com/mcp" }]);
  });
});

describe("New agent: app sign-in", () => {
  it("is finished by its own window, not by a sign-in from another tab", async () => {
    const popup = { closed: false, location: { href: "" }, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    let callback = "";
    server.use(
      http.get("*/v1/composio/status", () => HttpResponse.json({ configured: true })),
      http.get("*/v1/vaults", () => HttpResponse.json({ data: [{ id: "vlt_1", name: "Connected Apps" }] })),
      http.post("*/v1/vaults/vlt_1/credentials/composio_accounts/link", async ({ request }) => {
        callback = ((await request.json()) as { callback_url: string }).callback_url;
        return HttpResponse.json({ redirect_url: "https://connect.example/x", connected_account_id: "ca_1", auth_config_id: "ac_1" });
      }),
    );
    const finished = (flow_id: string | null) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: window.location.origin,
            data: { type: "composio_auth_complete", toolkit: new URL(callback).searchParams.get("toolkit"), flow_id },
          }),
        );
      });
    renderCreate();
    await pickBlank();
    fireEvent.click(screen.getByRole("tab", { name: /Apps/ }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Connect account" })[0]).toBeEnabled());
    fireEvent.click(screen.getAllByRole("button", { name: "Connect account" })[0]);
    expect(await screen.findByRole("button", { name: "Finish sign-in" })).toBeInTheDocument();

    finished("another-tab");
    expect(screen.queryByRole("button", { name: "Connected" })).not.toBeInTheDocument();
    finished(new URL(callback).searchParams.get("flow"));
    expect(screen.getByRole("button", { name: "Connected" })).toBeInTheDocument();
    vi.restoreAllMocks();
  });
});
