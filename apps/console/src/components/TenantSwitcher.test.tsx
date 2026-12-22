// Which workspace a tab works in. The choice is shared between tabs only as
// the default for a new one: a switch in one tab must not redirect what
// another tab, still showing the old workspace, writes.
import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { http, HttpResponse } from "msw";

import { TooltipProvider } from "@/components/ui/tooltip";
import { ACTIVE_TENANT_KEY, getActiveTenantId, setActiveTenantId, useApi } from "../lib/api";
import { server } from "../mocks/server";
import { TenantSwitcher } from "./TenantSwitcher";

const TENANTS = [
  { id: "a", name: "Alpha", role: "owner" },
  { id: "b", name: "Beta", role: "member" },
];
let writes: Array<string | null> = [];

beforeEach(() => {
  setActiveTenantId(null);
  writes = [];
  server.use(
    http.get("*/v1/me/tenants", () => HttpResponse.json({ data: TENANTS })),
    http.get("*/v1/me", () => HttpResponse.json({ user: null, tenant: { id: "b", name: "Beta" } })),
    http.post("*/v1/vaults", ({ request }) => {
      writes.push(request.headers.get("x-active-tenant"));
      return HttpResponse.json({ id: "v1" });
    }),
  );
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <TooltipProvider>{children}</TooltipProvider>
  </QueryClientProvider>
);
/** Another tab switched: it can only change what tabs share. */
const otherTabSwitchesTo = (id: string) => {
  localStorage.setItem(ACTIVE_TENANT_KEY, id);
  window.dispatchEvent(new StorageEvent("storage", { key: ACTIVE_TENANT_KEY, newValue: id }));
};

describe("the workspace of a tab", () => {
  it("stays the one it shows when another tab switches", async () => {
    setActiveTenantId("a");
    render(<TenantSwitcher />, { wrapper });
    expect(await screen.findByText("Alpha")).toBeInTheDocument();
    const { result } = renderHook(() => useApi());

    otherTabSwitchesTo("b");
    await result.current.api("/v1/vaults", { method: "POST", body: "{}" });

    expect(writes).toEqual(["a"]);
    expect(screen.getByText("Alpha")).toBeInTheDocument();
  });

  it("does not follow another tab's choice while it has none of its own", () => {
    expect(getActiveTenantId()).toBeNull();
    otherTabSwitchesTo("b");
    expect(getActiveTenantId()).toBeNull();
  });

  it("starts, in a new tab, as the one chosen last", () => {
    otherTabSwitchesTo("b");
    expect(getActiveTenantId()).toBe("b");
  });

  it("is the one just created, although the list on screen does not have it yet", async () => {
    server.use(http.post("*/v1/tenants", () => HttpResponse.json({ id: "new", name: "New", role: "owner" })));
    setActiveTenantId("a");
    render(<TenantSwitcher />, { wrapper });
    await screen.findByText("Alpha");
    fireEvent.keyDown(screen.getByRole("button", { name: "Switch workspace" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Create workspace" }));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "New" } });
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));

    await waitFor(() => expect(localStorage.getItem(ACTIVE_TENANT_KEY)).toBe("new"));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(getActiveTenantId()).toBe("new");
  });

  it("settles on the workspace the server resolved, not the first of the list", async () => {
    render(<TenantSwitcher />, { wrapper });
    expect(await screen.findByText("Beta")).toBeInTheDocument();
    await waitFor(() => expect(getActiveTenantId()).toBe("b"));
  });
});
