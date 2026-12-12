// Session outputs in sub-folders: listed with their relative path ("charts/q3.png") and
// downloadable through GET /v1/sessions/:id/outputs/:filename with the path percent-encoded.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, symlink, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { buildSessionRoutes } from "@open-managed-agents/http-routes";
import { isSafeSessionOutputPath } from "@open-managed-agents/shared";
import { nodeOutputsAdapter } from "../src/lib/node-outputs-adapter";

const TENANT = "tnt_out";
const SESSION = "sess_out";
let root: string;
let outside: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "oma-outputs-nested-")));
  outside = await realpath(await mkdtemp(join(tmpdir(), "oma-outputs-outside-")));
  const dir = join(root, TENANT, SESSION);
  await mkdir(join(dir, "charts", "q3"), { recursive: true });
  await writeFile(join(dir, "report.md"), "# Report\n");
  await writeFile(join(dir, "charts", "revenue.csv"), "a,b\n1,2\n");
  await writeFile(join(dir, "charts", "q3", "deep.png"), "png");
  await writeFile(join(outside, "secret.txt"), "nope");
  await symlink(outside, join(dir, "linked-dir")); // a symlinked folder is never walked
  await symlink(join(outside, "secret.txt"), join(dir, "leak.txt")); // a file link pointing outside
  await symlink(join(dir, "report.md"), join(dir, "alias.md")); // a file link that stays inside
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("isSafeSessionOutputPath", () => {
  it("accepts relative paths and rejects traversal", () => {
    for (const ok of ["report.md", "charts/q3.png", "a/b/c/d.txt", ".hidden"]) expect(isSafeSessionOutputPath(ok)).toBe(true);
    for (const bad of ["", "/etc/passwd", "../x", "a/../b", "a//b", "a/./b", "a\\b", "a/", "x\0y", "a/b/c/d/e/f/g/h/i.txt"]) {
      expect(isSafeSessionOutputPath(bad)).toBe(false);
    }
  });
});

describe("nodeOutputsAdapter with sub-folders", () => {
  it("lists files in sub-folders with their relative path, without following symlinked folders", async () => {
    const files = await nodeOutputsAdapter(root).list(TENANT, SESSION);
    expect(files.map((f) => f.filename).sort()).toEqual(["alias.md", "charts/q3/deep.png", "charts/revenue.csv", "report.md"]);
    const csv = files.find((f) => f.filename === "charts/revenue.csv")!;
    expect(csv).toMatchObject({ size_bytes: 8, media_type: "text/csv" });
  });

  it("returns [] for a session without outputs", async () => {
    expect(await nodeOutputsAdapter(root).list(TENANT, "sess_none")).toEqual([]);
  });

  it("reads nested files and refuses paths outside the session folder", async () => {
    const adapter = nodeOutputsAdapter(root);
    const nested = await adapter.read(TENANT, SESSION, "charts/q3/deep.png");
    expect(nested?.size).toBe(3);
    expect(await adapter.read(TENANT, SESSION, "../" + SESSION + "/report.md")).toBeNull();
    expect(await adapter.read(TENANT, SESSION, "charts")).toBeNull(); // a folder is not a file
    expect(await adapter.read(TENANT, SESSION, "/etc/passwd")).toBeNull();
    expect(await adapter.read(TENANT, SESSION, "leak.txt")).toBeNull();
    expect(await adapter.read(TENANT, SESSION, "linked-dir/secret.txt")).toBeNull();
    expect((await adapter.read(TENANT, SESSION, "alias.md"))?.size).toBe(9);
  });
});

describe("GET /v1/sessions/:id/outputs with sub-folders", () => {
  function rig() {
    const services = { sessions: { get: async ({ sessionId }: { sessionId: string }) => (sessionId === SESSION ? { id: SESSION } : null) } } as never;
    const app = new Hono<{ Variables: { tenant_id: string } }>();
    app.use("*", async (c, next) => {
      c.set("tenant_id", TENANT);
      await next();
    });
    app.route("/v1/sessions", buildSessionRoutes({ services, router: { init: async () => {}, getFullStatus: async () => null } as never, outputs: nodeOutputsAdapter(root) }));
    return app;
  }

  it("lists nested files and downloads one by its encoded path", async () => {
    const app = rig();
    const list = await app.request(`/v1/sessions/${SESSION}/outputs`);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { data: Array<{ filename: string }> };
    expect(body.data.map((f) => f.filename)).toContain("charts/revenue.csv");

    const res = await app.request(`/v1/sessions/${SESSION}/outputs/${encodeURIComponent("charts/revenue.csv")}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("a,b\n1,2\n");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="revenue.csv"');
  });

  it("still serves top-level files and rejects traversal", async () => {
    const app = rig();
    expect((await app.request(`/v1/sessions/${SESSION}/outputs/report.md`)).status).toBe(200);
    expect((await app.request(`/v1/sessions/${SESSION}/outputs/${encodeURIComponent("../x/report.md")}`)).status).toBe(400);
    expect((await app.request(`/v1/sessions/${SESSION}/outputs/${encodeURIComponent("linked-dir/secret.txt")}`)).status).toBe(404);
  });
});
