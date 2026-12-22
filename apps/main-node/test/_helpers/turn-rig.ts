// The production turn path over a real SQLite database: sessions routes →
// NodeSessionRouter → work queue / wakeups → SessionRegistry → machine.
// Only the sandbox, the model and the harness are fakes.

import { Hono } from "hono";
import { buildSessionRoutes } from "@open-managed-agents/http-routes";
import { generateEventId, type SessionEvent } from "@open-managed-agents/shared";
import { SqlEventLog, ensureSchema as ensureEventLogSchema } from "@open-managed-agents/event-log/sql";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import type { SandboxOrchestrator } from "@open-managed-agents/sandbox/orchestrator";
import { createSqliteAgentService } from "@open-managed-agents/agents-store";
import { createSqliteSessionService } from "@open-managed-agents/sessions-store";
import { createSqliteMemoryStoreService } from "@open-managed-agents/memory-store";
import { SessionRegistry } from "../../src/registry";
import { InProcessEventStreamHub } from "../../src/lib/event-stream-hub";
import { NodeSessionRouter, publishCancelledInputs } from "../../src/lib/node-session-router";
import { turnSettlement } from "../../src/lib/turn-settlement";
import { readSessionState } from "../../src/lib/session-state";
import { NodeSessionWorkQueue } from "../../src/lib/node-session-work-queue";
import { NodeSessionWakeups } from "../../src/lib/node-session-wakeups";
import { bootstrapTestDb } from "./bootstrap-test-db";

export const TENANT = "tn_turns";

export interface HarnessCall {
  sessionId: string;
  text: string;
  signal: AbortSignal;
  append(event: Record<string, unknown>): Promise<unknown>;
}

export async function turnRig(opts: {
  harness?: (call: HarnessCall) => Promise<void>;
  buildSandbox?: () => Promise<SandboxExecutor>;
  now?: () => number;
} = {}) {
  const { sql, db, cleanup } = await bootstrapTestDb();
  await ensureEventLogSchema(sql, "sqlite");
  const agents = createSqliteAgentService({ db });
  const sessions = createSqliteSessionService({ db });
  const hub = new InProcessEventStreamHub();
  const webhooks: string[] = [];
  const newEventLog = (sid: string) =>
    new SqlEventLog(sql, sid, (event: SessionEvent) => {
      (event as { id?: string }).id ??= generateEventId();
      (event as { processed_at?: string }).processed_at ??= new Date().toISOString();
    });
  const appendAndPublish = async (sid: string, event: SessionEvent) => {
    hub.publish(sid, await newEventLog(sid).appendAsync(event));
  };
  const registry = new SessionRegistry({
    sql,
    hub,
    onSessionEvent: (_tenant, _sid, event) => void webhooks.push(event.type),
    agentsService: agents,
    sessionsService: sessions,
    memoryService: createSqliteMemoryStoreService({ db }),
    sandboxOrchestrator: { provision: async () => {} } as unknown as SandboxOrchestrator,
    newEventLog,
    buildSandbox: opts.buildSandbox ?? (async () => ({ exec: async () => "", readFile: async () => "", writeFile: async () => "" })),
    sandboxWorkdirRoot: "/tmp/oma-turn-rig",
    buildModel: async () => ({}) as never,
    buildTools: async () => ({}),
    buildHarness: () => ({
      run: async (ctx) => {
        const c = ctx as { sessionId: string; userMessage: { content: Array<{ text?: string }> }; eventLog: SqlEventLog; abortSignal: AbortSignal };
        await opts.harness?.({
          sessionId: c.sessionId,
          text: c.userMessage.content[0]?.text ?? "",
          signal: c.abortSignal,
          append: (event) => c.eventLog.appendAsync(event as unknown as SessionEvent),
        });
      },
    }),
    buildHarnessContext: async (input) => input,
  });
  const queue = new NodeSessionWorkQueue({
    sql,
    dialect: "sqlite",
    sessionState: (sid) => readSessionState(sql, sid),
    onCancelled: (sid, rows) => publishCancelledInputs(hub, sid, rows),
    run: async (item, ctx) => {
      const entry = await registry.getOrCreate(item.sessionId, item.tenantId);
      await entry.machine.runTurn(item.agentId, item.event, {
        signal: ctx.signal,
        eventLog: entry.eventLog.withGuard(ctx.guard),
        pendingSeq: item.pendingSeq,
        recoverOrphans: true,
      });
    },
    ...turnSettlement(registry, newEventLog),
  });
  await queue.ensureSchema();
  const wakeups = new NodeSessionWakeups({
    sql,
    dialect: "sqlite",
    sessionState: (sid) => readSessionState(sql, sid),
    ...(opts.now ? { now: opts.now } : {}),
    enqueue: async (item) => {
      await queue.enqueue(item);
      void queue.wake(item.sessionId);
    },
    persistEvent: async (sid, event) => {
      if (event.type !== "user.message") await appendAndPublish(sid, event);
    },
    hasEvent: (sid, id) => queue.hasEvent(sid, id),
  });
  await wakeups.ensureSchema();
  const router = new NodeSessionRouter({ sql, hub, registry, newEventLog, workQueue: queue, wakeups });
  const app = new Hono<{ Variables: { tenant_id: string } }>();
  app.use("*", async (c, next) => {
    c.set("tenant_id", TENANT);
    await next();
  });
  app.route("/v1/sessions", buildSessionRoutes({ services: { agents, sessions } as never, router }));

  const agent = await agents.create({ tenantId: TENANT, input: { name: "Rig", model: "m" } });
  const rig = {
    sql, agents, sessions, hub, registry, queue, wakeups, router, app, agent, webhooks, newEventLog,
    async session() {
      const { session } = await sessions.create({
        tenantId: TENANT, agentId: agent.id, environmentId: "env-local-runtime", title: "t",
        vaultIds: [], agentSnapshot: agent, environmentSnapshot: null as never,
      });
      return session.id;
    },
    post: (path: string, body?: unknown) =>
      app.request(`/v1/sessions/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      }),
    say: (sid: string, text: string) =>
      rig.post(`${sid}/events`, { events: [{ type: "user.message", content: [{ type: "text", text }] }] }),
    types: async (sid: string) => (await newEventLog(sid).getEventsAsync()).map((e) => e.type),
    items: async (sid: string) =>
      ((await sql.prepare(`SELECT status FROM session_work_items WHERE session_id=? ORDER BY pending_seq`)
        .bind(sid).all<{ status: string }>()).results ?? []).map((r) => r.status),
    row: (sid: string) =>
      sql.prepare(`SELECT status, turn_id FROM sessions WHERE id=?`).bind(sid)
        .first<{ status: string; turn_id: string | null }>(),
    count: async (table: string, sid: string) =>
      Number((await sql.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id=?`).bind(sid).first<{ n: number }>())!.n),
    close() {
      queue.stop();
      cleanup();
    },
  };
  return rig;
}

export type TurnRig = Awaited<ReturnType<typeof turnRig>>;

export async function until(check: () => boolean | Promise<boolean>, ms = 5_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 10));
  }
}
