import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";

import { server } from "../../mocks/server";
import { EnvironmentEditDialog, type EnvironmentEditTab } from "./EnvironmentEditDialog";
import { buildSandboxConfig, networkSummary, rowsToMetadata, type Environment } from "./environment";

vi.mock("../../lib/clerk-auth", () => ({ getClerkBearerToken: vi.fn(async () => null) }));

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const computer = {
  provider: "daytona",
  scope: "agent",
  snapshot: "desk",
  browser: false,
  desktop: true,
  idle_stop_minutes: 5,
  sdk_mode: "tools",
};
const env = {
  id: "env_1",
  name: "Desk",
  description: "old",
  config: { type: "cloud", sandbox: computer, networking: { type: "limited", allowed_hosts: ["qa.example.com"] } },
  metadata: { enabled: false, priority: 3, settings: { team: "QA" }, team: "ops" },
  created_at: "2026-11-01T00:00:00Z",
} as unknown as Environment;

function show(opts: { env?: Environment; tab?: EnvironmentEditTab; support?: unknown; unanswered?: boolean } = {}) {
  const saved: Array<Record<string, unknown>> = [];
  server.use(
    http.get("*/v1/server_features", () =>
      opts.unanswered ? new HttpResponse(null, { status: 500 }) : HttpResponse.json({ features: [], ...(opts.support ? { environment_support: opts.support } : {}) }),
    ),
    http.put("*/v1/environments/env_1", async ({ request }) => {
      saved.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json(env);
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <EnvironmentEditDialog env={opts.env ?? env} tab={opts.tab} open onClose={() => {}} onSaved={() => {}} />
    </QueryClientProvider>,
  );
  const save = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    return saved[0] as { description?: unknown; metadata: unknown; config: { sandbox: unknown } };
  };
  return { save };
}

describe("Edit environment: what an unrelated edit leaves alone", () => {
  it("keeps the agent computer's settings and the metadata's types when only the name changes", async () => {
    const { save } = show();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Desk 2" } });
    const body = await save();
    expect(body.config.sandbox).toEqual(computer);
    expect(body.metadata).toEqual(env.metadata);
  });

  it("clearing the description clears it, instead of leaving it out", async () => {
    const { save } = show();
    fireEvent.change(screen.getByDisplayValue("old"), { target: { value: "" } });
    expect((await save()).description).toBeNull();
  });
});

describe("environment helpers", () => {
  it("an edited metadata value keeps its type when the text still reads as one", () => {
    const original = { priority: 3, enabled: true, label: "x" };
    const rows = [
      { key: "priority", value: "4" },
      { key: "enabled", value: "soon" },
      { key: "label", value: "5" },
      { key: "added", value: "7" },
    ];
    expect(rowsToMetadata(rows, original)).toEqual({ priority: 4, enabled: "soon", label: "5", added: "7" });
  });

  it("clearing a field the editor owns still removes it", () => {
    expect(buildSandboxConfig({ provider: "daytona", image: "", workdir: "/w", max_file_bytes: 9 }, "", "")).toEqual({
      provider: "daytona",
      workdir: "/w",
    });
  });

  it("moving off Daytona drops the agent computer, which no other provider can start", () => {
    expect(buildSandboxConfig({ ...computer, provider: "e2b" } as never, "", "")).toEqual({ provider: "e2b" });
    // No provider named: the server's own default applies, which may be Daytona.
    const { provider: _p, ...unset } = computer;
    expect(buildSandboxConfig(unset as never, "", "")).toEqual(unset);
  });

  it("does not call a network limited where the sandbox is not", () => {
    expect(networkSummary(env).label).toBe("1 allowed host");
    expect(networkSummary(env, "proxy").label).toBe("1 allowed host");
    expect(networkSummary(env, "web_fetch")).toMatchObject({ limited: true, enforced: false, label: "Limit not enforced" });
  });
});

describe("Edit environment: what this server applies", () => {
  it("says a limited network only binds web_fetch, and turns off the switches that do nothing", async () => {
    show({ tab: "network", support: { limited_networking: "web_fetch", packages: false } });
    expect(await screen.findByText("This server does not limit the sandbox's network")).toBeInTheDocument();
    expect(screen.queryByText("Only the hosts you list can be reached.")).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /Allow MCP server/ })).toBeDisabled();
    expect(screen.getByRole("switch", { name: /Allow package manager/ })).toBeDisabled();
  });

  it("says a proxy can be gone around", async () => {
    show({ tab: "network", support: { limited_networking: "proxy", packages: false } });
    expect(await screen.findByText("The limit covers traffic that uses the proxy")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /Allow MCP server/ })).toBeEnabled();
  });

  it("says packages are not installed", async () => {
    show({ tab: "packages", support: { limited_networking: "web_fetch", packages: false } });
    expect(await screen.findByText("This server does not install these packages")).toBeInTheDocument();
    expect(screen.queryByText(/Installed when the sandbox is built/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add package manager" })).toBeDisabled();
  });

  it("keeps the promises on a server that applies both and says nothing (Cloudflare)", async () => {
    show({ tab: "network" });
    expect(await screen.findByText("Only the hosts you list can be reached.")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /Allow MCP server/ })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("promises no isolation or packages while the server has not said what it applies", async () => {
    show({ tab: "network", unanswered: true });
    expect(await screen.findByText(/not confirmed that this server enforces the limit/)).toBeInTheDocument();
    expect(screen.queryByText("Only the hosts you list can be reached.")).not.toBeInTheDocument();
  });

  it("does not claim packages are installed while the server has not said so", async () => {
    show({ tab: "packages", unanswered: true });
    expect(await screen.findByText(/not confirmed that this server installs packages/)).toBeInTheDocument();
    expect(screen.queryByText(/Installed when the sandbox is built/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add package manager" })).toBeEnabled();
  });
});
