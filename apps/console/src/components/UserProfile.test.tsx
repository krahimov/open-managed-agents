// Sign out ends the session of the provider that made it: Clerk's in a Clerk
// build, where the better-auth endpoint is not even mounted.
import { beforeEach, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";

import { TooltipProvider } from "@/components/ui/tooltip";
import { getActiveTenantId, setActiveTenantId } from "../lib/api";
import { server } from "../mocks/server";
import { UserProfile } from "./UserProfile";

const auth = vi.hoisted(() => ({ clerk: true, clerkSignOut: vi.fn(), classicSignOut: vi.fn() }));
vi.mock("../lib/clerk-auth", () => ({
  get clerkEnabled() {
    return auth.clerk;
  },
  signOutOfClerk: auth.clerkSignOut,
  getClerkBearerToken: async () => null,
  useClerkMappedUser: vi.fn(),
}));
vi.mock("../lib/auth-client", () => ({ authClient: { signOut: auth.classicSignOut } }));
vi.mock("../lib/auth", () => ({ useAuth: () => ({ user: { id: "u1", name: "Ada", email: "ada@example.com" } }) }));
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "light", setTheme: vi.fn() }) }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error: toastError } }));

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  auth.clerkSignOut.mockReset().mockResolvedValue(undefined);
  auth.classicSignOut.mockReset().mockResolvedValue({});
  toastError.mockReset();
  setActiveTenantId("tenant-a");
  server.use(http.get("*/v1/me", () => HttpResponse.json({ user: null })));
});

async function signOut() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <UserProfile />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Account menu" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));
}

it("signs a Clerk user out of Clerk and forgets their workspace", async () => {
  auth.clerk = true;
  await signOut();
  await waitFor(() => expect(auth.clerkSignOut).toHaveBeenCalledOnce());
  expect(auth.classicSignOut).not.toHaveBeenCalled();
  await waitFor(() => expect(getActiveTenantId()).toBeNull());
});

it("still signs everyone else out of the classic session", async () => {
  auth.clerk = false;
  await signOut();
  await waitFor(() => expect(auth.classicSignOut).toHaveBeenCalledOnce());
  expect(auth.clerkSignOut).not.toHaveBeenCalled();
});

it("says so when signing out failed, and stays", async () => {
  auth.clerk = true;
  auth.clerkSignOut.mockRejectedValue(new Error("offline"));
  await signOut();
  await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining("still signed in")));
  expect(getActiveTenantId()).toBe("tenant-a");
});
