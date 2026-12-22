import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposioCallback } from "./ComposioCallback";

vi.mock("@/lib/theme", () => ({ useTheme: () => ({ effective: "light", setTheme: () => undefined }) }));

const open = (query: string) => {
  window.history.replaceState(null, "", `/composio/callback${query}`);
  render(
    <TooltipProvider>
      <ComposioCallback />
    </TooltipProvider>,
  );
  return screen.getByRole("heading", { level: 1 }).textContent;
};

beforeEach(() => void vi.spyOn(window, "close").mockImplementation(() => undefined));

describe("the page an app's sign-in lands on", () => {
  it.each(["?toolkit=slack&keep_open=1", "?keep_open=1", "?toolkit=slack&status=failed"])("does not report a connection for %s", (query) => {
    expect(open(query)).toBe("No sign-in result");
    expect(document.body).not.toHaveTextContent(/is connected|complete/i);
  });

  it.each(["&connected_account_id=ca_1&status=success", "&connectedAccountId=ca_1", "&oauth=success&service=slack"])(
    "says the sign-in finished for %s, and leaves the verdict to the page that asked",
    (result) => {
      expect(open(`?toolkit=slack${result}`)).toBe("Slack sign-in finished");
    },
  );

  it("still shows a reported error", () => {
    expect(open("?toolkit=slack&error=access_denied")).toBe("The connection failed");
    expect(screen.getByText("access_denied")).toBeInTheDocument();
  });
});
