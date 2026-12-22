// A tool the owner denied must be denied however the session starts.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqlitePermissionGrantService } from "@open-managed-agents/agents-store";
import { createInMemoryAmbientRuleService } from "@open-managed-agents/agents-store/test-fakes";
import { agentsWithBaselinePolicy, sessionsRecordingPolicy } from "../src/lib/baseline-policy";
import { NodeAmbientDispatcher } from "../src/lib/node-ambient-dispatch";
import { bootstrapTestDb } from "./_helpers/bootstrap-test-db";
import { buildMemoryRig, TENANT, type MemoryRig } from "./_helpers/memory-rig";

let rig: MemoryRig;
beforeEach(async () => { rig = await buildMemoryRig(); });
afterEach(() => rig.cleanup());

const RULES = [{ effect: "deny", selector: "web_search" }];

async function setup() {
  const { db, cleanup } = await bootstrapTestDb();
  const grants = createSqlitePermissionGrantService({ db });
  const append = vi.fn(async (_id: string, _event: unknown) => {});
  const agents = agentsWithBaselinePolicy(rig.agents, grants);
  const sessions = sessionsRecordingPolicy(rig.sessions, append);
  const { service: ambientRules } = createInMemoryAmbientRuleService();
  const agent = await rig.createAgent();
  const run = async () => {
    const rule = await ambientRules.create({
      tenantId: TENANT, agentId: agent.id,
      input: {
        name: `r${Math.random()}`, description: "", wake_mode: "decide",
        trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } },
      },
    } as never);
    const { session_id } = await new NodeAmbientDispatcher({
      ambientRules, agents, sessions, appendUserEvent: async () => {},
    } as never).runNow(rule, { runId: `run-${Math.random()}` });
    return (await rig.sessions.get({ tenantId: TENANT, sessionId: session_id! }))!;
  };
  return { grants, agents, sessions, append, agent, run, cleanup };
}

it("pins the enabled baseline into a scheduled run and records it", async () => {
  const t = await setup();
  await t.grants.setBaseline({ tenantId: TENANT, agentId: t.agent.id, rules: RULES, approvedBy: "u" });
  const session = await t.run();
  expect(session.agent_snapshot?.effective_policy).toMatchObject({ grant_version: 1, rules: RULES });
  expect(t.append).toHaveBeenCalledExactlyOnceWith(session.id, expect.objectContaining({
    type: "system.policy_pinned", agent_id: t.agent.id, rules: RULES,
  }));
  t.cleanup();
});

it("leaves agents without an enabled baseline alone", async () => {
  const t = await setup();
  expect((await t.run()).agent_snapshot?.effective_policy).toBeUndefined();
  await t.grants.setBaseline({ tenantId: TENANT, agentId: t.agent.id, rules: RULES, enabled: false, approvedBy: "u" });
  expect((await t.run()).agent_snapshot?.effective_policy).toBeUndefined();
  expect(t.append).not.toHaveBeenCalled();
  t.cleanup();
});

it("keeps the rest of the services, and refuses to start when the policy cannot be read", async () => {
  const t = await setup();
  expect((await t.agents.list({ tenantId: TENANT })).map((a) => a.id)).toEqual([t.agent.id]);
  expect((await t.sessions.listPage({ tenantId: TENANT, limit: 5 })).items).toEqual([]);
  const broken = agentsWithBaselinePolicy(rig.agents, {
    resolveEffectivePolicy: async () => { throw new Error("db down"); },
  });
  await expect(broken.get({ tenantId: TENANT, agentId: t.agent.id })).rejects.toThrow("db down");
  t.cleanup();
});
