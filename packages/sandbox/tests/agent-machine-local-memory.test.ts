// An agent's own computer without an S3/R2 memory bucket keeps its memory
// stores on its own persistent disk instead of failing the turn; a
// per-session box (thrown away after the session) still requires the bucket.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentMachineManager } from "../src/machines/manager";
import { InMemoryAgentMachineStore } from "../src/machines/ports";
import type { AgentMachineSpec } from "../src/machines/ports";
import { DaytonaSandbox } from "../src/adapters/daytona";
import { FakeDaytona, fakeDaytonaModule } from "./fake-daytona";

const spec: AgentMachineSpec = {
  image: "node:22-bookworm", workdir: "/workspace", aptPackages: [],
  bootstrapTools: false, browser: false, idleStopMinutes: 30, sdkMode: "tools_only",
};
const managers: AgentMachineManager[] = [];
afterEach(async () => { await Promise.all(managers.splice(0).map((m) => m.dispose())); });

function fixture() {
  const store = new InMemoryAgentMachineStore();
  const fake = new FakeDaytona();
  const manager = new AgentMachineManager({ store, daytonaModule: fakeDaytonaModule(fake), apiKey: "test", tickIntervalMs: 0, bootstrap: vi.fn(async () => {}) });
  managers.push(manager);
  const warnings: string[] = [];
  const adapter = (sessionId: string) => new DaytonaSandbox({
    sessionId,
    box: manager.provider({ tenantId: "tenant-a", agentId: "agent-a", sessionId, spec }),
    daytonaModule: fakeDaytonaModule(fake),
    logger: { log() {}, warn(m: string) { warnings.push(m); } },
  });
  return { fake, adapter, warnings };
}

describe("agent computer memory without an S3 bucket", () => {
  it("mounts the store on the computer's disk and keeps it across sessions", async () => {
    const { adapter, warnings } = fixture();
    const a = adapter("sess-a");
    await a.mountMemoryStore({ storeName: "notes", storeId: "store-1", readOnly: false });
    await a.writeFile("/mnt/memory/notes/prefs.md", "likes tea");
    const b = adapter("sess-b");
    await b.mountMemoryStore({ storeName: "notes", storeId: "store-1", readOnly: false });
    expect(await b.readFile("/mnt/memory/notes/prefs.md")).toBe("likes tea");
    expect(warnings.filter((w) => w.includes("own disk")).length).toBeGreaterThan(0);
  });

  it("records the memory and outputs mounts at session setup and creates them on first use", async () => {
    const { fake, adapter } = fixture();
    const a = adapter("sess-a");
    await a.mountMemoryStore({ storeName: "notes", storeId: "store-1", readOnly: false });
    await a.mountSessionOutputs({ tenantId: "tenant-a", sessionId: "sess-a" });
    // Session setup alone never creates (or starts) the agent's computer.
    expect(fake.createCalls).toHaveLength(0);
    const out = await a.exec(`test -d /mnt/memory/notes && test -d ${a.sessionOutputsPath()} && echo mounted`);
    expect(out).toBe("mounted");
    expect(fake.createCalls).toHaveLength(1);
    // A file tool reaches the mount directly too.
    await a.writeFile("/mnt/memory/notes/prefs.md", "likes tea");
    expect(await a.readFile("/mnt/memory/notes/prefs.md")).toBe("likes tea");
  });

  it("fails the operation when a deferred mount cannot be created, and retries it on the next one", async () => {
    const { fake, adapter } = fixture();
    // Another session already created the computer.
    await adapter("sess-b").writeFile("/workspace/x.txt", "x");
    const sb = [...fake.sandboxes.values()][0];
    const a = adapter("sess-a");
    await a.mountMemoryStore({ storeName: "notes", storeId: "store-1", readOnly: false });
    const real = sb.process.executeCommand.bind(sb.process);
    let failed = 0;
    const spy = vi.spyOn(sb.process, "executeCommand").mockImplementation(async (command, ...rest) => {
      if (!failed && command.includes("/mnt/memory/notes")) {
        failed++;
        return { exitCode: 1, result: "disk full", artifacts: { stdout: "disk full" } };
      }
      return real(command, ...rest);
    });
    await expect(a.readFile("/workspace/x.txt")).rejects.toThrow(/memory mount/);
    expect(await a.readFile("/workspace/x.txt")).toBe("x");
    expect(await a.exec("test -d /mnt/memory/notes && echo ok")).toBe("ok");
    expect(failed).toBe(1);
    spy.mockRestore();
  });

  it("still requires the bucket for a per-session box", async () => {
    const fake = new FakeDaytona();
    const a = new DaytonaSandbox({ sessionId: "sess-1", apiKey: "k", daytonaModule: fakeDaytonaModule(fake), logger: { log() {}, warn() {} } });
    await expect(a.mountMemoryStore({ storeName: "notes", storeId: "store-1", readOnly: false })).rejects.toThrow(/S3\/R2 bucket/);
  });
});
