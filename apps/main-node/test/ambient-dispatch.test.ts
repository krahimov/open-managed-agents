// Ambient dispatcher — unit tests over the in-memory ambient rule repo.
// The dispatcher's session/agent/append deps are tiny fakes: what matters
// here is the sweep semantics (due selection, next-wake advancement, wake
// modes, one-shot clearing, error handling).

import { describe, it, expect, beforeEach } from "vitest";
import { createInMemoryAmbientRuleService } from "@open-managed-agents/agents-store/test-fakes";
import type { AgentService } from "@open-managed-agents/agents-store";
import type { SessionService } from "@open-managed-agents/sessions-store";
import {
  AmbientRunError,
  NodeAmbientDispatcher,
  buildWakePrompt,
  computeNextWake,
} from "../src/lib/node-ambient-dispatch";

const T0 = Date.parse("2026-07-02T09:00:00.000Z");

function build(opts?: { agentMissing?: boolean; agentMetadata?: Record<string, unknown>; environment?: Record<string, unknown> }) {
  const { service: ambientRules } = createInMemoryAmbientRuleService({
    clock: { nowMs: () => T0 },
  });
  const created: Array<{ agentId: string; title?: string; metadata?: unknown; vaultIds?: string[]; environmentId?: string; environmentSnapshot?: unknown }> = [];
  const appended: Array<{ sessionId: string; text: string; id?: string; metadata?: Record<string, unknown> }> = [];
  let now = T0;

  const agents = {
    get: async ({ agentId }: { tenantId: string; agentId: string }) =>
      opts?.agentMissing
        ? null
        : { id: agentId, name: "a", archived_at: null, metadata: opts?.agentMetadata },
  } as unknown as AgentService;
  const sessions = {
    create: async (input: { agentId: string; title?: string; metadata?: unknown }) => {
      created.push(input);
      return {
        session: { id: `sess_${created.length}` },
        resources: [],
      };
    },
  } as unknown as SessionService;

  const dispatcher = new NodeAmbientDispatcher({
    ambientRules,
    agents,
    sessions,
    appendUserEvent: async (sessionId, _t, _a, event) => {
      const content = (event as { content: Array<{ text: string }> }).content;
      appended.push({
        sessionId,
        text: content[0]?.text ?? "",
        id: (event as { id?: string }).id,
        metadata: (event as { metadata?: Record<string, unknown> }).metadata,
      });
    },
    resolveEnvironment: async (tenantId, id) => { expect(tenantId).toBe(TENANT); expect(id).toBe("env_desktop"); return opts?.environment as never ?? null; },
    now: () => now,
  });

  return {
    ambientRules,
    dispatcher,
    created,
    appended,
    setNow: (ms: number) => {
      now = ms;
    },
  };
}

const TENANT = "tn_test";
const AGENT = "agent_1";

describe("NodeAmbientDispatcher", () => {
  let t: ReturnType<typeof build>;

  beforeEach(() => {
    t = build();
  });

  it("fires a due schedule rule: session + message + cron advance", async () => {
    await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: {
        name: "Morning sweep",
        description: "Check the inbox",
        trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } },
        wake_mode: "decide",
        next_wake_at: new Date(T0).toISOString(),
      },
    });

    const fired = await t.dispatcher.dispatchDue();
    expect(fired).toBe(1);
    expect(t.created).toHaveLength(1);
    // Each run is titled by the occurrence it fired for, in the rule's zone.
    expect(t.created[0].title).toBe("Morning sweep · Jul 2, 09:00 UTC");
    expect(t.appended[0].text).toContain('Rule "Morning sweep" fired');
    expect(t.appended[0].text).toContain("Check the inbox");

    const [rule] = await t.ambientRules.listByAgent({ tenantId: TENANT, agentId: AGENT });
    expect(rule.last_decision?.outcome).toBe("create_session");
    expect(rule.last_decision?.session_id).toBe("sess_1");
    // Next 9am UTC is tomorrow.
    expect(rule.next_wake_at).toBe("2026-07-03T09:00:00.000Z");
    expect(rule.last_wake_at).toBe(new Date(T0).toISOString());

    // Immediately re-sweeping finds nothing due.
    expect(await t.dispatcher.dispatchDue()).toBe(0);
  });

  it("observe mode records the wake without a session", async () => {
    await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: {
        name: "Heartbeat",
        trigger: { source: "schedule", config: { cron: "0 * * * *", timezone: "UTC" } },
        wake_mode: "observe",
        next_wake_at: new Date(T0).toISOString(),
      },
    });
    expect(await t.dispatcher.dispatchDue()).toBe(1);
    expect(t.created).toHaveLength(0);
    const [rule] = await t.ambientRules.listByAgent({ tenantId: TENANT, agentId: AGENT });
    expect(rule.last_decision?.outcome).toBe("observe");
    expect(rule.next_wake_at).toBe("2026-07-02T10:00:00.000Z");
  });

  it("non-schedule sources are one-shot: next_wake_at clears after firing", async () => {
    await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: {
        name: "Manual kick",
        trigger: { source: "manual", config: {} },
        wake_mode: "act",
        next_wake_at: new Date(T0).toISOString(),
      },
    });
    expect(await t.dispatcher.dispatchDue()).toBe(1);
    expect(t.created).toHaveLength(1);
    const [rule] = await t.ambientRules.listByAgent({ tenantId: TENANT, agentId: AGENT });
    expect(rule.next_wake_at).toBeUndefined();
    t.setNow(T0 + 60_000);
    expect(await t.dispatcher.dispatchDue()).toBe(0);
  });

  it("missing agent → error decision, wake cleared, no hot loop", async () => {
    const tm = build({ agentMissing: true });
    await tm.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: {
        name: "Orphan",
        trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } },
        wake_mode: "decide",
        next_wake_at: new Date(T0).toISOString(),
      },
    });
    expect(await tm.dispatcher.dispatchDue()).toBe(1);
    expect(tm.created).toHaveLength(0);
    const [rule] = await tm.ambientRules.listByAgent({ tenantId: TENANT, agentId: AGENT });
    expect(rule.last_decision?.outcome).toBe("error");
    // Orphan rules are DISABLED (not just disarmed) — the service's
    // arming invariant would otherwise re-arm an enabled schedule rule.
    expect(rule.enabled).toBe(false);
    expect(rule.next_wake_at).toBeUndefined();
    expect(await tm.dispatcher.dispatchDue()).toBe(0);
  });

  it("spawned sessions inherit the agent's default_vault_ids (integration creds)", async () => {
    const tv = build({ agentMetadata: { default_vault_ids: ["vlt-cnb", "", 42] } });
    await tv.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: {
        name: "Review with creds",
        trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } },
        wake_mode: "act",
        next_wake_at: new Date(T0).toISOString(),
      },
    });
    expect(await tv.dispatcher.dispatchDue()).toBe(1);
    expect(tv.created).toHaveLength(1);
    // Non-string/empty entries filtered; valid vault ids passed through.
    expect(tv.created[0].vaultIds).toEqual(["vlt-cnb"]);
  });

  it("omits vaultIds entirely when the agent has no defaults", async () => {
    await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: {
        name: "No creds",
        trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } },
        wake_mode: "act",
        next_wake_at: new Date(T0).toISOString(),
      },
    });
    expect(await t.dispatcher.dispatchDue()).toBe(1);
    expect("vaultIds" in t.created[0]).toBe(false);
  });

  it("disabled rules never fire", async () => {
    await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: {
        name: "Off",
        enabled: false,
        trigger: { source: "schedule", config: { cron: "0 9 * * *" } },
        next_wake_at: new Date(T0).toISOString(),
      },
    });
    expect(await t.dispatcher.dispatchDue()).toBe(0);
  });
});

describe("helpers", () => {
  it("computeNextWake honors timezone and bad crons", () => {
    const rule = (cron: string) =>
      ({
        id: "r",
        trigger: { source: "schedule", config: { cron, timezone: "UTC" } },
      }) as never;
    expect(computeNextWake(rule("0 9 * * *"), T0)).toBe(Date.parse("2026-07-03T09:00:00.000Z"));
    expect(computeNextWake(rule("not a cron"), T0)).toBeNull();
  });

  it("buildWakePrompt prefers config.prompt", () => {
    const custom = buildWakePrompt({
      name: "X",
      trigger: { source: "schedule", config: { prompt: "Check my email inbox" } },
      wake_mode: "act",
    } as never);
    expect(custom).toBe("Check my email inbox");
  });
});

describe("service-level arming (dormant-rule fix)", () => {
  it("arms schedule rules created without next_wake_at from the cron", async () => {
    const t = build();
    const rule = await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: {
        name: "UI-created rule",
        trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } },
        wake_mode: "act",
        // note: NO next_wake_at — the console leaves it blank
      },
    });
    expect(rule.next_wake_at).toBe("2026-07-03T09:00:00.000Z");
  });

  it("does not arm disabled or non-schedule or cronless rules", async () => {
    const t = build();
    const disabled = await t.ambientRules.create({
      tenantId: TENANT, agentId: AGENT,
      input: { name: "off", enabled: false, trigger: { source: "schedule", config: { cron: "0 9 * * *" } } },
    });
    expect(disabled.next_wake_at).toBeUndefined();
    const webhook = await t.ambientRules.create({
      tenantId: TENANT, agentId: AGENT,
      input: { name: "wh", trigger: { source: "webhook", config: {} } },
    });
    expect(webhook.next_wake_at).toBeUndefined();
    const noCron = await t.ambientRules.create({
      tenantId: TENANT, agentId: AGENT,
      input: { name: "nc", trigger: { source: "schedule", config: {} } },
    });
    expect(noCron.next_wake_at).toBeUndefined();
  });

  it("re-arms on update when a schedule rule is enabled with no wake", async () => {
    const t = build();
    const rule = await t.ambientRules.create({
      tenantId: TENANT, agentId: AGENT,
      input: { name: "flip", enabled: false, trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } } },
    });
    expect(rule.next_wake_at).toBeUndefined();
    const enabled = await t.ambientRules.update({
      tenantId: TENANT, agentId: AGENT, ruleId: rule.id,
      input: { enabled: true },
    });
    expect(enabled.next_wake_at).toBe("2026-07-03T09:00:00.000Z");
  });
});

describe("vault MCP injection", () => {
  describe("editing the trigger of an armed rule", () => {
    const armed = async (config: Record<string, unknown> = { cron: "0 0 1 1 *", timezone: "UTC", prompt: "old" }) => {
      const h = build();
      const rule = await h.ambientRules.create({
        tenantId: TENANT,
        agentId: "agent_1",
        input: { name: "r", trigger: { source: "schedule", config } },
      });
      const update = (input: Parameters<typeof h.ambientRules.update>[0]["input"]) =>
        h.ambientRules.update({ tenantId: TENANT, agentId: "agent_1", ruleId: rule.id, input });
      return { rule, update };
    };
    const schedule = (config: Record<string, unknown>) => ({ trigger: { source: "schedule" as const, config } });

    it("a new cron moves the next run", async () => {
      const { rule, update } = await armed();
      expect(rule.next_wake_at).toBe("2027-01-01T00:00:00.000Z");
      const row = await update(schedule({ cron: "0 8 * * *", timezone: "UTC" }));
      expect(row.next_wake_at).toBe("2026-07-03T08:00:00.000Z");
    });

    it("a new time zone moves the next run", async () => {
      const { update } = await armed({ cron: "0 8 * * *", timezone: "UTC" });
      const row = await update(schedule({ cron: "0 8 * * *", timezone: "America/New_York" }));
      expect(row.next_wake_at).toBe("2026-07-02T12:00:00.000Z");
    });

    it("a rule that stops being a schedule, or is off, has no next run", async () => {
      const a = await armed();
      expect((await a.update({ trigger: { source: "webhook", config: {} } })).next_wake_at).toBeUndefined();
      const b = await armed();
      expect(
        (await b.update({ ...schedule({ cron: "0 8 * * *" }), enabled: false })).next_wake_at,
      ).toBeUndefined();
    });

    it("keeps an explicit first run, and the wake when only the prompt changes", async () => {
      const first = "2026-09-01T00:00:00.000Z";
      const { update } = await armed();
      const set = await update({ ...schedule({ cron: "0 8 * * *", timezone: "UTC" }), next_wake_at: first });
      expect(set.next_wake_at).toBe(first);
      const prompt = await update(schedule({ cron: "0 8 * * *", timezone: "UTC", prompt: "new" }));
      expect(prompt.next_wake_at).toBe(first);
    });
  });

  it("merges vault-derived servers into the spawned snapshot for vault_mcp_servers: all", async () => {
    const { service: ambientRules } = createInMemoryAmbientRuleService({ clock: { nowMs: () => T0 } });
    const created: Array<{ agentSnapshot?: { mcp_servers?: unknown } }> = [];
    const dispatcher = new NodeAmbientDispatcher({
      ambientRules,
      agents: {
        get: async () => ({
          id: AGENT, name: "a", archived_at: null,
          metadata: { default_vault_ids: ["vlt-cnb"] },
          mcp_servers: [{ name: "custom", type: "url", url: "https://example.com/mcp" }],
          vault_mcp_servers: "all",
        }),
      } as never,
      sessions: {
        create: async (input: never) => { created.push(input); return { session: { id: "s1" }, resources: [] }; },
      } as never,
      appendUserEvent: async () => {},
      resolveVaultMcpServers: async (_t, vaultIds, declared) => {
        expect(vaultIds).toEqual(["vlt-cnb"]);
        expect(declared.map((s) => s.name)).toEqual(["custom"]);
        return [
          { name: "composio_gmail_notion", type: "url", url: "https://backend.composio.dev/tool_router/trs_x/mcp" },
          { name: "dupe", type: "url", url: "https://example.com/mcp/" }, // deduped by normalized url
        ];
      },
      now: () => T0,
    });
    await ambientRules.create({
      tenantId: TENANT, agentId: AGENT,
      input: { name: "with creds", trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } }, wake_mode: "act", next_wake_at: new Date(T0).toISOString() },
    });
    expect(await dispatcher.dispatchDue()).toBe(1);
    const snap = created[0].agentSnapshot as { mcp_servers: Array<{ name: string; url: string }> };
    expect(snap.mcp_servers.map((s) => s.name)).toEqual(["custom", "composio_gmail_notion"]);
  });

  it("does not consult the vaults for servers by default (vault creds authenticate only)", async () => {
    const { service: ambientRules } = createInMemoryAmbientRuleService({ clock: { nowMs: () => T0 } });
    const created: Array<{ agentSnapshot?: { mcp_servers?: unknown }; vaultIds?: string[] }> = [];
    let asked = 0;
    const dispatcher = new NodeAmbientDispatcher({
      ambientRules,
      agents: {
        get: async () => ({
          id: AGENT, name: "a", archived_at: null,
          metadata: { default_vault_ids: ["vlt-cnb"] },
          mcp_servers: [{ name: "custom", type: "url", url: "https://example.com/mcp" }],
        }),
      } as never,
      sessions: {
        create: async (input: never) => { created.push(input); return { session: { id: "s1" }, resources: [] }; },
      } as never,
      appendUserEvent: async () => {},
      resolveVaultMcpServers: async () => {
        asked++;
        return [{ name: "composio_gmail", type: "url", url: "https://backend.composio.dev/tool_router/trs_x/mcp" }];
      },
      now: () => T0,
    });
    await ambientRules.create({
      tenantId: TENANT, agentId: AGENT,
      input: { name: "declared only", trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } }, wake_mode: "act", next_wake_at: new Date(T0).toISOString() },
    });
    expect(await dispatcher.dispatchDue()).toBe(1);
    expect(asked).toBe(0);
    // The vault still rides along (it authenticates "custom").
    expect(created[0].vaultIds).toEqual(["vlt-cnb"]);
    const snap = created[0].agentSnapshot as { mcp_servers: Array<{ name: string }> };
    expect(snap.mcp_servers.map((s) => s.name)).toEqual(["custom"]);
  });
});


it("ambient sessions retain the agent's tenant-scoped desktop environment", async () => {
  const environment = { id: 'env_desktop', config: { type: 'cloud', sandbox: { scope: 'agent', desktop: true, snapshot: 'daytona-medium' } } };
  const t = build({ agentMetadata: { default_environment_id: 'env_desktop' }, environment });
  await t.ambientRules.create({ tenantId: TENANT, agentId: AGENT, input: { name: 'Monitor', trigger: { source: 'schedule', config: { cron: '* * * * *' } }, wake_mode: 'act', next_wake_at: new Date(T0).toISOString() } });
  await t.dispatcher.dispatchDue();
  expect(t.created[0].environmentId).toBe('env_desktop');
  expect(t.created[0].environmentSnapshot).toEqual(environment);
});
it("ambient sessions do not fall back to the host when their environment is missing", async () => {
  const t = build({ agentMetadata: { default_environment_id: 'env_desktop' } });
  await t.ambientRules.create({ tenantId: TENANT, agentId: AGENT, input: { name: 'Monitor', trigger: { source: 'schedule', config: { cron: '* * * * *' } }, wake_mode: 'act', next_wake_at: new Date(T0).toISOString() } });
  await t.dispatcher.dispatchDue();
  expect(t.created).toHaveLength(0);
});

describe("ambient run attribution", () => {
  it("tags the session and the wake message with the rule, the source and the occurrence", async () => {
    const t = build();
    const rule = await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: {
        name: "Standup digest",
        trigger: { source: "schedule", config: { cron: "30 9 * * *", timezone: "Europe/Berlin", prompt: "Summarize." } },
        wake_mode: "act",
        next_wake_at: new Date(T0).toISOString(),
      },
    });
    await t.dispatcher.dispatchDue();
    // 09:00 UTC is 11:00 in Berlin (CEST) on Jul 2.
    expect(t.created[0].title).toBe("Standup digest · Jul 2, 11:00 GMT+2");
    const ambient = {
      rule_id: rule.id,
      rule_name: "Standup digest",
      source: "schedule",
      wake_mode: "act",
      fired_at: new Date(T0).toISOString(),
      scheduled_for: new Date(T0).toISOString(),
    };
    expect(t.created[0].metadata).toEqual({ ambient });
    // The wake text stays in the log as an ordinary user turn …
    expect(t.appended[0].text).toBe("Summarize.");
    // … and its metadata says who sent it (legacy keys kept).
    expect(t.appended[0].metadata).toMatchObject({ kind: "ambient_wake", ambient_rule_id: rule.id, ambient });
  });

  it("falls back to UTC for a rule without a valid time zone", async () => {
    const t = build();
    await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: { name: "Nightly", trigger: { source: "schedule", config: { cron: "0 9 * * *" } }, wake_mode: "act", next_wake_at: new Date(T0).toISOString() },
    });
    await t.dispatcher.dispatchDue();
    expect(t.created[0].title).toBe("Nightly · Jul 2, 09:00 UTC");
  });

  it("runNow starts a run without moving the schedule", async () => {
    const t = build();
    const rule = await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: { name: "Morning sweep", trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } }, wake_mode: "decide" },
    });
    const armed = rule.next_wake_at;
    expect(armed).toBe("2026-07-03T09:00:00.000Z");
    t.setNow(T0 + 15 * 60_000);
    const out = await t.dispatcher.runNow(rule, { runId: "run-abc" });
    expect(out).toEqual({ session_id: "sess_1" });
    expect(t.created[0].title).toBe("Morning sweep · Jul 2, 09:15 UTC");
    expect(t.created[0].metadata).toMatchObject({ ambient: { manual: true, source: "schedule" } });
    expect((t.created[0].metadata as { ambient: Record<string, unknown> }).ambient.scheduled_for).toBeUndefined();
    // Keyed by the run id, so a retried request is a work-queue no-op.
    expect(t.appended[0].id).toBe(`sevt_amb_${rule.id}_run_run-abc`);
    const [after] = await t.ambientRules.listByAgent({ tenantId: TENANT, agentId: AGENT });
    expect(after.next_wake_at).toBe(armed);
    expect(after.last_decision).toMatchObject({ outcome: "create_session", session_id: "sess_1" });
    expect(after.last_wake_at).toBe(new Date(T0 + 15 * 60_000).toISOString());
  });

  it("runNow on an observe rule records the wake and starts nothing", async () => {
    const t = build();
    const rule = await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: { name: "Heartbeat", trigger: { source: "schedule", config: { cron: "0 * * * *", timezone: "UTC" } }, wake_mode: "observe" },
    });
    expect(await t.dispatcher.runNow(rule, { runId: "r1" })).toEqual({ session_id: null });
    expect(t.created).toHaveLength(0);
    const [after] = await t.ambientRules.listByAgent({ tenantId: TENANT, agentId: AGENT });
    expect(after.next_wake_at).toBe(rule.next_wake_at);
    expect(after.last_decision?.outcome).toBe("observe");
  });

  it("runNow reports a missing agent without disabling the rule", async () => {
    const t = build({ agentMissing: true });
    const rule = await t.ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: { name: "Orphan", trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } }, wake_mode: "act" },
    });
    await expect(t.dispatcher.runNow(rule, { runId: "r1" })).rejects.toThrow(/agent missing/);
    const [after] = await t.ambientRules.listByAgent({ tenantId: TENANT, agentId: AGENT });
    expect(after.enabled).toBe(true);
  });

  it("runNow carries the session id when the wake message cannot be sent", async () => {
    const { service: ambientRules } = createInMemoryAmbientRuleService({ clock: { nowMs: () => T0 } });
    const dispatcher = new NodeAmbientDispatcher({
      ambientRules,
      agents: { get: async () => ({ id: AGENT, name: "a", archived_at: null }) } as never,
      sessions: { create: async () => ({ session: { id: "sess_x" }, resources: [] }) } as never,
      appendUserEvent: async () => { throw new Error("queue down"); },
      now: () => T0,
    });
    const rule = await ambientRules.create({
      tenantId: TENANT,
      agentId: AGENT,
      input: { name: "Flaky", trigger: { source: "schedule", config: { cron: "0 9 * * *", timezone: "UTC" } }, wake_mode: "act" },
    });
    const err = await dispatcher.runNow(rule, { runId: "r1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AmbientRunError);
    expect((err as AmbientRunError).session_id).toBe("sess_x");
  });
});
