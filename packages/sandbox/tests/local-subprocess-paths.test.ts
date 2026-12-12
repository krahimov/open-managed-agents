// Virtual sandbox paths in SHELL commands on LocalSubprocessSandbox (Aurra
// QA F03): bash must reach /workspace, /mnt/session/outputs and /mnt/memory
// the same way the read/write tools do (resolvePath), not fail with
// `mkdir: /mnt: Read-only file system` on a dev host — WITHOUT rewriting
// literal content (URLs, single-quoted payloads, quoted heredocs, prose).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSubprocessSandbox, rewriteSandboxPaths } from "../src/adapters/local-subprocess";

const DIRS = { workspace: "/w/sess", outputs: "/w/sess/.mnt/session/outputs", memory: "/w/sess/.mnt/memory" };
const rw = (cmd: string) => rewriteSandboxPaths(cmd, DIRS);

describe("rewriteSandboxPaths — translated (the shell opens these as paths)", () => {
  it.each([
    ["echo hi > /mnt/session/outputs/a.md", "echo hi > /w/sess/.mnt/session/outputs/a.md"],
    ["echo hi >/mnt/session/outputs/a.md 2>/workspace/err", "echo hi >/w/sess/.mnt/session/outputs/a.md 2>/w/sess/err"],
    [
      "mkdir -p /mnt/session/outputs/r && cp x /mnt/session/outputs/r/",
      "mkdir -p /w/sess/.mnt/session/outputs/r && cp x /w/sess/.mnt/session/outputs/r/",
    ],
    ["cd /workspace && ls", "cd /w/sess && ls"],
    ["cd /workspace", "cd /w/sess"],
    ["cat /mnt/memory/prefs/a.md", "cat /w/sess/.mnt/memory/prefs/a.md"],
    ["OUT=/mnt/session/outputs python x.py", "OUT=/w/sess/.mnt/session/outputs python x.py"],
    ["tool --out=/workspace/o.txt", "tool --out=/w/sess/o.txt"],
    ["(cd /workspace;ls)|wc -l", "(cd /w/sess;ls)|wc -l"],
    ['ls "/workspace/src"', 'ls "/w/sess/src"'],
    ['cp a "/mnt/session/outputs/my report.md"', 'cp a "/w/sess/.mnt/session/outputs/my report.md"'],
    ['OUT="/mnt/session/outputs/r"', 'OUT="/w/sess/.mnt/session/outputs/r"'],
    // double-quoted code literal → translated
    [
      `python3 -c "open('/mnt/session/outputs/x','w')"`,
      `python3 -c "open('/w/sess/.mnt/session/outputs/x','w')"`,
    ],
    [
      `python3 -c "import os; print(os.listdir('/workspace'))"`,
      `python3 -c "import os; print(os.listdir('/w/sess'))"`,
    ],
    // command substitution is code, even inside double quotes
    ['echo "$(cat /workspace/a.txt)"', 'echo "$(cat /w/sess/a.txt)"'],
    ["echo `ls /workspace`", "echo `ls /w/sess`"],
    ["x=$(ls /mnt/memory)", "x=$(ls /w/sess/.mnt/memory)"],
    // a here-string is an ordinary word
    ["wc -c <<< /workspace/a", "wc -c <<< /w/sess/a"],
  ])("%s", (input, expected) => {
    expect(rw(input)).toBe(expected);
  });

  it("an unquoted-delimiter heredoc translates code literals only", () => {
    const cmd = [
      "python3 <<EOF",
      "open('/mnt/session/outputs/x.txt', 'w').write('hi')",
      "# saved under /mnt/session/outputs",
      "EOF",
      "ls /workspace",
    ].join("\n");
    expect(rw(cmd)).toBe([
      "python3 <<EOF",
      "open('/w/sess/.mnt/session/outputs/x.txt', 'w').write('hi')",
      "# saved under /mnt/session/outputs",
      "EOF",
      "ls /w/sess",
    ].join("\n"));
  });

  it("never rewrites a replacement again (single pass)", () => {
    const dirs = { workspace: "/data/workspace/sess", outputs: "/data/workspace/sess/.mnt/session/outputs" };
    expect(rewriteSandboxPaths("ls /workspace /mnt/session/outputs", dirs))
      .toBe("ls /data/workspace/sess /data/workspace/sess/.mnt/session/outputs");
  });
});

describe("rewriteSandboxPaths — left literal", () => {
  it.each([
    // review repro: URL parameters must reach the remote server unchanged
    "curl 'https://example.com/api?path=/workspace/report.txt'",
    'curl "https://example.com/api?path=/workspace/report.txt"',
    "curl https://example.com/api?path=/workspace/report.txt",
    "curl https://example.com/workspace/x",
    "ls file:///workspace",
    // review repro: names that only START with a root
    "tar -cf /workspace@archive x",
    "ls /workspace-old /workspaces /workspace.bak",
    "ls /mnt/memory2 /mnt/session/outputs_old",
    // inside a longer path
    "ls /home/me/workspace ./workspace ~/workspace $HOME/workspace",
    "echo ${OUT:-/workspace/x}",
    // single-quoted payloads are literal by shell semantics (documented
    // tradeoff: a single-quoted python -c needs $OMA_OUTPUTS_DIR instead)
    "cd '/workspace'",
    `python3 -c 'open("/mnt/session/outputs/x","w")'`,
    `curl -d '{"path":"/workspace/report.txt"}' https://api.example.com`,
    "printf $'/workspace\\n'",
    // prose and JSON inside double quotes
    'echo "WORKDIR /workspace" > Dockerfile',
    'echo "Saved to /mnt/session/outputs/r.md"',
    'curl -d "{\\"path\\":\\"/workspace/x\\"}" https://api.example.com',
    // comments
    "true # see /workspace",
    // arithmetic is not a heredoc
    "echo $((1<<2)) '/workspace'",
    "echo plain text",
  ])("%s", (cmd) => {
    expect(rw(cmd)).toBe(cmd);
  });

  it("quoted-delimiter heredoc bodies stay literal (review repro: Dockerfile)", () => {
    for (const op of ["<<'EOF'", '<<"EOF"', "<<\\EOF", "<<-'EOF'"]) {
      const cmd = [
        `cat > /workspace/Dockerfile ${op}`,
        "FROM node:20",
        "WORKDIR /workspace",
        "COPY . /workspace",
        `RUN python3 -c "open('/mnt/session/outputs/x','w')"`,
        "EOF",
        "ls /workspace",
      ].join("\n");
      const lines = rw(cmd).split("\n");
      expect(lines[0], op).toBe(`cat > /w/sess/Dockerfile ${op}`);
      expect(lines.slice(1, 6), op).toEqual(cmd.split("\n").slice(1, 6));
      expect(lines[6], op).toBe("ls /w/sess");
    }
  });

  it("an unquoted heredoc keeps prose / config lines literal", () => {
    const cmd = "cat > Dockerfile <<EOF\nWORKDIR /workspace\nEOF";
    expect(rw(cmd)).toBe(cmd);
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
const quiet = { warn: () => {}, log: () => {} };

describe.skipIf(hostHasRootMounts)("LocalSubprocessSandbox shell paths", () => {
  let dir: string;
  let workdir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "oma-paths-")));
    workdir = join(dir, "sess");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("bash writes to /mnt/session/outputs land where the write tool reads them", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    const out = await sb.exec("mkdir -p /mnt/session/outputs/reports && printf 'report' > /mnt/session/outputs/reports/r.md && echo ok");
    expect(out).toBe("ok");
    expect(readFileSync(join(workdir, ".mnt/session/outputs/reports/r.md"), "utf8")).toBe("report");
    expect(await sb.readFile("/mnt/session/outputs/reports/r.md")).toBe("report");
  });

  it("a redirect into /mnt/session/outputs works without a prior mkdir", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    expect(await sb.exec("echo hi > /mnt/session/outputs/a.txt && cat /mnt/session/outputs/a.txt")).toBe("hi");
  });

  it("mkdir + cp into an outputs subdir", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    await sb.writeFile("/workspace/x", "copied");
    expect(await sb.exec("mkdir -p /mnt/session/outputs/r && cp x /mnt/session/outputs/r/ && echo ok")).toBe("ok");
    expect(await sb.readFile("/mnt/session/outputs/r/x")).toBe("copied");
  });

  it("file tools refuse paths that climb out of the sandbox", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    await expect(sb.writeFile("/workspace/../escaped.txt", "x")).rejects.toThrow(/outside the sandbox/);
    await expect(sb.writeFileBytes("/workspace/../../escaped.png", new Uint8Array([1]))).rejects.toThrow(/outside the sandbox/);
    await expect(sb.writeFile("/mnt/session/outputs/../../../../escaped.txt", "x")).rejects.toThrow(/outside the sandbox/);
    await expect(sb.readFile("../../etc/passwd")).rejects.toThrow(/outside the sandbox/);
    expect(existsSync(join(dir, "escaped.txt"))).toBe(false);
    expect(existsSync(join(dir, "escaped.png"))).toBe(false);
    // `..` that stays inside is fine.
    await sb.writeFile("/workspace/a/../b.txt", "ok");
    expect(await sb.readFile("/workspace/b.txt")).toBe("ok");
  });

  it("/workspace is the session workdir, same as the file tools", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    await sb.writeFile("/workspace/notes.txt", "from-write-tool");
    expect(await sb.exec("cat /workspace/notes.txt")).toBe("from-write-tool");
    expect(await sb.exec("cd /workspace && ls")).toBe("notes.txt");
    expect(await sb.exec("cd /workspace && pwd -P")).toBe(realpathSync(workdir));
    // cwd is the workspace even without a cd
    expect(await sb.exec("pwd -P")).toBe(realpathSync(workdir));
  });

  it("a double-quoted python -c writes through to the outputs dir", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    const out = await sb.exec(`python3 -c "open('/mnt/session/outputs/x','w').write('py')" && echo ok`);
    expect(out).toBe("ok");
    expect(await sb.readFile("/mnt/session/outputs/x")).toBe("py");
  });

  it("a quoted heredoc writes its body verbatim (Dockerfile keeps /workspace)", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    await sb.exec("cat > /workspace/Dockerfile <<'EOF'\nFROM node:20\nWORKDIR /workspace\nEOF");
    expect(await sb.readFile("/workspace/Dockerfile")).toBe("FROM node:20\nWORKDIR /workspace\n");
  });

  it("URL parameters and single-quoted payloads reach the program unchanged", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    expect(await sb.exec("printf '%s' https://example.com/api?path=/workspace/report.txt"))
      .toBe("https://example.com/api?path=/workspace/report.txt");
    expect(await sb.exec(`printf '%s' "https://example.com/api?path=/workspace/report.txt"`))
      .toBe("https://example.com/api?path=/workspace/report.txt");
    expect(await sb.exec("printf '%s' '{\"path\":\"/workspace/r.txt\"}'")).toBe('{"path":"/workspace/r.txt"}');
    expect(await sb.exec("printf '%s' /workspace@archive")).toBe("/workspace@archive");
  });

  it("exports the real dirs to scripts", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    expect(await sb.exec('printf "%s|%s|%s" "$OMA_WORKSPACE_DIR" "$OMA_OUTPUTS_DIR" "$OMA_MEMORY_DIR"'))
      .toBe(`${workdir}|${join(workdir, ".mnt/session/outputs")}|${join(workdir, ".mnt/memory")}`);
  });

  it("a single-quoted script reaches the outputs dir through $OMA_OUTPUTS_DIR", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    await sb.exec("mkdir -p /mnt/session/outputs");
    const out = await sb.exec(
      `python3 -c 'import os; open(os.path.join(os.environ["OMA_OUTPUTS_DIR"], "y"), "w").write("env")' && echo ok`,
    );
    expect(out).toBe("ok");
    expect(await sb.readFile("/mnt/session/outputs/y")).toBe("env");
  });

  it("background processes get the same mapping", async () => {
    const sb = new LocalSubprocessSandbox({ workdir, logger: quiet });
    const h = await sb.startProcess("echo bg > /mnt/session/outputs/bg.txt");
    for (let i = 0; i < 50 && (await h!.getStatus()) === "running"; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await sb.readFile("/mnt/session/outputs/bg.txt")).toBe("bg\n");
  });
});
