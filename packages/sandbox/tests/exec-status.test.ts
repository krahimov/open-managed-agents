// What a command's end looks like to the host: the text form the tools read
// (exec) and the structured form the HTTP exec route reports (execWithStatus).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandExitError } from "e2b";
import { LocalSubprocessSandbox } from "../src/adapters/local-subprocess";
import { DaytonaSandbox } from "../src/adapters/daytona";
import { E2BSandboxExecutor } from "../src/adapters/e2b";
import { BoxRunSandbox } from "../src/adapters/boxrun";
import { LiteBoxSandbox } from "../src/adapters/litebox";
import { FakeDaytona, fakeDaytonaModule } from "./fake-daytona";

const silent = { log() {}, warn() {} };

describe("LocalSubprocessSandbox", () => {
  let dir: string;
  let sandbox: LocalSubprocessSandbox;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "oma-exec-status-"));
    sandbox = new LocalSubprocessSandbox({ workdir: dir, logger: silent });
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("reports the exit code apart from the output", async () => {
    expect(await sandbox.execWithStatus("echo exit=0; echo '[exit 0]'; exit 17")).toEqual({ exitCode: 17, output: "exit=0\n[exit 0]" });
    expect(await sandbox.execWithStatus("echo '[exit 3]'")).toEqual({ exitCode: 0, output: "[exit 3]" });
    expect(await sandbox.exec("echo hi; exit 17")).toBe("hi\n[exit exit=17]");
  });

  it("reports a timeout as a failure, also when the command exits 0 on TERM", async () => {
    expect((await sandbox.execWithStatus("sleep 5", 100)).exitCode).toBe(143);
    expect((await sandbox.execWithStatus("trap 'exit 0' TERM; sleep 5 & wait", 100)).exitCode).toBe(143);
  });

  it("keeps characters that arrive split across chunks", async () => {
    const euro = "printf '\\342'; sleep 0.1; printf '\\202\\254'";
    expect(await sandbox.exec(euro)).toBe("€");
    const proc = (await sandbox.startProcess(`${euro}; (${euro}) >&2`))!;
    await vi.waitFor(async () => expect(await proc.getStatus()).toBe("completed"), 3_000);
    expect(await proc.getLogs()).toEqual({ stdout: "€", stderr: "€" });
  });
});

describe("DaytonaSandbox", () => {
  it("reports exit codes, provider failures and refused commands", async () => {
    const fake = new FakeDaytona();
    const a = new DaytonaSandbox({ sessionId: "s", apiKey: "k", daytonaModule: fakeDaytonaModule(fake), logger: silent, bootstrapTools: false });
    expect(await a.execWithStatus("echo '[exit 0]'; exit 4")).toEqual({ exitCode: 4, output: "[exit 0]" });
    expect(await a.execWithStatus("echo fine")).toEqual({ exitCode: 0, output: "fine" });
    expect(await a.execWithStatus("fallocate -l 1G x")).toMatchObject({ exitCode: 1, output: expect.stringContaining("blocked") });
    [...fake.sandboxes.values()][0].process.executeCommand = async () => { throw new Error("provider unavailable"); };
    expect(await a.execWithStatus("echo x")).toMatchObject({ exitCode: 1, output: expect.stringContaining("provider unavailable") });
  });
});

describe("E2BSandboxExecutor", () => {
  const exitError = () => new CommandExitError({ exitCode: 3, error: "exit status 3", stdout: "out", stderr: "bad" });

  it("turns the SDK's nonzero-exit rejection into a failed process", async () => {
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onRejection);
    try {
      const sb = new E2BSandboxExecutor({ commands: { run: async () => ({ pid: 34, kill: async () => {}, wait: async () => { throw exitError(); } }) } } as never, { logger: silent });
      const proc = (await sb.startProcess("false"))!;
      await new Promise((r) => setTimeout(r, 20));
      expect(rejections).toEqual([]);
      expect(await proc.getStatus()).toBe("error");
      expect((proc as { exitCode?: number }).exitCode).toBe(3);
      expect(await proc.getLogs()).toEqual({ stdout: "out", stderr: "bad" });
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("settles as an error when the connection to the command is lost", async () => {
    const sb = new E2BSandboxExecutor({ commands: { run: async () => ({ pid: 34, kill: async () => {}, wait: async () => { throw new Error("deadline exceeded"); } }) } } as never, { logger: silent });
    const proc = (await sb.startProcess("sleep 100"))!;
    await new Promise((r) => setTimeout(r, 5));
    expect(await proc.getStatus()).toBe("error");
    expect((await proc.getLogs()).stderr).toContain("deadline exceeded");
  });

  it("reports a nonzero foreground command instead of throwing", async () => {
    const sb = new E2BSandboxExecutor({ commands: { run: async () => { throw exitError(); } } } as never, { logger: silent });
    expect(await sb.exec("false")).toBe("out\nbad\n[exit 3]");
    expect(await sb.execWithStatus("false")).toEqual({ exitCode: 3, output: "out\nbad" });
  });
});

describe("BoxRunSandbox", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  function boxrun(opts = {}, exit = '{"exit_code":5}') {
    const timeouts: number[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/boxes")) return Response.json({ box_id: "b" });
      if (url.endsWith("/exec")) {
        timeouts.push(JSON.parse(String(init?.body)).timeout_seconds);
        return Response.json({ execution_id: "e" });
      }
      return new Response(`event: stdout\ndata: {"data":"${btoa("hi\n")}"}\n\nevent: exit\ndata: ${exit}\n\n`);
    });
    return { timeouts, sandbox: new BoxRunSandbox({ baseUrl: "http://boxrun.test", logger: silent, ...opts }) };
  }

  it("sends the millisecond limit as whole seconds", async () => {
    const { sandbox, timeouts } = boxrun({ defaultTimeoutSecs: 42 });
    await sandbox.exec("true", 1500);
    await sandbox.exec("true", 20);
    await sandbox.exec("true", 120_000);
    await sandbox.exec("true");
    expect(timeouts).toEqual([2, 1, 120, 42]);
  });

  it("reports the exit code, and a missing one as a failure", async () => {
    expect(await boxrun().sandbox.execWithStatus("x")).toEqual({ exitCode: 5, output: "hi\n" });
    expect((await boxrun({}, "{}").sandbox.execWithStatus("x")).exitCode).toBe(1);
  });
});

describe("LiteBoxSandbox", () => {
  it("reports exit codes and provider failures", async () => {
    const sandbox = new LiteBoxSandbox({ sessionId: "s", logger: silent } as never);
    const exec = vi.fn(async () => ({ stdout: "[exit 0]\n", stderr: "", exitCode: 9 }));
    (sandbox as unknown as { ensureBox: () => Promise<unknown> }).ensureBox = async () => ({ exec });
    expect(await sandbox.execWithStatus("x")).toEqual({ exitCode: 9, output: "[exit 0]" });
    exec.mockRejectedValueOnce(new Error("vm died"));
    expect(await sandbox.execWithStatus("x")).toEqual({ exitCode: 1, output: "[error: vm died]" });
  });
});
