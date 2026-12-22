// /v1/memory_stores on the self-hosted server: the calls the console and the
// SDK make, and what a caller sees when one is refused.

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { buildMemoryRoutes, jsonObjectBodies } from "@open-managed-agents/http-routes";
import { buildMemoryRig, TENANT, type MemoryRig } from "./_helpers/memory-rig";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

let rig: MemoryRig;
let app: Hono<{ Variables: { tenant_id: string } }>;
let store: string;

beforeEach(async () => {
  rig = await buildMemoryRig();
  app = new Hono<{ Variables: { tenant_id: string } }>();
  // The outer handler as in index.ts: what the routes do not recognise reaches it.
  app.onError((err, c) =>
    err instanceof HTTPException ? err.getResponse() : c.json({ error: err.message }, 500),
  );
  app.use("*", async (c, next) => {
    c.set("tenant_id", c.req.header("x-tenant") ?? TENANT);
    await next();
  });
  app.use("*", jsonObjectBodies);
  app.route("/v1/memory_stores", buildMemoryRoutes({ services: { memory: rig.memoryService } as never }));
  store = `/v1/memory_stores/${(await rig.memoryService.createStore({ tenantId: TENANT, name: "notes" })).id}`;
});
afterEach(() => rig.cleanup());

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const add = async (path: string, content: string) =>
  (await call("POST", `${store}/memories`, { path, content })).body as { id: string };

describe("memory store routes", () => {
  it("rename, archive and delete a store", async () => {
    expect(await call("PUT", store, { name: "renamed" })).toMatchObject({ status: 200, body: { name: "renamed" } });
    expect(await call("POST", store, { description: "d" })).toMatchObject({
      status: 200,
      body: { name: "renamed", description: "d" },
    });
    const archived = await call("POST", `${store}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.body.archived_at).toBeTruthy();
    expect(await call("DELETE", store)).toMatchObject({ status: 200, body: { type: "memory_store_deleted" } });
    expect((await call("GET", store)).status).toBe(404);
  });

  it("edit, rename and delete a memory", async () => {
    const { id } = await add("/a.md", "one");
    expect(
      await call("POST", `${store}/memories/${id}`, {
        content: "two",
        precondition: { type: "content_sha256", content_sha256: sha256("one") },
      }),
    ).toMatchObject({ status: 200, body: { id, content_sha256: sha256("two") } });
    expect(await call("PATCH", `${store}/memories/${id}`, { path: "/b.md" })).toMatchObject({
      status: 200,
      body: { path: "/b.md" },
    });
    expect((await call("GET", `${store}/memories/${id}`)).body).toMatchObject({ path: "/b.md", content: "two" });
    expect((await call("DELETE", `${store}/memories/${id}?expected_content_sha256=${sha256("one")}`)).status).toBe(409);
    expect(await call("DELETE", `${store}/memories/${id}`)).toMatchObject({
      status: 200,
      body: { type: "memory_deleted", id },
    });
    expect((await call("GET", `${store}/memories/${id}`)).status).toBe(404);
  });

  it("list, read and redact versions", async () => {
    const { id } = await add("/a.md", "secret");
    await add("/a.md", "clean");
    await add("/other.md", "x");
    const listed = (await call("GET", `${store}/memory_versions?memory_id=${id}`)).body.data;
    expect(listed.map((v: any) => v.operation).sort()).toEqual(["created", "modified"]);
    expect(listed[0]).toMatchObject({ memory_id: id, path: "/a.md", actor: { type: "user", id: TENANT } });
    expect(listed[0]).not.toHaveProperty("content");

    const first = listed.find((v: any) => v.operation === "created").id;
    expect((await call("GET", `${store}/memory_versions/${first}`)).body.content).toBe("secret");
    const redacted = await call("POST", `${store}/memory_versions/${first}/redact`);
    expect(redacted).toMatchObject({ status: 200, body: { id: first, redacted: true } });
    const after = (await call("GET", `${store}/memory_versions/${first}`)).body;
    expect(after.redacted).toBe(true);
    for (const field of ["content", "path", "content_sha256", "size_bytes"]) expect(after).not.toHaveProperty(field);
    expect((await call("GET", `${store}/memory_versions/none`)).status).toBe(404);
  });

  it("limits a listing to a depth below the prefix", async () => {
    for (const p of ["/p/a.md", "p/b.md", "/p/deep/c.md", "/q.md"]) await add(p, p);
    const paths = async (query: string) =>
      (await call("GET", `${store}/memories?${query}`)).body.data.map((m: any) => m.path);
    expect(await paths("path_prefix=/p/&depth=1")).toEqual(["/p/a.md", "p/b.md"]);
    expect(await paths("path_prefix=/p/")).toHaveLength(3);
    expect(await paths("path_prefix=/&depth=1")).toEqual(["/q.md"]);
  });
});

describe("refused requests", () => {
  it("answer 400 with the reason for names and paths that cannot be stored", async () => {
    for (const name of ["finance/team", "x".repeat(256), "a\0b", 7]) {
      for (const [method, path] of [["POST", "/v1/memory_stores"], ["PUT", store]]) {
        const res = await call(method, path, { name });
        expect([method, name, res.status]).toEqual([method, name, 400]);
        expect(res.body.error).toMatch(/name/i);
      }
    }
    const { id } = await add("/ok.md", "ok");
    for (const path of ["/../up.md", "/a\0b", "/" + "x".repeat(2000)]) {
      const created = await call("POST", `${store}/memories`, { path, content: "x" });
      const moved = await call("PATCH", `${store}/memories/${id}`, { path });
      expect([path.slice(0, 20), created.status, moved.status]).toEqual([path.slice(0, 20), 400, 400]);
      expect(created.body.error).toMatch(/path/i);
    }
    expect((await call("POST", `${store}/memories`, { path: "/n", content: 5 })).status).toBe(400);
    expect((await call("POST", `${store}/memories`, { path: "/n", content: "x".repeat(200_000) })).status).toBe(400);
  });

  it("answer 400 for a body that is not a JSON object", async () => {
    for (const path of ["/v1/memory_stores", store, `${store}/memories`]) {
      expect([path, (await call("POST", path, null)).status]).toEqual([path, 400]);
    }
  });

  it("answer 409 for a stale edit, also when the note is gone", async () => {
    const precondition = { type: "content_sha256", content_sha256: sha256("base") };
    const edit = { path: "/a.md", content: "mine", precondition };
    expect(await call("POST", `${store}/memories`, edit)).toMatchObject({
      status: 409,
      body: { error: "memory_precondition_failed" },
    });
    await add("/a.md", "theirs");
    expect((await call("POST", `${store}/memories`, edit)).status).toBe(409);
    expect(
      (await call("POST", `${store}/memories`, { ...edit, precondition: { type: "not_exists" } })).status,
    ).toBe(409);
  });

  it("answer 404 across tenants, and change nothing", async () => {
    const { id } = await add("/a.md", "mine");
    const [version] = (await call("GET", `${store}/memory_versions`)).body.data;
    const other = { "x-tenant": "someone-else" };
    for (const [method, path, body] of [
      ["PUT", store, { name: "stolen" }],
      ["POST", `${store}/archive`, undefined],
      ["DELETE", store, undefined],
      ["GET", `${store}/memories`, undefined],
      ["POST", `${store}/memories/${id}`, { content: "stolen" }],
      ["DELETE", `${store}/memories/${id}`, undefined],
      ["GET", `${store}/memory_versions`, undefined],
      ["GET", `${store}/memory_versions/${version.id}`, undefined],
      ["POST", `${store}/memory_versions/${version.id}/redact`, undefined],
    ] as const) {
      expect([method, path, (await call(method, path, body, other)).status]).toEqual([method, path, 404]);
    }
    expect((await call("GET", `${store}/memories/${id}`)).body.content).toBe("mine");
    expect((await call("GET", store)).body).toMatchObject({ name: "notes", archived_at: null });
  });
});
