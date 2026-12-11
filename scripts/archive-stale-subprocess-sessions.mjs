#!/usr/bin/env node
// Archive sessions that are still on a subprocess environment and whose
// agent is gone (deleted) or archived. Such sessions can never run again
// under OMA_REQUIRE_ISOLATED_SANDBOX=1 (their sandbox is refused), and
// nothing will ever move them to an isolated environment, so they only
// clutter session lists and the orphan-recovery scan.
//
// Safe by construction:
//   - it talks to the engine's HTTP API only (GET lists, POST
//     /v1/sessions/:id/archive), never the database;
//   - dry run by default: pass --apply to archive;
//   - only sessions whose environment explicitly names
//     config.sandbox.provider "subprocess", and whose agent returns 404 or
//     has archived_at set;
//   - a session that is running or rescheduling is skipped, never archived.
//
// Usage:
//   node scripts/archive-stale-subprocess-sessions.mjs [--base http://127.0.0.1:8798] [--apply]
// Auth: AUTH_DISABLED engines need none; otherwise set OMA_API_KEY (sent as
// x-api-key; never printed).

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const baseIdx = args.indexOf("--base");
const base = (baseIdx >= 0 ? args[baseIdx + 1] : process.env.OMA_BASE_URL || "http://127.0.0.1:8798").replace(/\/$/, "");
const headers = { accept: "application/json", ...(process.env.OMA_API_KEY ? { "x-api-key": process.env.OMA_API_KEY } : {}) };

async function api(method, path) {
  const res = await fetch(`${base}${path}`, { method, headers });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

async function listAll(path) {
  const out = [];
  let cursor;
  for (let page = 0; page < 1000; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const { status, body } = await api("GET", `${path}${sep}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (status !== 200) throw new Error(`GET ${path} -> ${status}: ${JSON.stringify(body).slice(0, 300)}`);
    const items = Array.isArray(body) ? body : body?.data ?? [];
    out.push(...items);
    cursor = Array.isArray(body) ? undefined : body?.next_cursor ?? body?.next_page;
    if (!cursor || items.length === 0) break;
  }
  return out;
}

const environments = await listAll("/v1/environments?status=any");
const subprocessEnvs = new Map(
  environments
    .filter((e) => (e?.config?.sandbox?.provider ?? "").trim().toLowerCase() === "subprocess")
    .map((e) => [e.id, e]),
);

const sessions = await listAll("/v1/sessions");
const agentState = new Map();
async function agentStatus(id) {
  if (!id) return "deleted";
  if (agentState.has(id)) return agentState.get(id);
  const { status, body } = await api("GET", `/v1/agents/${encodeURIComponent(id)}`);
  const state = status === 404 ? "deleted" : status === 200 ? (body?.archived_at ? "archived" : "live") : `error ${status}`;
  agentState.set(id, state);
  return state;
}

const summary = { scanned: sessions.length, on_subprocess: 0, candidates: 0, archived: 0, skipped_busy: 0, failed: 0, kept_live_agent: 0 };
for (const s of sessions) {
  if (s.archived_at || !subprocessEnvs.has(s.environment_id)) continue;
  summary.on_subprocess++;
  const agentId = s.agent?.id ?? s.agent_id;
  const state = await agentStatus(agentId);
  if (state !== "deleted" && state !== "archived") {
    if (state === "live") summary.kept_live_agent++;
    else console.log(`skip ${s.id}: agent ${agentId} lookup ${state}`);
    continue;
  }
  summary.candidates++;
  if (s.status === "running" || s.status === "rescheduling") {
    summary.skipped_busy++;
    console.log(`skip ${s.id}: ${s.status} (agent ${agentId} ${state})`);
    continue;
  }
  if (!apply) {
    console.log(`would archive ${s.id} (agent ${agentId} ${state}, env ${s.environment_id}, status ${s.status})`);
    continue;
  }
  const { status, body } = await api("POST", `/v1/sessions/${encodeURIComponent(s.id)}/archive`);
  if (status === 200) {
    summary.archived++;
    console.log(`archived ${s.id} (agent ${agentId} ${state})`);
  } else {
    summary.failed++;
    console.log(`failed ${s.id}: ${status} ${JSON.stringify(body).slice(0, 200)}`);
  }
}

console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", base, subprocess_environments: [...subprocessEnvs.keys()], ...summary }));
if (summary.failed > 0) process.exitCode = 1;
