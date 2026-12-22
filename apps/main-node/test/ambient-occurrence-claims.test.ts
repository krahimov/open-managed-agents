// During a rolling deploy two servers sweep the same rules. Each scheduled
// occurrence must start one session, and still start if its server dies.
//
// SQLite always; the same tests run on Postgres when PG_TEST_URL is set.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { BetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import { createPostgresSqlClient, type SqlClient } from "@open-managed-agents/sql-client";
import { createInMemoryAmbientRuleService } from "@open-managed-agents/agents-store/test-fakes";
import { NodeAmbientDispatcher, type AmbientDispatcherDeps } from "../src/lib/node-ambient-dispatch";
import { AmbientOccurrenceClaims } from "../src/lib/ambient-occurrence-claims";

const PG_URL = process.env.PG_TEST_URL ?? "";
const T0 = Date.parse("2026-07-02T09:00:00.000Z");
const MIN = 60_000;
let n = 0;

describe.each([
  ["sqlite", true],
  ["postgres", PG_URL.startsWith("postgres")],
] as const)("scheduled occurrences on %s", (dialect, enabled) => {
  const run = enabled ? it : it.skip;
  let sql: SqlClient;
  const ruleIds: string[] = [];
  beforeAll(async () => {
    if (!enabled) return;
    sql = dialect === "postgres" ? await createPostgresSqlClient(PG_URL) : new BetterSqlite3SqlClient(new Database(":memory:"));
    await new AmbientOccurrenceClaims(sql, dialect).ensureSchema();
  });
  afterAll(async () => {
    for (const id of ruleIds) await sql.prepare(`DELETE FROM ambient_rule_claims WHERE rule_id = ?`).bind(id).run();
  });

  async function setup() {
    const clock = { now: T0 };
    const id = `rule_${process.pid}_${Date.now()}_${n++}`;
    ruleIds.push(id);
    const { service: rules } = createInMemoryAmbientRuleService({
      clock: { nowMs: () => clock.now },
      ids: { ambientRuleId: () => id },
    });
    await rules.create({
      tenantId: "t", agentId: "ag",
      input: {
        name: "Morning",
        trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } },
        next_wake_at: new Date(T0).toISOString(),
      },
    });
    const sessions = new Map<string, { id: string }>();
    const messages: Array<{ sessionId: string; id: string }> = [];
    const server = (extra: Partial<AmbientDispatcherDeps> = {}, skew = 0) =>
      new NodeAmbientDispatcher({
        ambientRules: rules,
        agents: { get: async () => ({ id: "ag", name: "a", archived_at: null }) } as never,
        sessions: {
          get: async ({ sessionId }: { sessionId: string }) => sessions.get(sessionId) ?? null,
          create: async ({ sessionId }: { sessionId?: string }) => {
            await new Promise((r) => setTimeout(r, 5));
            const session = { id: sessionId ?? `sess_${sessions.size}` };
            if (sessions.has(session.id)) throw new Error("UNIQUE constraint failed: sessions.id");
            sessions.set(session.id, session);
            return { session, resources: [] };
          },
        } as never,
        appendUserEvent: async (sessionId, _t, _a, event) => {
          const eventId = (event as { id: string }).id;
          // The work queue's unique (session_id, event_id).
          if (!messages.some((m) => m.sessionId === sessionId && m.id === eventId)) messages.push({ sessionId, id: eventId });
        },
        claims: new AmbientOccurrenceClaims(sql, dialect),
        now: () => clock.now + skew,
        ...extra,
      });
    const rule = async () => (await rules.get({ tenantId: "t", agentId: "ag", ruleId: id }))!;
    return { clock, id, rules, rule, sessions, messages, server };
  }

  run("two servers start an occurrence once", async () => {
    const t = await setup();
    const fired = await Promise.all([t.server().dispatchDue(), t.server({}, 40).dispatchDue(), t.server({}, 900).dispatchDue()]);
    expect(fired.reduce((a, b) => a + b)).toBe(1);
    expect(t.sessions.size).toBe(1);
    expect(t.messages).toEqual([{ sessionId: [...t.sessions.keys()][0], id: `sevt_amb_${t.id}_${T0}` }]);
    expect((await t.rule()).next_wake_at).toBe("2026-07-03T09:00:00.000Z");

    // And the next day it runs again.
    t.clock.now = T0 + 24 * 60 * MIN;
    expect(await t.server().dispatchDue()).toBe(1);
    expect(t.sessions.size).toBe(2);
  });

  run.each(["before the session exists", "after the session exists", "after the message was sent"])(
    "another server takes over when the first dies %s",
    async (when) => {
      const t = await setup();
      const forever = new Promise<never>(() => {});
      const real = t.server();
      const deps = (real as unknown as { deps: AmbientDispatcherDeps }).deps;
      const dying = t.server(
        when === "before the session exists"
          ? { agents: { get: () => forever } as never }
          : when === "after the session exists"
            ? { appendUserEvent: () => forever }
            : { appendUserEvent: async (...a) => { await deps.appendUserEvent(...a); return forever; } },
      );
      void dying.dispatchDue();
      await new Promise((r) => setTimeout(r, 60));

      expect(await t.server().dispatchDue()).toBe(0); // still the first server's
      t.clock.now += 3 * MIN;
      expect(await t.server().dispatchDue()).toBe(1);
      expect(t.sessions.size).toBe(1);
      expect(t.messages).toHaveLength(1);
      expect((await t.rule()).last_decision?.outcome).toBe("create_session");
      expect((await t.rule()).next_wake_at).toBe("2026-07-03T09:00:00.000Z");
    },
  );

  run("a write that puts the old wake time back does not repeat the run", async () => {
    const t = await setup();
    await t.server().dispatchDue();
    await t.rules.update({ tenantId: "t", agentId: "ag", ruleId: t.id, input: { next_wake_at: new Date(T0).toISOString() } });
    expect(await t.server().dispatchDue()).toBe(0);
    expect(t.sessions.size).toBe(1);
    expect((await t.rule()).next_wake_at).toBe("2026-07-03T09:00:00.000Z");
  });

  run("a failed run still advances and is not retried", async () => {
    const t = await setup();
    const failing = t.server({ appendUserEvent: async () => { throw new Error("refused"); } });
    await failing.dispatchDue();
    expect((await t.rule()).last_decision).toMatchObject({ outcome: "error", reason: "refused" });
    expect((await t.rule()).next_wake_at).toBe("2026-07-03T09:00:00.000Z");
    t.clock.now += 3 * MIN;
    expect(await t.server().dispatchDue()).toBe(0);
  });

  run("a schedule edited while it fires keeps the new time", async () => {
    const t = await setup();
    const editing = t.server({
      appendUserEvent: async () => {
        await t.rules.update({
          tenantId: "t", agentId: "ag", ruleId: t.id,
          input: {
            trigger: { source: "schedule", config: { cron: "30 17 * * *", timezone: "UTC" } },
            next_wake_at: "2026-07-02T17:30:00.000Z",
          },
        });
      },
    });
    await editing.dispatchDue();
    expect((await t.rule()).next_wake_at).toBe("2026-07-02T17:30:00.000Z");
    expect((await t.rule()).last_decision?.outcome).toBe("create_session");
  });
});
