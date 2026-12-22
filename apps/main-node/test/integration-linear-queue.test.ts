// Linear answers 200 to a webhook once the work is queued, so the queue has to
// be drained: by the server's own scheduler, by whichever of two overlapping
// processes gets there first, and without losing or repeating an event.

import { afterEach, beforeEach, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { buildNodeProvidersForRequest } from "../src/lib/node-install-bridge.js";
import {
  GATEWAY,
  fakeProviders,
  integrationsHarness,
  readyToCallBack,
  type Harness,
} from "./_helpers/integrations";

let h: Harness;
let net: ReturnType<typeof fakeProviders>;
let publicationId: string;

const linear = () => buildNodeProvidersForRequest(h.bridge, GATEWAY).linear;

async function mention(delivery: string, issueId = "ISS_1") {
  const rawBody = JSON.stringify({
    type: "AppUserNotification",
    action: "issueMention",
    // The same for every delivery of one webhook, so not an event identity.
    webhookId: "wh_config",
    organizationId: "ORG",
    notification: {
      type: "issueMention",
      issue: { id: issueId, identifier: "ENG-1", title: `Fix ${delivery}` },
    },
  });
  const out = await linear().handleWebhook({
    providerId: "linear",
    installationId: publicationId,
    deliveryId: delivery,
    headers: { "linear-signature": createHmac("sha256", "whs").update(rawBody).digest("hex") },
    rawBody,
  });
  expect(out).toMatchObject({ handled: true, reason: "dedicated_install_queued" });
}

const row = (delivery: string) =>
  h.sql
    .prepare(`SELECT processed_at, processed_session_id, error FROM linear_events WHERE delivery_id = ?`)
    .bind(delivery)
    .first<{ processed_at: number | null; processed_session_id: string | null; error: string | null }>();

const claimIssue = (createdAt: number) =>
  h.sql
    .prepare(
      `INSERT INTO linear_issue_sessions (tenant_id, publication_id, issue_id, session_id, status, created_at)
       VALUES ('tn_home', ?, 'ISS_1', '', 'pending', ?)`,
    )
    .bind(publicationId, createdAt)
    .run();

beforeEach(async () => {
  h = await integrationsHarness();
  net = fakeProviders();
  const install = await readyToCallBack(h, "linear");
  publicationId = install.publicationId;
  expect((await h.gateway.request(install.url)).status).toBeLessThan(400);
});
afterEach(() => {
  net.restore();
  h.cleanup();
});

it("opens one session for an issue and sends it every queued event", async () => {
  await mention("del_1");
  await mention("del_2");
  await linear().drainPendingEvents(Date.now());

  expect(new Set(h.appended.map((a) => a.sessionId)).size).toBe(1);
  expect(h.appended.map((a) => a.event.content[0].text)).toEqual([
    expect.stringContaining("Fix del_1"),
    expect.stringContaining("Fix del_2"),
  ]);
  expect(new Set(h.appended.map((a) => a.event.id)).size).toBe(2);
  expect((await row("del_2"))?.processed_session_id).toBe(h.appended[0].sessionId);
});

it("gives an event the same id each time it is dispatched, so the session queue keeps one copy", async () => {
  await mention("del_1");
  await linear().drainPendingEvents(Date.now());
  // The other process listed the row before this one marked it done.
  await h.sql.prepare(`UPDATE linear_events SET processed_at = NULL`).run();
  await linear().drainPendingEvents(Date.now());

  expect(h.appended).toHaveLength(2);
  expect(h.appended[0].event.id).toBeTruthy();
  expect(h.appended[1].event.id).toBe(h.appended[0].event.id);
  expect(h.appended[1].sessionId).toBe(h.appended[0].sessionId);
});

it("delivers everything to one session when two processes drain at the same moment", async () => {
  for (const n of [1, 2, 3, 4]) await mention(`del_${n}`);
  const drain = () => Promise.all([linear().drainPendingEvents(Date.now()), linear().drainPendingEvents(Date.now())]);
  await drain();
  await drain(); // the next tick

  expect(new Set(h.appended.map((a) => a.sessionId)).size).toBe(1);
  expect(new Set(h.appended.map((a) => a.event.id)).size).toBe(4);
  for (const n of [1, 2, 3, 4]) {
    expect(await row(`del_${n}`)).toMatchObject({ processed_session_id: h.appended[0].sessionId, error: null });
  }
});

it("keeps an event queued while another process is opening the issue's session", async () => {
  await mention("del_1");
  await claimIssue(Date.now());
  await linear().drainPendingEvents(Date.now());
  expect(h.appended).toHaveLength(0);
  expect((await row("del_1"))?.processed_at).toBeNull();

  await h.sql.prepare(`DELETE FROM linear_issue_sessions`).run();
  await linear().drainPendingEvents(Date.now());
  expect(h.appended).toHaveLength(1);
});

it("takes over an issue whose session was being opened when the process died", async () => {
  await mention("del_1");
  await claimIssue(Date.now() - 61_000);
  await linear().drainPendingEvents(Date.now());
  expect(h.appended).toHaveLength(1);
  expect((await row("del_1"))?.processed_session_id).toBe(h.appended[0].sessionId);
});

it.each(["archive", "delete"] as const)("opens a new session for an issue after %s of its first one", async (end) => {
  await mention("del_1");
  await linear().drainPendingEvents(Date.now());
  const first = h.appended[0];
  await h.sessions[end]({ tenantId: first.tenantId, sessionId: first.sessionId });

  await mention("del_2");
  await linear().drainPendingEvents(Date.now());
  await mention("del_3");
  await linear().drainPendingEvents(Date.now());

  const [, second, third] = h.appended.map((a) => a.sessionId);
  expect(h.appended).toHaveLength(3);
  expect(second).not.toBe(first.sessionId);
  expect(third).toBe(second);
  expect((await row("del_2"))?.processed_session_id).toBe(second);
});

it("records an event it had to give up on as failed, not as done", async () => {
  await mention("del_1");
  await claimIssue(Date.now());
  await linear().drainPendingEvents(Date.now() + 11 * 60_000);
  expect(await row("del_1")).toMatchObject({ processed_session_id: null, error: expect.stringMatching(/session/) });
});

it("is drained by the server itself", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "oma-test-"));
  const root = resolve(__dirname, "../../..");
  const port = await new Promise<number>((done) => {
    const srv = createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => done(port));
    });
  });
  const logs: string[] = [];
  const child = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href,
      join(root, "apps/main-node/src/index.ts"),
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL: "",
        DATABASE_PATH: join(dataDir, "oma.db"),
        AUTH_DATABASE_PATH: join(dataDir, "auth.db"),
        SANDBOX_WORKDIR: join(dataDir, "sandboxes"),
        SANDBOX_PROVIDER: "subprocess",
        MEMORY_BLOB_DIR: join(dataDir, "memory-blobs"),
        AUTH_DISABLED: "1",
        BETTER_AUTH_SECRET: "test-secret-only-for-vitest-do-not-deploy",
        PLATFORM_ROOT_SECRET: "test-platform-root-secret-padded-to-thirtytwo",
        LINEAR_DISPATCH_CRON: "* * * * * *",
        NODE_ENV: "test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (b) => logs.push(String(b)));
  child.stderr.on("data", (b) => logs.push(String(b)));
  try {
    const until = async (what: string, ms: number, ready: () => Promise<boolean> | boolean) => {
      const deadline = Date.now() + ms;
      while (!(await ready())) {
        if (Date.now() > deadline) throw new Error(`${what}\n${logs.join("").slice(-4000)}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    };
    net.restore();
    await until("server never became ready", 60_000, () =>
      fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false),
    );
    const db = new Database(join(dataDir, "oma.db"));
    // Its publication is gone, so handling it needs no provider.
    db.prepare(
      `INSERT INTO linear_events
         (delivery_id, tenant_id, installation_id, publication_id, event_type, received_at, event_kind, payload_json)
       VALUES ('del_boot', 'default', 'inst', 'pub_gone', 'AppUserNotification', ?, 'issueMention', '{}')`,
    ).run(Date.now());
    const handled = db.prepare(`SELECT processed_at FROM linear_events WHERE delivery_id = 'del_boot'`);
    await until("the queued event was never picked up", 10_000, () =>
      (handled.get() as { processed_at: number | null }).processed_at !== null,
    );
    db.close();
  } finally {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await gone;
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 90_000);
