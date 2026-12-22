// Baseline access policy for sessions nobody starts through POST /v1/sessions:
// schedules, chat channels, integration webhooks and evals.
//
// The policy is stored apart from the agent row, so a session built straight
// from that row runs unrestricted: a tool the owner denied is simply there.
// These creators therefore get an agent lookup that carries the policy, which
// puts it in the snapshot before vault MCP servers are expanded (expansion
// extends the rules to the servers it adds).

import type { AgentService, PermissionGrantService } from "@open-managed-agents/agents-store";
import type { SessionService } from "@open-managed-agents/sessions-store";
import type { AgentConfig, SessionEvent } from "@open-managed-agents/shared";

/** `agents.get` plus the agent's enabled baseline. A failed lookup rejects:
 *  a session must not start without a policy it should have had. */
export function agentsWithBaselinePolicy(
  agents: AgentService,
  grants: Pick<PermissionGrantService, "resolveEffectivePolicy">,
): AgentService {
  const wrapped: AgentService = Object.create(agents);
  wrapped.get = async (opts) => {
    const [agent, policy] = await Promise.all([
      agents.get(opts),
      grants.resolveEffectivePolicy(opts),
    ]);
    return agent && policy ? { ...agent, effective_policy: policy } : agent;
  };
  return wrapped;
}

/** `sessions.create` plus the audit event the sessions route also records. */
export function sessionsRecordingPolicy(
  sessions: SessionService,
  append: (sessionId: string, event: SessionEvent) => Promise<unknown>,
): SessionService {
  const wrapped: SessionService = Object.create(sessions);
  wrapped.create = async (opts) => {
    const result = await sessions.create(opts);
    const policy = (opts.agentSnapshot as AgentConfig | undefined)?.effective_policy;
    if (policy) {
      await append(result.session.id, {
        type: "system.policy_pinned",
        agent_id: opts.agentId,
        grant_id: policy.grant_id,
        grant_version: policy.grant_version,
        rules: policy.rules,
      } as SessionEvent);
    }
    return result;
  };
  return wrapped;
}
