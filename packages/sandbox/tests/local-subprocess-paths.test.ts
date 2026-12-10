// Virtual sandbox paths in SHELL commands on LocalSubprocessSandbox (Aurra
// QA F03): bash must reach /workspace, /mnt/session/outputs and /mnt/memory
// the same way the read/write tools do (resolvePath), not fail with
// `mkdir: /mnt: Read-only file system` on a dev host.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSubprocessSandbox, rewriteSandboxPaths } from "../src/adapters/local-subprocess";

const DIRS = { workspace: "/w/sess", outputs: "/w/sess/.mnt/session/outputs", memory: "/w/sess/.mnt/memory" };

describe("rewriteSandboxPaths", () => {
  it("maps each virtual root, bare, quoted and in assignments", () => {
    expect(rewriteSandboxPaths("mkdir -p /mnt/session/outputs/r && echo hi > /mnt/session/outputs/r/a.md", DIRS))
      .toBe("mkdir -p /w/sess/.mnt/session/outputs/r && echo hi > /w/sess/.mnt/session/outputs/r/a.md");
    expect(rewriteSandboxPaths("cd '/workspace' && ls \"/workspace/src\"", DIRS))
      .toBe("cd '/w/sess' && ls \"/w/sess/src\"");
    expect(rewriteSandboxPaths("cat /mnt/memory/prefs/a.md", DIRS)).toBe("cat /w/sess/.mnt/memory/prefs/a.md");
    expect(rewriteSandboxPaths("OUT=/mnt/session/outputs python x.py", DIRS))
      .toBe("OUT=/w/sess/.mnt/session/outputs python x.py");
    expect(rewriteSandboxPaths("cd /workspace", DIRS)).toBe("cd /w/sess");
  });

  it("leaves look-alike paths and names alone", () => {
    for (const cmd of [
      "ls /home/me/workspace",
      "curl https://example.com/workspace/x",
      "ls file:///workspace",
      "ls /workspace-old /workspaces",
      "ls /mnt/memory2 /mnt/session/outputs_old",
      "ls ./workspace ~/workspace",
      "echo plain text",
    ]) {
      expect(rewriteSandboxPaths(cmd, DIRS), cmd).toBe(cmd);
    }
  });

  it("never rewrites a replacement again (single pass)", () => {
    const dirs = { workspace: "/data/workspace/sess", outputs: "/data/workspace/sess/.mnt/session/outputs" };
    expect(rewriteSandboxPaths("ls /workspace /mnt/session/outputs", dirs))
      .toBe("ls /data/workspace/sess /data/workspace/sess/.mnt/session/outputs");
  });

  it("skips a null or shell-unsafe target", () => {
    expect(rewriteSandboxPaths("ls /mnt/memory /workspace", { workspace: "/w", memory: null })).toBe("ls /mnt/memory /w");
    expect(rewriteSandboxPaths("ls /workspace", { workspace: "/my dir/w" })).toBe("ls /workspace");
    expect(rewriteSandboxPaths("ls /workspace", { workspace: "/w/$(rm -rf x)" })).toBe("ls /workspace");
  });
});

// The real /mnt root mounts only exist inside the main-node container; on a
// host without them bash must land on the workdir mirrors.
const hostHasRootMounts = existsSync("/mnt/session/outputs") || existsSync("/mnt/memory");

describe.skipIf(hostHasRootMounts)("LocalSubprocessSandbox shell paths", () => {
  let dir: string;
  let workdir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "oma-paths-")));
    workdir = join(dir, "sess");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("bash writes to /mnt/session/outputs land where the write tool reads them", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: { warn: () => {}, log: () => {} } });
    const out = await sb.exec("mkdir -p /mnt/session/outputs/reports && printf 'report' > /mnt/session/outputs/reports/r.md && echo ok");
    expect(out).toBe("ok");
    expect(readFileSync(join(workdir, ".mnt/session/outputs/reports/r.md"), "utf8")).toBe("report");
    expect(await sb.readFile("/mnt/session/outputs/reports/r.md")).toBe("report");
  });

  it("a redirect into /mnt/session/outputs works without a prior mkdir", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: { warn: () => {}, log: () => {} } });
    expect(await sb.exec("echo hi > /mnt/session/outputs/a.txt && cat /mnt/session/outputs/a.txt")).toBe("hi");
  });

  it("/workspace is the session workdir, same as the file tools", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: { warn: () => {}, log: () => {} } });
    await sb.writeFile("/workspace/notes.txt", "from-write-tool");
    expect(await sb.exec("cat /workspace/notes.txt")).toBe("from-write-tool");
    expect(await sb.exec("cd /workspace && pwd -P")).toBe(realpathSync(workdir));
  });

  it("exports the real dirs to scripts", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: { warn: () => {}, log: () => {} } });
    expect(await sb.exec('printf "%s|%s" "$OMA_WORKSPACE_DIR" "$OMA_OUTPUTS_DIR"'))
      .toBe(`${workdir}|${join(workdir, ".mnt/session/outputs")}`);
  });

  it("background processes get the same mapping", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: { warn: () => {}, log: () => {} } });
    const h = await sb.startProcess("echo bg > /mnt/session/outputs/bg.txt");
    for (let i = 0; i < 50 && (await h!.getStatus()) === "running"; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await sb.readFile("/mnt/session/outputs/bg.txt")).toBe("bg\n");
  });
});
