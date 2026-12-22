import { useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";

import { TooltipProvider } from "@/components/ui/tooltip";

/** Stands in for AppShell: gives a page the slot its header is drawn into. */
function Shell() {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div ref={setSlot} />
      <Outlet context={{ pageHeaderSlot: slot, topLevel: true }} />
    </>
  );
}

/** A routed page with its header, in its own query cache. */
export function InShell({ children, at = "/" }: { children: ReactNode; at?: string }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  const [router] = useState(() => createMemoryRouter([{ element: <Shell />, children: [{ path: "*", element: children }] }], { initialEntries: [at] }));
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}
