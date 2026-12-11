// Host isolation for session sandboxes, and the engine's listen address.
//
// The subprocess provider runs agent commands as this host's OS user, on its
// filesystem, with no confinement. OMA_REQUIRE_ISOLATED_SANDBOX=1 makes that
// a hard error everywhere: the boot check refuses a subprocess deployment
// default, and every session sandbox is checked again when it is built, so an
// environment row that still names `subprocess` (for example the
// "Default subprocess sandbox" seeded by an earlier boot) cannot reach the
// host either. Environments that name no provider follow SANDBOX_PROVIDER,
// so under the pairing SANDBOX_PROVIDER=daytona they get a plain Daytona
// session sandbox. See docs/self-host.md.

import type { EnvironmentConfig } from "@open-managed-agents/shared";
import { buildSandboxEnvForEnvironment, sandboxProviderFromEnvironment } from "./environment-runtime-config.js";

type Env = Readonly<Record<string, string | undefined>>;

export const SANDBOX_PROVIDER_PATHS: Readonly<Record<string, string>> = {
  subprocess: "@open-managed-agents/sandbox/adapters/local-subprocess",
  litebox: "@open-managed-agents/sandbox/adapters/litebox",
  boxlite: "@open-managed-agents/sandbox/adapters/litebox",
  boxrun: "@open-managed-agents/sandbox/adapters/boxrun",
  daytona: "@open-managed-agents/sandbox/adapters/daytona",
  e2b: "@open-managed-agents/sandbox/adapters/e2b",
};

const ISOLATED_PROVIDERS = "daytona / e2b / litebox / boxrun";

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

/** OMA_REQUIRE_ISOLATED_SANDBOX is on. */
export function sandboxIsolationRequired(env: Env): boolean {
  return truthy(env.OMA_REQUIRE_ISOLATED_SANDBOX);
}

/** The deployment-wide default provider (SANDBOX_PROVIDER, else subprocess). */
export function defaultSandboxProvider(env: Env): string {
  return (env.SANDBOX_PROVIDER ?? "").trim().toLowerCase() || "subprocess";
}

/**
 * Boot check: with OMA_REQUIRE_ISOLATED_SANDBOX=1 the deployment default
 * must be an isolated provider. Throws with what to set.
 */
export function assertBootSandboxIsolation(env: Env): void {
  if (!sandboxIsolationRequired(env)) return;
  const provider = defaultSandboxProvider(env);
  if (provider !== "subprocess") return;
  throw new Error(
    "OMA_REQUIRE_ISOLATED_SANDBOX=1 but SANDBOX_PROVIDER is " +
      (env.SANDBOX_PROVIDER?.trim() ? "subprocess" : "unset (it defaults to subprocess)") +
      ". The subprocess sandbox runs agent commands on this host. " +
      `Set SANDBOX_PROVIDER to an isolated provider (${ISOLATED_PROVIDERS}), ` +
      "for example SANDBOX_PROVIDER=daytona with DAYTONA_API_KEY, or unset OMA_REQUIRE_ISOLATED_SANDBOX " +
      "for a trusted single-user setup.",
  );
}

function describeEnvironment(environment?: EnvironmentConfig | null): string {
  if (!environment) return "the deployment default";
  const name = typeof environment.name === "string" && environment.name ? `"${environment.name}" ` : "";
  return environment.id ? `environment ${name}(${environment.id})` : `environment ${name}`.trim();
}

/**
 * The refusal message when `environment` would run on the subprocess
 * provider while isolation is required; null when it may run.
 */
export function isolatedSandboxRefusal(env: Env, environment?: EnvironmentConfig | null): string | null {
  if (!sandboxIsolationRequired(env)) return null;
  if (sandboxProviderFromEnvironment(env, environment) !== "subprocess") return null;
  const explicit = !!environment?.config?.sandbox?.provider?.trim();
  return (
    `OMA_REQUIRE_ISOLATED_SANDBOX=1: refusing to start a subprocess sandbox for ${describeEnvironment(environment)}` +
    (explicit ? ', whose config.sandbox.provider is "subprocess"' : "") +
    ". It would run agent commands on this host. " +
    "Move the session to an isolated environment (POST /v1/sessions/:id with {\"environment_id\": ...}, " +
    "for example the agent's computer), or use an environment whose config.sandbox.provider is " +
    `${ISOLATED_PROVIDERS} or unset (unset follows SANDBOX_PROVIDER).`
  );
}

export interface SessionSandboxPlan {
  provider: string;
  modulePath: string;
  sandboxEnv: Record<string, string | undefined>;
  agentScope: boolean;
}

/**
 * Everything buildSandbox decides before it loads an adapter: the provider,
 * the adapter module and the sandbox env. Throws, before any adapter is
 * loaded, for an agent-scope environment off Daytona, for a subprocess
 * sandbox while isolation is required, and for an unknown provider.
 */
export function planSessionSandbox(env: Env, environment?: EnvironmentConfig | null): SessionSandboxPlan {
  const sandboxEnv = buildSandboxEnvForEnvironment({ ...env }, environment);
  const provider = sandboxProviderFromEnvironment(env, environment);
  const agentScope = sandboxEnv.SANDBOX_SCOPE === "agent";
  if (agentScope && provider !== "daytona") {
    throw new Error("Agent computer scope requires the Daytona provider.");
  }
  const refusal = isolatedSandboxRefusal(env, environment);
  if (refusal) throw new Error(refusal);
  const modulePath = SANDBOX_PROVIDER_PATHS[provider];
  if (!modulePath) {
    throw new Error(
      `SANDBOX_PROVIDER=${provider} not recognized; valid: ${Object.keys(SANDBOX_PROVIDER_PATHS).join(", ")}`,
    );
  }
  return { provider, modulePath, sandboxEnv, agentScope };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Where the engine listens: OMA_BIND_HOST, else HOST, else 0.0.0.0 (the
 * production default, unchanged). `warning` is set when auth is disabled on
 * an address other than loopback, which exposes the whole API to the network.
 */
export function engineListenHost(env: Env): { host: string; warning?: string } {
  const host = env.OMA_BIND_HOST?.trim() || env.HOST?.trim() || "0.0.0.0";
  if (env.AUTH_DISABLED === "1" && !LOOPBACK.has(host.toLowerCase())) {
    return {
      host,
      warning:
        `SECURITY: AUTH_DISABLED=1 while listening on ${host}: the whole API answers anyone who can reach ` +
        "this address. Set HOST=127.0.0.1 (or OMA_BIND_HOST) for local use.",
    };
  }
  return { host };
}
