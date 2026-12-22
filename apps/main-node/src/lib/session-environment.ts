import type { EnvironmentConfig } from "@open-managed-agents/shared";

/** Ids that name no stored environment: local-runtime agents, evals and
 *  integrations run on this server's default sandbox. */
const SYNTHETIC_ENVIRONMENT_IDS = new Set(["env_local_runtime", "env-local-runtime"]);

/**
 * The environment a new session runs in, or null (the sessions route answers
 * 404) when the id names none. An unknown id is a typo, a deleted environment
 * or another tenant's; running it on defaults would silently drop its network
 * policy, packages and sandbox settings.
 */
export async function loadSessionEnvironment(
  get: () => Promise<EnvironmentConfig | null>,
  environmentId: string,
): Promise<EnvironmentConfig | null> {
  const stored = await get();
  if (stored) return stored;
  if (!SYNTHETIC_ENVIRONMENT_IDS.has(environmentId)) return null;
  return { id: environmentId, runtime: "local", sandbox_template: null } as unknown as EnvironmentConfig;
}
