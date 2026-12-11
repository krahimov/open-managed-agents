// G22 — carry agent changes into the agent's OPEN sessions.
//
// A session freezes its agent at creation (agent_snapshot) and every turn
// reads that snapshot, so an edit to the agent row reaches only sessions
// created afterwards. refreshOpenSessionSnapshots merges chosen parts of the
// live agent into every open session of that agent, modelled on
// refreshSessionsAfterGraft (lib/session-graft-refresh.ts): all pages of the
// agent's open sessions, a compare-and-swap merge per session against its
// current row, and one failing session never stops the others.
//
// It merges, never replaces:
//   - "skills": the union of the snapshot's and the agent's skill refs (a
//     ref the agent also has takes the agent's version). A ref leaves the
//     snapshot only when the caller names it in `detachSkills`.
//   - "oma": per key of `omaKeys` (default OMA_REFRESH_KEYS), the agent's
//     value replaces the snapshot's, and a key the agent no longer has is
//     removed.
//   - "system": only the agent's own prompt is replaced. A snapshot can
//     carry enrichments appended after it (the install bridge's Slack
//     signal protocol), so the snapshot's prompt must START with the
//     agent's prompt as of the snapshot's version (`baseSystem`); that
//     prefix is swapped for the live prompt and the rest kept. A snapshot
//     whose prompt does not start with its base is left alone and reported
//     in `system_skipped`. On a swap the snapshot's `version` moves to the
//     live version, so the next refresh finds the right base.
// The pinned `effective_policy`, MCP servers, metadata and everything else
// in the snapshot are never touched.

import type { AgentConfig } from "@open-managed-agents/shared";
import type { GraftSessionRow, GraftSessionsPort } from "./session-graft-refresh";

export type SessionRefreshField = "system" | "skills" | "oma";
export const SESSION_REFRESH_FIELDS: readonly SessionRefreshField[] = ["system", "skills", "oma"];

/** `_oma` keys a refresh carries by default. */
export const OMA_REFRESH_KEYS = [
  "harness",
  "sdk_tools",
  "allowed_harnesses",
  "reasoning_level",
  "aux_model",
  "mcp_tool_loading",
] as const;
export type OmaRefreshKey = (typeof OMA_REFRESH_KEYS)[number];

export function isOmaRefreshKey(value: unknown): value is OmaRefreshKey {
  return typeof value === "string" && (OMA_REFRESH_KEYS as readonly string[]).includes(value);
}

export interface RefreshSpec {
  fields: readonly SessionRefreshField[];
  /** Keys merged for "oma" (default OMA_REFRESH_KEYS). */
  omaKeys?: readonly OmaRefreshKey[];
  /** Skill ids to remove from the snapshot (only with "skills"). */
  detachSkills?: readonly string[];
  /** The agent's prompt at a given version, for "system" (null = unknown). */
  baseSystem?: (version: number | undefined) => string | null;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The snapshot with `live` merged in per `spec`, or null when nothing
 * changes. `systemSkipped` is set when "system" was asked for and the
 * snapshot's prompt could not be matched to its base.
 */
export function refreshAgentSnapshot(
  snapshot: AgentConfig,
  live: AgentConfig,
  spec: RefreshSpec,
): { snapshot: AgentConfig | null; systemSkipped: boolean } {
  const next: Record<string, unknown> = { ...snapshot };
  let changed = false;
  let systemSkipped = false;

  if (spec.fields.includes("oma")) {
    for (const key of spec.omaKeys ?? OMA_REFRESH_KEYS) {
      const want = (live as unknown as Record<string, unknown>)[key];
      const have = next[key];
      if (same(want, have)) continue;
      if (want === undefined) delete next[key];
      else next[key] = want;
      changed = true;
    }
  }

  if (spec.fields.includes("skills")) {
    const detach = new Set(spec.detachSkills ?? []);
    const liveSkills = live.skills ?? [];
    const byId = new Map(liveSkills.map((s) => [s.skill_id, s]));
    const merged: NonNullable<AgentConfig["skills"]> = [];
    const seen = new Set<string>();
    for (const s of snapshot.skills ?? []) {
      if (detach.has(s.skill_id) || seen.has(s.skill_id)) continue;
      seen.add(s.skill_id);
      merged.push(byId.get(s.skill_id) ?? s);
    }
    for (const s of liveSkills) {
      if (detach.has(s.skill_id) || seen.has(s.skill_id)) continue;
      seen.add(s.skill_id);
      merged.push(s);
    }
    if (!same(merged, snapshot.skills ?? [])) {
      next.skills = merged;
      changed = true;
    }
  }

  if (spec.fields.includes("system")) {
    const current = snapshot.system ?? "";
    const want = live.system ?? "";
    if (current !== want) {
      const base = spec.baseSystem?.(snapshot.version) ?? null;
      if (base !== null && current.startsWith(base)) {
        next.system = want + current.slice(base.length);
        if (typeof live.version === "number") next.version = live.version;
        if (next.system !== current) changed = true;
      } else {
        systemSkipped = true;
      }
    }
  }

  return { snapshot: changed ? (next as unknown as AgentConfig) : null, systemSkipped };
}

export interface SessionSnapshotRefreshReport {
  /** Sessions whose snapshot changed. */
  refreshed: string[];
  /** Sessions whose prompt carries text that is not the agent's base: left alone. */
  system_skipped: string[];
  failed: Array<{ session_id: string; error: string }>;
  /** Set when the open sessions could not all be listed. */
  listing_error: string | null;
  complete: boolean;
}

export const SESSION_REFRESH_PAGE_SIZE = 200;

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/**
 * Merge `live` into every open session of `agentId` (all pages; archived
 * and terminated sessions are skipped by the listing and again by the CAS).
 */
export async function refreshOpenSessionSnapshots(
  sessions: GraftSessionsPort,
  input: { tenantId: string; agentId: string; live: AgentConfig } & RefreshSpec,
  onError?: (sessionId: string, err: unknown) => void,
): Promise<SessionSnapshotRefreshReport> {
  const { tenantId, agentId, live } = input;
  const report: SessionSnapshotRefreshReport = {
    refreshed: [],
    system_skipped: [],
    failed: [],
    listing_error: null,
    complete: false,
  };
  if (input.fields.length === 0) {
    report.complete = true;
    return report;
  }

  const ids = new Set<string>();
  try {
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await sessions.listPage({
        tenantId,
        agentId,
        includeArchived: false,
        excludeTerminated: true,
        limit: SESSION_REFRESH_PAGE_SIZE,
        cursor,
      });
      for (const row of page.items) ids.add(row.id);
      cursor = page.nextCursor;
      if (cursor !== undefined) {
        if (seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
      }
    } while (cursor !== undefined);
  } catch (err) {
    onError?.(agentId, err);
    report.listing_error = errorText(err);
  }

  for (const id of ids) {
    let skipped = false;
    const merge = (row: GraftSessionRow) => {
      skipped = false;
      if (row.agent_id !== agentId || !row.agent_snapshot) return null;
      if (row.agent_snapshot.id && row.agent_snapshot.id !== agentId) return null;
      const out = refreshAgentSnapshot(row.agent_snapshot, live, input);
      skipped = out.systemSkipped;
      return out.snapshot ? { agentSnapshot: out.snapshot } : null;
    };
    try {
      const result = await sessions.mergeOpenConfig({ tenantId, sessionId: id, merge });
      if (result.outcome === "updated") report.refreshed.push(id);
      if (skipped && result.outcome !== "closed" && result.outcome !== "not_found") {
        report.system_skipped.push(id);
      }
    } catch (err) {
      onError?.(id, err);
      report.failed.push({ session_id: id, error: errorText(err) });
    }
  }
  report.complete = report.listing_error === null && report.failed.length === 0;
  return report;
}

/**
 * What an agent update carries into open sessions on its own (POST
 * /v1/agents/:id). Only the engine keys: `sdk_tools` and
 * `allowed_harnesses` always (new, so only clients that use them see a
 * change), and `harness` when the agent is or was bridged — a harness
 * change on any other agent keeps today's behaviour of reaching only new
 * sessions. The prompt and skills move only on an explicit
 * POST /v1/agents/:id/refresh-sessions.
 */
export function autoRefreshKeys(before: AgentConfig, after: AgentConfig): OmaRefreshKey[] {
  const keys: OmaRefreshKey[] = [];
  if (!same(before.sdk_tools, after.sdk_tools)) keys.push("sdk_tools");
  if (!same(before.allowed_harnesses, after.allowed_harnesses)) keys.push("allowed_harnesses");
  const bridged = before.sdk_tools === "bridged" || after.sdk_tools === "bridged";
  if (bridged && !same(before.harness, after.harness)) keys.push("harness");
  return keys;
}

/** The agent's prompt per version, from its history rows plus the live row. */
export function systemByVersion(
  live: AgentConfig,
  history: Array<{ version: number; snapshot: AgentConfig }>,
): (version: number | undefined) => string | null {
  const map = new Map<number, string>();
  for (const h of history) map.set(h.version, h.snapshot.system ?? "");
  if (typeof live.version === "number") map.set(live.version, live.system ?? "");
  return (version) => (typeof version === "number" && map.has(version) ? map.get(version)! : null);
}
