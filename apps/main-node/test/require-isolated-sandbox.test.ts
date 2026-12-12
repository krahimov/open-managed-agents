// OMA_REQUIRE_ISOLATED_SANDBOX=1 (V3-DESIGN §0 / P0-3): no session sandbox
// may run on the host.
//
//   1. planSessionSandbox — the decisions buildSandbox makes before it loads
//      an adapter: a subprocess environment throws; an agent-scope Daytona
//      computer and a plain Daytona session sandbox still plan; an
//      environment with no provider follows SANDBOX_PROVIDER.
//   2. the boot check, as a function and on a real main-node: a subprocess
//      default refuses to boot; SANDBOX_PROVIDER=daytona boots, listens on
//      HOST, refuses to create a subprocess environment and reports
//      isolation_required.

import { describe, it, expect, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { EnvironmentConfig } from "@open-managed-agents/shared";
import {
  assertBootSandboxIsolation,
  engineListenHost,
  isolatedSandboxRefusal,
  planSessionSandbox,
} from "../src/lib/sandbox-isolation";

const PAIRED = { SANDBOX_PROVIDER: "daytona", OMA_REQUIRE_ISOLATED_SANDBOX: "1" } as const;

function env(name: string, sandbox?: NonNullable<EnvironmentConfig["config"]["sandbox"]>): EnvironmentConfig {
  return { id: `env-${name}`, name, config: { type: "cloud", ...(sandbox ? { sandbox } : {}) } };
}

const seededSubprocess = env("Default subprocess sandbox", { provider: "subprocess" });
const aurraComputer = env("Aurra computer · v1", {
  provider: "daytona",
  scope: "agent",
  browser: true,
  desktop: false,
  idle_stop_minutes: 15,
  workdir: "/workspace",
});

describe("buildSandbox under OMA_REQUIRE_ISOLATED_SANDBOX=1 (planSessionSandbox)", () => {
  it("throws for an environment whose provider is subprocess, naming it and the fix", () => {
    let message = "";
    try {
      planSessionSandbox(PAIRED, seededSubprocess);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^OMA_REQUIRE_ISOLATED_SANDBOX=1: refusing to start a subprocess sandbox/);
    expect(message).toContain('"Default subprocess sandbox" (env-Default subprocess sandbox)');
    expect(message).toContain('config.sandbox.provider is "subprocess"');
    expect(message).toContain("POST /v1/sessions/:id");
  });

  it("is case and whitespace insensitive about the provider", () => {
    expect(() => planSessionSandbox(PAIRED, env("x", { provider: " SubProcess " }))).toThrow(/refusing/);
  });

  it("throws when the deployment default is subprocess and the environment names none", () => {
    const required = { OMA_REQUIRE_ISOLATED_SANDBOX: "true" };
    expect(() => planSessionSandbox(required, null)).toThrow(/refusing to start a subprocess sandbox for the deployment default/);
    expect(() => planSessionSandbox({ ...required, SANDBOX_PROVIDER: "" }, env("plain"))).toThrow(/refusing/);
  });

  it("keeps the agent-scope Daytona computer working", () => {
    const plan = planSessionSandbox(PAIRED, aurraComputer);
    expect(plan.provider).toBe("daytona");
    expect(plan.agentScope).toBe(true);
    expect(plan.modulePath).toBe("@open-managed-agents/sandbox/adapters/daytona");
    expect(plan.sandboxEnv.SANDBOX_SCOPE).toBe("agent");
    expect(plan.sandboxEnv.MACHINE_IDLE_STOP_MINUTES).toBe("15");
  });

  it("keeps a plain Daytona session sandbox working", () => {
    const plan = planSessionSandbox(PAIRED, env("Default Daytona sandbox", { provider: "daytona" }));
    expect(plan.provider).toBe("daytona");
    expect(plan.agentScope).toBe(false);
  });

  it("gives a session with no environment, or one naming no provider, a Daytona session sandbox", () => {
    for (const environment of [null, undefined, env("no sandbox block"), env("no provider", { image: "node:22" })]) {
      const plan = planSessionSandbox(PAIRED, environment);
      expect(plan.provider).toBe("daytona");
      expect(plan.agentScope).toBe(false);
    }
  });

  it("still refuses agent scope off Daytona, and unknown providers", () => {
    expect(() => planSessionSandbox(PAIRED, env("x", { provider: "e2b", scope: "agent" }))).toThrow(
      "Agent computer scope requires the Daytona provider.",
    );
    expect(() => planSessionSandbox(PAIRED, env("x", { provider: "nope" }))).toThrow(/not recognized/);
  });

  it("leaves subprocess alone when isolation is not required", () => {
    expect(planSessionSandbox({}, null).provider).toBe("subprocess");
    expect(planSessionSandbox({ SANDBOX_PROVIDER: "daytona" }, seededSubprocess).provider).toBe("subprocess");
    expect(planSessionSandbox({ OMA_REQUIRE_ISOLATED_SANDBOX: "0" }, seededSubprocess).provider).toBe("subprocess");
    expect(isolatedSandboxRefusal({ OMA_REQUIRE_ISOLATED_SANDBOX: "0" }, seededSubprocess)).toBeNull();
  });
});

describe("boot check", () => {
  it("refuses a subprocess or unset default and says what to set", () => {
    expect(() => assertBootSandboxIsolation({ OMA_REQUIRE_ISOLATED_SANDBOX: "1" })).toThrow(
      /SANDBOX_PROVIDER is unset \(it defaults to subprocess\).*SANDBOX_PROVIDER=daytona/,
    );
    expect(() => assertBootSandboxIsolation({ OMA_REQUIRE_ISOLATED_SANDBOX: "1", SANDBOX_PROVIDER: "subprocess" })).toThrow(
      /SANDBOX_PROVIDER is subprocess/,
    );
  });

  it("passes an isolated default, and anything when isolation is not required", () => {
    expect(() => assertBootSandboxIsolation(PAIRED)).not.toThrow();
    expect(() => assertBootSandboxIsolation({ SANDBOX_PROVIDER: "subprocess" })).not.toThrow();
    expect(() => assertBootSandboxIsolation({})).not.toThrow();
  });
});

describe("listen host", () => {
  it("defaults to 0.0.0.0, follows HOST, and OMA_BIND_HOST wins", () => {
    expect(engineListenHost({}).host).toBe("0.0.0.0");
    expect(engineListenHost({ HOST: "127.0.0.1" }).host).toBe("127.0.0.1");
    expect(engineListenHost({ HOST: "0.0.0.0", OMA_BIND_HOST: "127.0.0.1" }).host).toBe("127.0.0.1");
  });

  it("warns only when auth is disabled off loopback", () => {
    expect(engineListenHost({ AUTH_DISABLED: "1" }).warning).toMatch(/AUTH_DISABLED=1 while listening on 0\.0\.0\.0/);
    expect(engineListenHost({ AUTH_DISABLED: "1", HOST: "127.0.0.1" }).warning).toBeUndefined();
    expect(engineListenHost({}).warning).toBeUndefined();
  });
});

// ─── real main-node ─────────────────────────────────────────────────────

const REPO_ROOT = resolve(__dirname, "../../..");
const MAIN_NODE_ENTRY = join(REPO_ROOT, "apps/main-node/src/index.ts");
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;

function pickPort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (typeof addr === "object" && addr) srv.close(() => res(addr.port));
      else rej(new Error("could not pick port"));
    });
  });
}

const dataDirs: string[] = [];
const children: ChildProcess[] = [];

async function spawnMainNode(extra: Record<string, string>): Promise<{ child: ChildProcess; port: number; logs: string[] }> {
  const dataDir = join(tmpdir(), `oma-test-isolated-${randomBytes(6).toString("hex")}`);
  mkdirSync(dataDir, { recursive: true });
  dataDirs.push(dataDir);
  const port = await pickPort();
  const child = spawn(process.execPath, ["--import", TSX_LOADER, MAIN_NODE_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      // Hermetic: an empty string blocks main-node's .env self-load, so the
      // test never reaches a real database, bucket or Daytona account (no
      // DAYTONA_API_KEY: no sweeper, and no session is ever built here).
      DATABASE_URL: "",
      FILES_S3_ENDPOINT: "",
      FILES_S3_BUCKET: "",
      MEMORY_S3_ENDPOINT: "",
      MEMORY_S3_BUCKET: "",
      CLERK_SECRET_KEY: "",
      CLERK_PUBLISHABLE_KEY: "",
      DAYTONA_API_KEY: "",
      DAYTONA_API_URL: "",
      OMA_BIND_HOST: "",
      ANTHROPIC_API_KEY: "test-key-not-real",
      DATABASE_PATH: join(dataDir, "oma.db"),
      AUTH_DATABASE_PATH: join(dataDir, "auth.db"),
      SANDBOX_WORKDIR: join(dataDir, "sandboxes"),
      MEMORY_BLOB_DIR: join(dataDir, "memory-blobs"),
      FILES_BLOB_DIR: join(dataDir, "files-blobs"),
      SESSION_OUTPUTS_DIR: join(dataDir, "outputs"),
      BETTER_AUTH_SECRET: "test-secret-only-for-vitest",
      AUTH_DISABLED: "1",
      NODE_ENV: "test",
      ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const logs: string[] = [];
  child.stdout?.on("data", (b: Buffer) => logs.push(b.toString()));
  child.stderr?.on("data", (b: Buffer) => logs.push(b.toString()));
  return { child, port, logs };
}

afterAll(() => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const dir of dataDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("main-node boot with OMA_REQUIRE_ISOLATED_SANDBOX=1", () => {
  it("exits with the boot error when SANDBOX_PROVIDER is subprocess", async () => {
    const { child, logs } = await spawnMainNode({ OMA_REQUIRE_ISOLATED_SANDBOX: "1", SANDBOX_PROVIDER: "subprocess", HOST: "127.0.0.1" });
    const code = await new Promise<number | null>((res) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); res(null); }, 45_000);
      child.once("exit", (c) => { clearTimeout(timer); res(c); });
    });
    expect(code).not.toBe(0);
    expect(code).not.toBeNull();
    expect(logs.join("")).toContain("OMA_REQUIRE_ISOLATED_SANDBOX=1 but SANDBOX_PROVIDER is subprocess");
  });

  it("boots with SANDBOX_PROVIDER=daytona on HOST=127.0.0.1 and refuses subprocess environments", async () => {
    const { child, port, logs } = await spawnMainNode({ ...PAIRED, HOST: "127.0.0.1" });
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 40_000;
    let up = false;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        if ((await fetch(`${base}/health`)).ok) { up = true; break; }
      } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!up) console.error(logs.join(""));
    expect(up).toBe(true);
    expect(logs.join("")).toContain(`listening on http://127.0.0.1:${port}`);

    const config = await (await fetch(`${base}/v1/sandbox/config`)).json() as { provider: string; isolation_required: boolean };
    expect(config).toMatchObject({ provider: "daytona", isolation_required: true });

    const post = (body: unknown) => fetch(`${base}/v1/environments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const refused = await post({ name: "Local", config: { type: "cloud", sandbox: { provider: "subprocess" } } });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "sandbox_not_isolated" });

    const computer = await post({ name: aurraComputer.name, config: aurraComputer.config });
    expect(computer.status).toBe(201);
    const plain = await post({ name: "Plain", config: { type: "cloud" } });
    expect(plain.status).toBe(201);
  });
});
