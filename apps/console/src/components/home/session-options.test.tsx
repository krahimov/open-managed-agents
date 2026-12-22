import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { AgentRecord } from "../../types/agent";
import { useSessionOptions } from "./session-options";

const agent = {
  id: "agent_1",
  _oma: { default_environment_id: "env_1", default_vault_ids: ["v1", "v2"] },
} as unknown as AgentRecord;

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);
const options = () => renderHook(() => useSessionOptions(agent), { wrapper }).result;

describe("the vaults a session is started with", () => {
  it("an unchecked default vault is kept out of the session", () => {
    const result = options();
    act(() => result.current.toggleVault("v1"));
    expect(result.current.requestBody()).toMatchObject({ vault_ids: ["v2"], include_default_vaults: false });
    // None at all is a choice too: it must not read as "the defaults".
    act(() => result.current.toggleVault("v2"));
    expect(result.current.requestBody()).toMatchObject({ vault_ids: [], include_default_vaults: false });
  });

  it("the defaults, with or without another vault, are sent as before", () => {
    const result = options();
    expect(result.current.requestBody()).not.toHaveProperty("include_default_vaults");
    act(() => result.current.toggleVault("v3"));
    expect(result.current.requestBody()).toMatchObject({ vault_ids: ["v1", "v2", "v3"] });
    expect(result.current.requestBody()).not.toHaveProperty("include_default_vaults");
  });
});
