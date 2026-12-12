/**
 * What a bridged SDK session is served when its sandbox is NOT isolated from
 * this host (a local subprocess "sandbox", or none): D3 and the reviewer's P1.
 * The one list for every SDK harness (claude-agent-sdk, codex-sdk, acp), so
 * they cannot drift.
 *
 *  - The shell and file tools are left out: they would act on this host.
 *  - web_fetch is served only in its sandbox-free form (no curl fallback, no
 *    offload file; downloads only through the guarded fetch), which
 *    buildTools attaches under SANDBOX_FREE_VARIANT. Without that form (an
 *    ask-gated web_fetch is rebuilt without it, and would later run as the
 *    ordinary tool) it is left out.
 *  - browser_screenshot never saves to a file (its save_path writes the
 *    sandbox); an ask-gated one (no execute, run later unwrapped) is left out.
 *
 * Everything else the session has (MCP, platform, schedule, delegation,
 * search) runs in this process or remotely and never through the sandbox.
 * Isolated sandboxes are not filtered here: there these tools act on the
 * sandbox, as intended.
 */

import { SANDBOX_FREE_VARIANT } from "@open-managed-agents/agent/harness/tools";

/** Shell and file tools: on a sandbox that is not isolated they act on this host. */
export const HOST_REACHING_TOOLS: ReadonlySet<string> = new Set(["bash", "read", "write", "edit", "glob", "grep"]);

const SCREENSHOT_SAVE_REFUSAL =
  "Screenshot error: save_path is not available in this session. Take the screenshot without save_path.";

type ToolShape = { execute?: (input: any, options?: any) => unknown } & Record<PropertyKey, unknown>;

/** The session's tools as served to a bridged session on a sandbox that is not isolated. */
export function unisolatedBridgeTools<T>(tools: Record<string, T> | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [name, t] of Object.entries(tools ?? {})) {
    if (HOST_REACHING_TOOLS.has(name)) continue;
    const shape = t as unknown as ToolShape | null;
    if (name === "web_fetch") {
      const free = shape && typeof shape === "object" ? (shape[SANDBOX_FREE_VARIANT] as T | undefined) : undefined;
      if (free) out[name] = free;
      continue;
    }
    if (name === "browser_screenshot") {
      if (!shape || typeof shape.execute !== "function") continue;
      const execute = shape.execute;
      out[name] = {
        ...shape,
        execute: (input: Record<string, unknown> | undefined, options?: unknown) =>
          input && input.save_path !== undefined ? Promise.resolve(SCREENSHOT_SAVE_REFUSAL) : execute.call(shape, input, options),
      } as unknown as T;
      continue;
    }
    out[name] = t;
  }
  return out;
}

/** The session's tools for a bridged session: unchanged on an isolated sandbox. */
export function bridgeServedTools<T>(tools: Record<string, T> | undefined, sandboxIsolated: boolean): Record<string, T> {
  return sandboxIsolated ? { ...(tools ?? {}) } : unisolatedBridgeTools(tools);
}
