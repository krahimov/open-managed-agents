// PG queue — SKIP LOCKED concurrent-subscriber test.
//
// Skipped unless PG_TEST_URL is set (typical local: postgres://oma:oma@
// localhost:5432/oma_pg_test). When set, asserts:
//   1. ensureQueueSchema applies idempotently.
//   2. Two parallel subscribers (replicas A + B) on the same queue
//      never see the same message — FOR UPDATE SKIP LOCKED holds.
//   3. enqueue from one client + consume from another sees the message.
//   4. Failed messages (handler throws maxRetries+1 times) land in the
//      DLQ subscriber.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createPostgresSqlClient, type SqlClient } from "@open-managed-agents/sql-client";
import {
  createPgQueue,
  createPgDlq,
  ensureQueueSchema,
} from "@open-managed-agents/queue";

const PG_URL = process.env.PG_TEST_URL ?? "";
const enabled = PG_URL.startsWith("postgres://") || PG_URL.startsWith("postgresql://");
const d = enabled ? describe : describe.skip;

let sql: SqlClient;

beforeAll(async () => {
  if (!enabled) return;
  sql = await createPostgresSqlClient(PG_URL);
  await ensureQueueSchema(sql);
});

afterAll(async () => {
  if (!enabled || !sql) return;
  await sql.prepare(`DELETE FROM queue_messages WHERE queue_name LIKE ?`).bind("test-%").run();
});

d("PG queue — SKIP LOCKED concurrency", () => {
  it("two subscribers on the same queue never claim the same message", async () => {
    const name = `test-skip-${Date.now()}`;
    const seenA: string[] = [];
    const seenB: string[] = [];
    const queueA = createPgQueue<{ id: string }>({ name, sql, workerId: "A", pollIntervalMs: 50, batchSize: 5 });
    const queueB = createPgQueue<{ id: string }>({ name, sql, workerId: "B", pollIntervalMs: 50, batchSize: 5 });

    // Enqueue 20 messages from a third producer client (single tx-batch).
    const producer = createPgQueue<{ id: string }>({ name, sql, workerId: "P", pollIntervalMs: 5_000 });
    for (let i = 0; i < 20; i++) await producer.enqueue({ id: `m${i}` });

    const stopA = queueA.subscribe(async (msg) => { seenA.push(msg.body.id); });
    const stopB = queueB.subscribe(async (msg) => { seenB.push(msg.body.id); });

    // Wait for both to drain.
    await waitFor(() => seenA.length + seenB.length === 20, 5000);

    await Promise.resolve(stopA());
    await Promise.resolve(stopB());

    // Union must equal all 20; intersection must be empty.
    const union = new Set([...seenA, ...seenB]);
    expect(union.size).toBe(20);
    const intersect = seenA.filter((x) => seenB.includes(x));
    expect(intersect).toEqual([]);
  });

  it("failed messages reach status='dlq' after maxRetries", async () => {
    const name = `test-dlq-${Date.now()}`;
    const queue = createPgQueue<{ msg: string }>({
      name,
      sql,
      workerId: "fail",
      pollIntervalMs: 50,
      maxRetries: 2,
    });
    const dlq = createPgDlq<{ msg: string }>({
      name,
      sql,
      workerId: "dlq",
      pollIntervalMs: 50,
    });
    const dlqSeen: { msg: string }[] = [];
    const stopDlq = dlq.subscribe(async (msg) => {
      dlqSeen.push(msg.body);
    });

    let calls = 0;
    const stopMain = queue.subscribe(async () => {
      calls++;
      throw new Error("intentional");
    });

    await queue.enqueue({ msg: "die-please" });

    await waitFor(() => dlqSeen.length === 1, 8000);

    await Promise.resolve(stopMain());
    await Promise.resolve(stopDlq());

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(dlqSeen[0]?.msg).toBe("die-please");

    // Confirm DLQ row is gone (DLQ subscriber acks via DELETE).
    const remaining = await sql
      .prepare(`SELECT COUNT(*)::int AS c FROM queue_messages WHERE queue_name = ?`)
      .bind(name)
      .first<{ c: number }>();
    expect(remaining?.c).toBe(0);
  });
});

d("PG queue — claims of a worker that died", () => {
  /** A row as a crashed worker leaves it. */
  const abandon = async (name: string, attempts: number, lockedUntil: number) => {
    await createPgQueue<{ id: string }>({ name, sql }).enqueue({ id: "left-behind" });
    await sql
      .prepare(
        `UPDATE queue_messages SET status = 'processing', locked_by = 'dead', locked_until = ?, attempts = ?
          WHERE queue_name = ?`,
      )
      .bind(lockedUntil, attempts, name)
      .run();
  };

  it("delivers the message again once the claim has expired, not before", async () => {
    const name = `test-expired-${Date.now()}`;
    await abandon(name, 1, Date.now() + 400);
    const seen: Array<{ id: string; attempts: number; at: number }> = [];
    const expiresAt = Date.now() + 400;
    const stop = createPgQueue<{ id: string }>({ name, sql, pollIntervalMs: 25 }).subscribe((msg) => {
      seen.push({ id: msg.body.id, attempts: msg.attempts, at: Date.now() });
    });
    await waitFor(() => seen.length === 1, 5000);
    await stop();
    expect(seen[0]).toMatchObject({ id: "left-behind", attempts: 2 });
    expect(seen[0].at).toBeGreaterThanOrEqual(expiresAt - 50);
    expect(await createPgQueue({ name, sql }).getStats()).toEqual({ pending: 0, inflight: 0 });
  });

  it("dead-letters a message whose last allowed attempt never reported back", async () => {
    const name = `test-expired-dlq-${Date.now()}`;
    await abandon(name, 2, Date.now() - 1);
    let handled = 0;
    const stop = createPgQueue({ name, sql, pollIntervalMs: 25, maxRetries: 2, logger: { warn: () => {} } })
      .subscribe(() => { handled++; });
    const status = () =>
      sql.prepare(`SELECT status FROM queue_messages WHERE queue_name = ?`).bind(name).first<{ status: string }>();
    const deadline = Date.now() + 5000;
    while ((await status())?.status !== "dlq" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    await stop();
    expect((await status())?.status).toBe("dlq");
    expect(handled).toBe(0);
  });

  it("keeps a slow handler's claim, so no other replica runs the message too", async () => {
    const name = `test-slow-${Date.now()}`;
    const runs: string[] = [];
    const replica = (workerId: string) =>
      createPgQueue({ name, sql, workerId, pollIntervalMs: 25, visibilityTimeoutMs: 300 }).subscribe(async () => {
        runs.push(workerId);
        await new Promise((r) => setTimeout(r, 1200));
      });
    await createPgQueue({ name, sql }).enqueue({});
    const stops = [replica("A"), replica("B")];
    await waitFor(() => runs.length > 0, 5000);
    await new Promise((r) => setTimeout(r, 1400));
    await Promise.all(stops.map((stop) => stop()));
    expect(runs).toHaveLength(1);
  });
});

// No Postgres needed: the client below fails on demand.
describe("PG queue — database errors", () => {
  const flakyClient = (failures: number) => {
    let polls = 0;
    const statement = {
      bind: () => statement,
      run: async () => ({ success: true, meta: { changes: 0 } }),
      first: async () => null,
      all: async () => {
        polls++;
        if (polls <= failures) throw new Error("DB disconnect");
        return {
          results: polls === failures + 1
            ? [{ id: "m1", payload: JSON.stringify({ id: "after-outage" }), attempts: 1, enqueued_at_ms: 1 }]
            : [],
        };
      },
    };
    return { prepare: () => statement } as unknown as SqlClient;
  };

  for (const [label, subscribe] of [
    ["queue", (s: SqlClient, h: (id: string) => void, logger: { warn: () => void }) =>
      createPgQueue<{ id: string }>({ name: "q", sql: s, pollIntervalMs: 5, logger }).subscribe((m) => h(m.body.id))],
    ["dead letter queue", (s: SqlClient, h: (id: string) => void, logger: { warn: () => void }) =>
      createPgDlq<{ id: string }>({ name: "q", sql: s, pollIntervalMs: 5, logger }).subscribe((m) => h(m.body.id))],
  ] as const) {
    it(`the ${label} keeps polling after a failed poll`, async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (err: unknown) => unhandled.push(err);
      process.on("unhandledRejection", onUnhandled);
      const seen: string[] = [];
      let warnings = 0;
      try {
        const stop = subscribe(flakyClient(2), (id) => seen.push(id), { warn: () => { warnings++; } });
        await waitFor(() => seen.length === 1, 2000);
        await stop();
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
      expect(seen).toEqual(["after-outage"]);
      expect(warnings).toBe(2);
      expect(unhandled).toEqual([]);
    });
  }
});

async function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor: predicate not satisfied within ${timeoutMs}ms`);
}
