import { describe, expect, it } from "vitest";

import { readFailure } from "./failures";

// The words packages/sandbox/src/adapters/daytona-types.ts sends, as they
// reach the session: alone, or wrapped by the memory store that could not be mounted.
const FULL =
  "Sandbox unavailable: this workspace's sandbox storage is full, so a sandbox could not be started and nothing was run. " +
  "A workspace owner can free space by deleting agents and sessions that are no longer needed (their sandboxes and computers are deleted with them), " +
  "or ask the operator of this deployment to raise the sandbox storage limit. Then try again.";

describe("readFailure", () => {
  it.each([FULL, `mountMemoryStore Team notes failed: ${FULL}`])("reads a full sandbox store as that, not as an overloaded model", (error) => {
    const reading = readFailure(error);
    expect(reading.cause).toBe("This workspace's sandbox storage is full, so nothing was run.");
    expect(reading.next).toMatch(/workspace owner can free space by deleting agents and sessions/);
    expect(reading).toMatchObject({ auth: false, quota: false, raw: error, rawLabel: "Error details" });
  });

  it("tells the other sandbox limits apart", () => {
    expect(readFailure("Sandbox unavailable: this workspace's sandbox CPU/memory allowance is fully in use, so …").cause).toMatch(/CPU and memory/);
    expect(readFailure("Sandbox unavailable: this workspace has reached its sandbox limit, so …").cause).toMatch(/reached its sandbox limit/);
    expect(readFailure("Sandbox unavailable: something new").cause).toBe("The sandbox could not be started, so nothing was run.");
  });

  it("still reads an overloaded provider as one", () => {
    for (const error of ["529 Overloaded", "503 Service Unavailable", '529 {"type":"error","error":{"type":"overloaded_error"}}']) {
      const reading = readFailure(error);
      expect(reading.cause).toBe("The model provider was overloaded and did not answer.");
      expect(reading.rawLabel).toBe("Provider response");
    }
  });

  it("does not call a failure it cannot place the provider's response", () => {
    const reading = readFailure(`The runtime gave up. ${"x".repeat(200)}`);
    expect(reading.cause).toBeUndefined();
    expect(reading.rawLabel).toBe("Error details");
  });
});
