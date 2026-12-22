// The built-in agent tools against sandboxes that time out, lose their box or
// hand back bytes. Local subprocesses and fakes only.
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSubprocessSandbox } from "@open-managed-agents/sandbox/adapters/local-subprocess";
import { buildTools, getEnabledTools } from "@open-managed-agents/agent/harness/tools";

type Tool = {
  execute: (args: unknown, options?: unknown) => Promise<unknown>;
  toModelOutput?: (o: { output: unknown }) => unknown;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const agent = { id: "a", name: "a", model: "mock", system: "", tools: [{ type: "agent_toolset_20260401" }] };

async function toolsFor(sandbox: unknown): Promise<Record<string, Tool>> {
  return (await buildTools(agent as never, sandbox as never)) as unknown as Record<string, Tool>;
}

const dirs: string[] = [];
function localSandbox() {
  const dir = mkdtempSync(join(tmpdir(), "oma-builtin-tools-"));
  dirs.push(dir);
  return { dir, sandbox: new LocalSubprocessSandbox({ workdir: dir, logger: { warn() {}, log() {} } }) };
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("bash", () => {
  it("ends with an error when the box is gone and its output cannot be read", async () => {
    const { bash } = await toolsFor({
      startProcess: async () => ({
        id: "p", pid: 1, kill: async () => {}, getStatus: async () => "failed",
        getLogs: async () => { throw new Error("sandbox abc has been deleted"); },
      }),
    });
    const out = await Promise.race([bash.execute({ command: "make", timeout: 5_000 }), sleep(1_500).then(() => "still pending")]);
    expect(out).toMatch(/^exit=1\n/);
    expect(out).toContain("sandbox abc has been deleted");
  });

  it("ends when reading the output of a finished command never returns", async () => {
    vi.useFakeTimers();
    const { bash } = await toolsFor({
      startProcess: async () => ({
        id: "p", pid: 1, exitCode: 0, kill: async () => {}, getStatus: async () => "completed",
        getLogs: () => new Promise(() => {}),
      }),
    });
    const settled = vi.fn();
    void bash.execute({ command: "make", timeout: 1_000 }).then(settled);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toHaveBeenCalledTimes(1);
    // It finished in time, so this is not a timeout.
    expect(settled.mock.calls[0][0]).toMatch(/^exit=0\n.*could not be read/);
  });

  it("can still be stopped while the output is being read", async () => {
    const { bash } = await toolsFor({
      startProcess: async () => ({
        id: "p", pid: 1, exitCode: 0, kill: async () => {}, getStatus: async () => "completed",
        getLogs: () => new Promise(() => {}),
      }),
    });
    const ctrl = new AbortController();
    const run = bash.execute({ command: "make", timeout: 60_000 }, { abortSignal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 50);
    await expect(run).rejects.toThrow(/interrupted/i);
  }, 5_000);

  it("a command that ignores TERM stops working when it times out", async () => {
    const { dir, sandbox } = localSandbox();
    const { bash } = await toolsFor(sandbox);
    const out = await bash.execute({ command: `trap '' TERM; echo partial; sleep 2; touch ${dir}/marker`, timeout: 300 });
    expect(out).toMatch(/^exit=143\nCommand timed out/);
    expect(out).toContain("partial");
    await sleep(2_500);
    expect(existsSync(join(dir, "marker"))).toBe(false);
  }, 15_000);

  it("says so when a timed-out command could not be stopped", async () => {
    vi.useFakeTimers();
    const { bash } = await toolsFor({
      startProcess: async () => ({
        id: "p", pid: 1, kill: async () => {}, getStatus: async () => "running",
        getLogs: async () => ({ stdout: "half", stderr: "" }),
      }),
    });
    const settled = vi.fn();
    void bash.execute({ command: "make", timeout: 1_000 }).then(settled);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled.mock.calls[0][0]).toMatch(/^exit=143\nCommand timed out.*may still be running[\s\S]*half/);
  });
});

describe("read", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
  const b64 = Buffer.from(png).toString("base64");

  it.each([["png", "image-data", "image/png"], ["pdf", "file-data", "application/pdf"]])(
    "hands a .%s to the model as %s",
    async (ext, type, mediaType) => {
      const { read } = await toolsFor({
        readFileBytes: async () => png,
        exec: async () => { throw new Error("must read the bytes directly"); },
      });
      const output = await read.execute({ file_path: `/workspace/test.${ext}` });
      expect(read.toModelOutput!({ output })).toEqual({ type: "content", value: [{ type, data: b64, mediaType }] });
    },
  );

  it.each([["bare output", b64], ["exit prefix", `exit=0\n${b64}\n`]])(
    "falls back to a shell read on a sandbox without byte reads (%s)",
    async (_name, raw) => {
      const { read } = await toolsFor({ exec: async () => raw });
      const output = await read.execute({ file_path: "/workspace/test.png" });
      expect(read.toModelOutput!({ output })).toMatchObject({ value: [{ type: "image-data", data: b64 }] });
    },
  );

  it.each([["No such file\n[exit 1]"], ["[error: provider unavailable]"], ["exit=1\nNo such file"]])(
    "reports a failed shell read as an error: %j",
    async (raw) => {
      const { read } = await toolsFor({ exec: async () => raw });
      expect(await read.execute({ file_path: "/workspace/test.png" })).toMatch(/^Error/);
    },
  );
});

describe("edit", () => {
  it.each(["$&", "$1", "$$", "$`", "$'"])("inserts %s literally", async (new_string) => {
    const { dir, sandbox } = localSandbox();
    await sandbox.writeFile("/workspace/f.txt", "x=OLD;");
    const { edit } = await toolsFor(sandbox);
    await edit.execute({ file_path: "/workspace/f.txt", old_string: "OLD", new_string });
    expect(await sandbox.readFile("/workspace/f.txt")).toBe(`x=${new_string};`);
    expect(existsSync(dir)).toBe(true);
  });
});

describe("tool selection", () => {
  it("keeps every tool off when the toolset's default is off and it lists no configs", () => {
    const off = [{ type: "agent_toolset_20260401", default_config: { enabled: false } }];
    expect([...getEnabledTools(off as never)]).toEqual([]);
    expect([...getEnabledTools(off as never, { browserByDefault: true })]).toEqual([]);
    const on = [{ type: "agent_toolset_20260401", default_config: { enabled: true } }];
    expect(getEnabledTools(on as never).has("bash")).toBe(true);
  });
});

describe("glob and grep", () => {
  it("grep says whether something matched, on a sandbox without the exit= prefix", async () => {
    const { dir, sandbox } = localSandbox();
    writeFileSync(join(dir, "a.txt"), "one needle\nneedle two\n");
    writeFileSync(join(dir, "b.txt"), "nothing\n");
    const { grep } = await toolsFor(sandbox);
    expect(await grep.execute({ pattern: "needle", path: dir })).toBe(`Found 1 file\n${dir}/a.txt`);
    expect(await grep.execute({ pattern: "absent", path: dir })).toBe("No matches found");
    expect(await grep.execute({ pattern: "needle", path: dir, output_mode: "content" })).toBe(
      `${dir}/a.txt:1:one needle\n${dir}/a.txt:2:needle two`,
    );
    expect(await grep.execute({ pattern: "needle", path: `${dir}/missing` })).toMatch(/^Error: grep exited with code 2/);
  });

  it("does not report a sandbox that could not run grep as no matches", async () => {
    const { grep } = await toolsFor({
      exec: async () => "grep",
      execWithStatus: async () => ({ exitCode: 1, output: "[error: provider unavailable]" }),
    });
    expect(await grep.execute({ pattern: "x" })).toContain("provider unavailable");
  });

  it("glob counts its files and says when there are none", async () => {
    let output = "src/a.ts\nsrc/b.ts\n";
    const { glob } = await toolsFor({ exec: async () => output, execWithStatus: async () => ({ exitCode: 0, output }) });
    expect(await glob.execute({ pattern: "**/*.ts" })).toBe("Found 2 files\nsrc/a.ts\nsrc/b.ts");
    output = "";
    expect(await glob.execute({ pattern: "**/*.ts" })).toBe("No files matched the pattern");
  });
});
