// The eval runner must never grade a turn it did not deliver or a transcript
// it could not read, and a "pass" must mean the check passed.
import { describe, expect, it } from "vitest";
import { tickEvalRuns, type SandboxFetcher } from "@open-managed-agents/evals-runner";
import { InMemoryKvStore } from "@open-managed-agents/kv-store";
import { createInMemoryEvalRunService } from "@open-managed-agents/evals-store/test-fakes";

const TENANT = "tenant_a";
const reply = { seq: 1, type: "agent.message", ts: 0, content: [{ type: "text", text: "the answer is 42" }] };

async function rig(spec: Record<string, unknown>, fail: (path: string) => boolean) {
  const { service: evals } = createInMemoryEvalRunService();
  const run = await evals.create({
    tenantId: TENANT, agentId: "agent_1", environmentId: "env_1",
    results: {
      task_count: 1, completed_count: 0, failed_count: 0,
      tasks: [{
        id: "t1", spec: { id: "t1", messages: ["go"], ...spec }, status: "pending",
        trials: [{ trial_index: 0, status: "pending" }], trial_total: 1,
      }],
    },
  } as never);
  const binding: SandboxFetcher = {
    async fetch(input) {
      const { pathname } = new URL((input as Request).url);
      if (fail(pathname)) return new Response(JSON.stringify({ error: "db busy" }), { status: 500 });
      if (pathname.endsWith("/status") || pathname.endsWith("/full-status")) return Response.json({ status: "idle" });
      if (pathname.endsWith("/events")) return Response.json({ data: [reply], has_more: false });
      return Response.json({ ok: true });
    },
  };
  const services = {
    evals, kv: new InMemoryKvStore(),
    agents: { get: async () => ({ id: "agent_1", name: "A", version: 1 }) },
    environments: { get: async () => null },
    sessions: {
      create: async () => ({ session: { id: "sess-1" } }),
      update: async () => ({}),
      get: async () => ({ id: "sess-1", agent_id: "agent_1", environment_id: "env_1", created_at: new Date(0).toISOString(), agent_snapshot: { model: "m" } }),
    },
  };
  const ctx = {
    forEachShard: async (fn: (s: never) => Promise<unknown>) => [await fn(services as never)],
    getServicesForTenant: async () => services,
    getSandboxBinding: async () => binding,
  };
  return async () => {
    await tickEvalRuns(ctx as never);
    const row = await evals.get({ tenantId: TENANT, runId: run.id });
    return (row!.results as { tasks: Array<{ trial_pass_count?: number; trials: Array<Record<string, unknown>> }> }).tasks[0];
  };
}

describe("tickEvalRuns", () => {
  it("fails the trial when its message was not accepted", async () => {
    const tick = await rig({}, (p) => p.endsWith("/event"));
    const { trials } = await tick();
    expect(trials[0]).toMatchObject({ status: "failed", error: expect.stringContaining("HTTP 500") });
  });

  it("retries while the transcript cannot be read, instead of grading an empty one", async () => {
    let down = true;
    const tick = await rig({}, (p) => down && p.endsWith("/events"));
    await tick();
    expect((await tick()).trials[0]).toMatchObject({ status: "running", finalize_retry_count: 1 });
    down = false;
    const task = await tick();
    expect(task.trials[0]).toMatchObject({ status: "completed", reward: 1 });
    expect(task.trial_pass_count).toBe(1);
  });

  it("does not count a completed trial whose check failed as a pass", async () => {
    const tick = await rig({ reward: { type: "script", script: "exit 1" } }, () => false);
    await tick();
    const task = await tick();
    expect(task.trials[0].status).toBe("completed");
    expect(task.trials[0].reward).toBe(0);
    expect(task.trial_pass_count).toBe(0);
  });
});
