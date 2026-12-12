// POST /v1/sessions/:id/events with an optional `Idempotency-Key` header.
//
// A repeat of the same key for the same session within 24 h returns the
// original response (with `Idempotent-Replayed: true`) and appends nothing,
// so no second turn runs. The record is in the database (SQLite here, and
// Postgres when PG_TEST_URL is set), not in memory. Without the header the
// route behaves exactly as before.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { buildSessionRoutes } from "@open-managed-agents/http-routes";
import { createInMemorySessionService } from "@open-managed-agents/sessions-store/test-fakes";
import { BetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import { createPostgresSqlClient, type SqlClient } from "@open-managed-agents/sql-client";
import {
  IDEMPOTENCY_WINDOW_MS,
  NodeSessionEventIdempotency,
  STALE_PENDING_MS,
} from "../src/lib/session-event-idempotency.js";
import { NodeSessionWorkQueue } from "../src/lib/node-session-work-queue.js";

const TENANT = "default";
const msg = (text: string, extra: object = {}) => ({ events: [{ type: "user.message", content: [{ type: "text", text }], ...extra }] });

async function makeApp(o: {
  store?: NodeSessionEventIdempotency;
  append?: (sessionId: string, ev: unknown) => Promise<{ status: number; body: string }>;
} = {}) {
  const { service: sessions } = createInMemorySessionService();
  const appended: Array<{ sessionId: string; ev: any }> = [];
  const router = {
    appendEvent: async (sessionId: string, ev: unknown) => {
      const r = o.append ? await o.append(sessionId, ev) : { status: 202, body: '{"accepted":true}' };
      if (r.status < 400) appended.push({ sessionId, ev });
      return r;
    },
  };
  const app = new Hono<{ Variables: { tenant_id: string } }>();
  app.use("*", async (c, next) => {
    c.set("tenant_id", TENANT);
    await next();
  });
  app.route(
    "/v1/sessions",
    buildSessionRoutes({
      services: { sessions } as never,
      router: router as never,
      ...(o.store ? { idempotency: o.store } : {}),
    }),
  );
  const s1 = (await sessions.create({ tenantId: TENANT, agentId: "agent_1", environmentId: "env_1" })).session.id;
  const s2 = (await sessions.create({ tenantId: TENANT, agentId: "agent_1", environmentId: "env_1" })).session.id;
  const post = (sessionId: string, body: unknown, key?: string) =>
    app.request(`/v1/sessions/${sessionId}/events`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key !== undefined ? { "Idempotency-Key": key } : {}) },
      body: JSON.stringify(body),
    });
  return { app, post, appended, s1, s2 };
}

async function sqliteStore(now?: () => number, db = new Database(":memory:")) {
  const store = new NodeSessionEventIdempotency({ sql: new BetterSqlite3SqlClient(db), dialect: "sqlite", now });
  await store.ensureSchema();
  return { store, db };
}

describe("POST /v1/sessions/:id/events — Idempotency-Key", () => {
  it("without the header nothing changes: every post appends", async () => {
    const { store } = await sqliteStore();
    const { post, appended, s1 } = await makeApp({ store });
    expect((await post(s1, msg("hi"))).status).toBe(202);
    expect((await post(s1, msg("hi"))).status).toBe(202);
    expect(appended).toHaveLength(2);
  });

  it("a repeat key returns the original response and appends nothing (no second turn)", async () => {
    const { store } = await sqliteStore();
    const { post, appended, s1 } = await makeApp({ store });
    const first = await post(s1, msg("hi"), "key-1");
    expect(first.status).toBe(202);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    const again = await post(s1, msg("hi"), "key-1");
    expect(again.status).toBe(202);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(await again.text()).toBe(await first.text());
    expect(appended).toHaveLength(1);
  });

  it("the same key with a different body is refused with 422 and appends nothing", async () => {
    const { store } = await sqliteStore();
    const { post, appended, s1 } = await makeApp({ store });
    await post(s1, msg("hi"), "key-1");
    const other = await post(s1, msg("something else"), "key-1");
    expect(other.status).toBe(422);
    expect(appended).toHaveLength(1);
  });

  it("keys are per session", async () => {
    const { store } = await sqliteStore();
    const { post, appended, s1, s2 } = await makeApp({ store });
    await post(s1, msg("hi"), "key-1");
    await post(s2, msg("hi"), "key-1");
    expect(appended.map((a) => a.sessionId)).toEqual([s1, s2]);
  });

  it("the window is 24 hours: after it, the key is new again", async () => {
    let t = 1_000_000;
    const { store } = await sqliteStore(() => t);
    const { post, appended, s1 } = await makeApp({ store });
    await post(s1, msg("hi"), "key-1");
    t += IDEMPOTENCY_WINDOW_MS - 1;
    expect((await post(s1, msg("hi"), "key-1")).headers.get("idempotent-replayed")).toBe("true");
    expect(appended).toHaveLength(1);
    t += 2;
    const late = await post(s1, msg("hi"), "key-1");
    expect(late.status).toBe(202);
    expect(late.headers.get("idempotent-replayed")).toBeNull();
    expect(appended).toHaveLength(2);
    expect(IDEMPOTENCY_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("is persisted: a fresh store on the same database (a restart, another replica) replays", async () => {
    const db = new Database(":memory:");
    const a = await sqliteStore(undefined, db);
    const { post, s1 } = await makeApp({ store: a.store });
    await post(s1, msg("hi"), "key-1");
    const b = await sqliteStore(undefined, db);
    const replay = await b.store.begin({ tenantId: TENANT, sessionId: s1, key: "key-1", fingerprint: await fingerprintOf(msg("hi")) });
    expect(replay).toEqual({ state: "replay", status: 202, body: "", contentType: null });
  });

  it("a request that appended nothing (refused downstream) does not hold the key", async () => {
    const { store } = await sqliteStore();
    let fail = true;
    const { post, appended, s1 } = await makeApp({
      store,
      append: async () => (fail ? { status: 503, body: '{"error":"busy"}' } : { status: 202, body: "{}" }),
    });
    expect((await post(s1, msg("hi"), "key-1")).status).toBe(503);
    fail = false;
    const retry = await post(s1, msg("hi"), "key-1");
    expect(retry.status).toBe(202);
    expect(retry.headers.get("idempotent-replayed")).toBeNull();
    expect(appended).toHaveLength(1);
  });

  it("a repeat while the first is still being processed gets 409, and appends nothing", async () => {
    const { store } = await sqliteStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { post, appended, s1 } = await makeApp({
      store,
      append: async () => (await gate, { status: 202, body: "{}" }),
    });
    const first = post(s1, msg("hi"), "key-1");
    await new Promise((r) => setTimeout(r, 20));
    const second = await post(s1, msg("hi"), "key-1").finally(() => release());
    expect(second.status).toBe(409);
    expect((await first).status).toBe(202);
    expect(appended).toHaveLength(1);
  });

  it("a claim abandoned by a crash is taken over after 2 minutes, once, under the same event ids", async () => {
    let now = 1_000_000;
    const { store } = await sqliteStore(() => now);
    // The first request queues its event, then the process dies: no finish, no release.
    const finish = store.finish.bind(store);
    store.finish = () => new Promise<void>(() => {});
    const { post, appended, s1 } = await makeApp({ store });
    void post(s1, msg("go"), "k1");
    while (appended.length === 0) await new Promise((r) => setTimeout(r, 1));
    store.finish = finish;

    now += STALE_PENDING_MS - 1;
    expect((await post(s1, msg("go"), "k1")).status).toBe(409);
    now += 1;
    expect((await post(s1, msg("go"), "k1")).status).toBe(202);
    // Same id both times: session_work_items (unique per session + event id) keeps one.
    expect(appended).toHaveLength(2);
    expect(appended[0].ev.id).toMatch(/^sevt_idem_[0-9a-f]{32}$/);
    expect(appended[1].ev.id).toBe(appended[0].ev.id);
    const again = await post(s1, msg("go"), "k1");
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(appended).toHaveLength(2);

    // A key reused after its window is a new turn, under a new id.
    now += IDEMPOTENCY_WINDOW_MS;
    expect((await post(s1, msg("go"), "k1")).status).toBe(202);
    expect(appended[2].ev.id).not.toBe(appended[0].ev.id);
  });

  it("only one repeat takes an abandoned claim over; events the queue can't dedupe never do", async () => {
    let now = 1_000_000;
    const { store } = await sqliteStore(() => now);
    const claim = { tenantId: TENANT, sessionId: "s", key: "k", fingerprint: "f" };
    await store.begin(claim);
    now += STALE_PENDING_MS;
    expect((await store.begin({ ...claim, takeover: false })).state).toBe("in_progress");
    const states = await Promise.all([1, 2, 3].map(() => store.begin({ ...claim, takeover: true })));
    expect(states.map((s) => s.state).sort()).toEqual(["in_progress", "in_progress", "new"]);
  });

  it("an append that fails after the queue stored the event is retried under the same id (one input, real queue)", async () => {
    const { store, db } = await sqliteStore();
    const sql = new BetterSqlite3SqlClient(db);
    // enqueue inserts the row, then reads it back: that read fails once.
    let failRead = true;
    const flaky: SqlClient = new Proxy(sql, {
      get(target, prop) {
        if (prop === "prepare") {
          return (q: string) => {
            if (failRead && q.includes("SELECT id, pending_seq, created_at FROM session_work_items")) {
              failRead = false;
              throw new Error("connection lost");
            }
            return target.prepare(q);
          };
        }
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const queue = new NodeSessionWorkQueue({ sql: flaky, dialect: "sqlite", run: async () => {} });
    await queue.ensureSchema();
    const { post, s1 } = await makeApp({
      store,
      append: async (sessionId, event) => {
        await queue.enqueue({ tenantId: TENANT, sessionId, agentId: "agent_1", event: event as never });
        return { status: 202, body: '{"accepted":true}' };
      },
    });
    expect((await post(s1, msg("go"), "k1")).status).toBe(500);
    // No two-minute wait: the claim was abandoned, not left to go stale.
    expect((await post(s1, msg("go"), "k1")).status).toBe(202);
    expect(await queue.listPending(s1)).toHaveLength(1);
    expect((await post(s1, msg("go"), "k1")).headers.get("idempotent-replayed")).toBe("true");
    expect(await queue.listPending(s1)).toHaveLength(1);
  });

  it("an unknown append of an event the queue can't dedupe is never repeated: the failure is replayed", async () => {
    const { store } = await sqliteStore();
    let calls = 0;
    const { post, s1 } = await makeApp({ store, append: async () => { calls++; throw new Error("connection lost"); } });
    const stop = { events: [{ type: "user.interrupt" }] };
    expect((await post(s1, stop, "k1")).status).toBe(500);
    const again = await post(s1, stop, "k1");
    expect(again.status).toBe(500);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(calls).toBe(1);
  });

  it("a request that stalled past the takeover can't free or overwrite its successor's claim", async () => {
    let now = 1_000_000;
    const { store } = await sqliteStore(() => now);
    await staleOwnerCannotSettle(store, "s", (ms) => { now += ms; });
  });

  it("a table from before leases is upgraded, keeps its records, and a pending one is taken over", async () => {
    const db = new Database(":memory:");
    db.exec(LEGACY_TABLE);
    await upgradesLegacyTable(new BetterSqlite3SqlClient(db), "sqlite", "s");
  });

  it("an empty or oversized key is a 400", async () => {
    const { store } = await sqliteStore();
    const { post, appended, s1 } = await makeApp({ store });
    expect((await post(s1, msg("hi"), "")).status).toBe(400);
    expect((await post(s1, msg("hi"), "k".repeat(256))).status).toBe(400);
    expect(appended).toHaveLength(0);
  });

  it("a runtime with no idempotency store ignores the header (unchanged)", async () => {
    const { post, appended, s1 } = await makeApp();
    await post(s1, msg("hi"), "key-1");
    await post(s1, msg("hi"), "key-1");
    expect(appended).toHaveLength(2);
  });
});

/** The table as first shipped on this branch (ee8352c08), without `lease`. */
const LEGACY_TABLE = `
  CREATE TABLE session_event_idempotency (
    tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, idem_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, state TEXT NOT NULL,
    response_status INTEGER, response_body TEXT, response_content_type TEXT,
    created_at BIGINT NOT NULL, completed_at BIGINT,
    PRIMARY KEY (tenant_id, session_id, idem_key)
  );`;
async function upgradesLegacyTable(sql: SqlClient, dialect: "sqlite" | "postgres", sessionId: string) {
  let now = 2_000_000_000_000;
  for (const [key, state] of [["done-key", "done"], ["pending-key", "pending"]]) {
    await sql
      .prepare(`INSERT INTO session_event_idempotency (tenant_id, session_id, idem_key, fingerprint, state, response_status, response_body, created_at) VALUES (?, ?, ?, 'f', ?, 202, '', ?)`)
      .bind(TENANT, sessionId, key, state, now)
      .run();
  }
  const store = new NodeSessionEventIdempotency({ sql, dialect, now: () => now });
  await store.ensureSchema();
  await store.ensureSchema();
  const begin = (key: string) => store.begin({ tenantId: TENANT, sessionId, key, fingerprint: "f", takeover: true });
  expect((await begin("fresh-key")).state).toBe("new");
  expect((await begin("done-key")).state).toBe("replay");
  expect((await begin("pending-key")).state).toBe("in_progress");
  now += STALE_PENDING_MS;
  const taken = await begin("pending-key");
  if (taken.state !== "new") throw new Error(taken.state);
  await store.finish({ tenantId: TENANT, sessionId, key: "pending-key", lease: taken.lease, status: 202, body: "", contentType: null });
  expect((await begin("pending-key")).state).toBe("replay");
}

/** A claims and stalls; B takes over; A's late release and finish must change nothing. */
async function staleOwnerCannotSettle(store: NodeSessionEventIdempotency, sessionId: string, advance: (ms: number) => void) {
  const k = { tenantId: TENANT, sessionId, key: "lease-key" };
  const begin = () => store.begin({ ...k, fingerprint: "f", takeover: true });
  const a = await begin();
  advance(STALE_PENDING_MS);
  const b = await begin();
  if (a.state !== "new" || b.state !== "new") throw new Error(`${a.state}/${b.state}`);
  expect(b.claimId).toBe(a.claimId);
  expect(b.lease).not.toBe(a.lease);

  await store.release({ ...k, lease: a.lease });
  expect((await begin()).state).toBe("in_progress");
  await store.abandon({ ...k, lease: a.lease });
  expect((await begin()).state).toBe("in_progress");
  await store.finish({ ...k, lease: a.lease, status: 500, body: "stale", contentType: null });
  expect((await begin()).state).toBe("in_progress");
  await store.finish({ ...k, lease: b.lease, status: 202, body: "", contentType: null });
  await store.finish({ ...k, lease: a.lease, status: 500, body: "stale", contentType: null });
  expect(await begin()).toEqual({ state: "replay", status: 202, body: "", contentType: null });
}

async function fingerprintOf(body: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The store on Postgres (prod). Skipped unless PG_TEST_URL is set.
const PG_URL = process.env.PG_TEST_URL ?? "";
const pgEnabled = PG_URL.startsWith("postgres://") || PG_URL.startsWith("postgresql://");
(pgEnabled ? describe : describe.skip)("NodeSessionEventIdempotency on Postgres", () => {
  let sql: SqlClient;
  const sid = `sess_idem_${Date.now()}`;
  beforeAll(async () => {
    sql = await createPostgresSqlClient(PG_URL);
  });
  afterAll(async () => {
    if (!sql) return;
    await sql.prepare(`DELETE FROM session_event_idempotency WHERE session_id = ?`).bind(sid).run();
  });

  it("begin / finish / replay / mismatch / expiry, repeatably", async () => {
    let t = Date.now();
    const store = new NodeSessionEventIdempotency({ sql, dialect: "postgres", now: () => t });
    await store.ensureSchema();
    await store.ensureSchema();
    const k = { tenantId: TENANT, sessionId: sid, key: "pg-key" };
    const claimed = async () => {
      const r = await store.begin({ ...k, fingerprint: "f1" });
      expect(r).toEqual({ state: "new", claimId: String(t), lease: expect.any(String) });
      return r.state === "new" ? r.lease : "";
    };
    let lease = await claimed();
    expect(await store.begin({ ...k, fingerprint: "f1" })).toEqual({ state: "in_progress" });
    await store.finish({ ...k, lease, status: 202, body: "", contentType: null });
    expect(await store.begin({ ...k, fingerprint: "f1" })).toEqual({ state: "replay", status: 202, body: "", contentType: null });
    expect(await store.begin({ ...k, fingerprint: "f2" })).toEqual({ state: "mismatch" });
    t += IDEMPOTENCY_WINDOW_MS + 1;
    lease = await claimed();
    await store.release({ ...k, lease });
    await claimed();
  });

  it("concurrent repeats: one claims, one takes a stale claim over", async () => {
    let t = Date.now();
    const store = new NodeSessionEventIdempotency({ sql, dialect: "postgres", now: () => t });
    const go = () => Promise.all(Array.from({ length: 8 }, () =>
      store.begin({ tenantId: TENANT, sessionId: sid, key: "pg-race", fingerprint: "f", takeover: true })));
    const first = (await go()).filter((r) => r.state === "new");
    expect(first).toHaveLength(1);
    t += STALE_PENDING_MS;
    const second = (await go()).filter((r) => r.state === "new");
    expect(second).toHaveLength(1);
    expect((second[0] as { claimId: string }).claimId).toBe((first[0] as { claimId: string }).claimId);
  });

  it("a table from before leases is upgraded", async () => {
    await sql.exec(`DROP TABLE IF EXISTS session_event_idempotency`);
    await sql.exec(LEGACY_TABLE);
    await upgradesLegacyTable(sql, "postgres", sid);
  });

  it("a stale owner can't settle", async () => {
    let t = Date.now();
    const store = new NodeSessionEventIdempotency({ sql, dialect: "postgres", now: () => t });
    await staleOwnerCannotSettle(store, sid, (ms) => { t += ms; });
  });
});
