import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router";

import { AppShell } from "./AppShell";

// Only the panel around the page is under test.
const Nothing = vi.hoisted(() => () => null);
vi.mock("./AppSidebar", () => ({ AppSidebar: Nothing }));
vi.mock("./CommandPalette", () => ({ CommandPalette: Nothing }));
vi.mock("./NavigationProgress", () => ({ NavigationProgress: Nothing }));
vi.mock("./sessions/NewSessionDialog", () => ({ NewSessionHost: Nothing }));
vi.mock("./IMessageOnboarding", () => ({ IMessageOnboarding: Nothing }));
vi.mock("./TelegramOnboarding", () => ({ TelegramOnboarding: Nothing }));
vi.mock("./TenantSwitcher", () => ({ useActiveWorkspace: Nothing }));
vi.mock("../lib/auth", () => ({ useAuth: () => ({ isAuthenticated: true, isLoading: false, user: null }) }));

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps one scroll listener on the page, however often it is scrolled, and none after leaving it", async () => {
  const live = new Map<EventTarget, number>();
  const count = (el: EventTarget, type: string, by: number) => type === "scroll" && live.set(el, (live.get(el) ?? 0) + by);
  const add = HTMLElement.prototype.addEventListener;
  const remove = HTMLElement.prototype.removeEventListener;
  vi.spyOn(HTMLElement.prototype, "addEventListener").mockImplementation(function (this: HTMLElement, ...args: Parameters<typeof add>) {
    count(this, args[0], 1);
    add.apply(this, args);
  });
  vi.spyOn(HTMLElement.prototype, "removeEventListener").mockImplementation(function (this: HTMLElement, ...args: Parameters<typeof remove>) {
    count(this, args[0], -1);
    remove.apply(this, args);
  });

  const router = createMemoryRouter([{ element: <AppShell />, children: [{ path: "*", element: <p>page</p> }] }], { initialEntries: ["/sessions"] });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const main = (await screen.findByText("page")).closest("main")!;
  for (const top of [50, 0, 50, 0, 50]) {
    main.scrollTop = top;
    fireEvent.scroll(main);
  }
  expect(live.get(main)).toBe(1);

  await act(() => router.navigate("/files"));
  expect(live.get(main)).toBe(0);
  expect(live.get(screen.getByText("page").closest("main")!)).toBe(1);
});
