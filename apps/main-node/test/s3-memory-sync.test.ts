// Memories on S3: the index the poller keeps, and the writes that rely on it.
// Runs against a loopback fake (no live S3). s3-memory.test.ts is the smoke
// test for a real endpoint.

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteMemoryStoreService, SqlMemoryRepo } from "@open-managed-agents/memory-store";
import { S3BlobStore } from "@open-managed-agents/memory-store/adapters/s3-blob";
import { startS3MemoryPoller } from "../src/lib/s3-memory-poller.js";
import { bootstrapTestDb, type TestDb } from "./_helpers/bootstrap-test-db";
import { startFakeS3, type FakeS3 } from "./_helpers/fake-s3";

const TENANT = "tn";
const actor = { type: "user" as const, id: "u" };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("memories on S3", () => {
  let s3: FakeS3;
  let db: TestDb;
  let repo: SqlMemoryRepo;
  let service: ReturnType<typeof createSqliteMemoryStoreService>;
  let storeId: string;

  beforeEach(async () => {
    s3 = await startFakeS3();
    db = await bootstrapTestDb();
    repo = new SqlMemoryRepo(db.db);
    service = createSqliteMemoryStoreService({
      db: db.db,
      blobs: new S3BlobStore({
        endpoint: s3.config.endpoint,
        bucket: s3.config.bucket,
        accessKeyId: s3.config.accessKey,
        secretAccessKey: s3.config.secretKey,
      }),
    });
    storeId = (await service.createStore({ tenantId: TENANT, name: "notes" })).id;
  });
  afterEach(async () => {
    await s3.stop();
    db.cleanup();
  });

  /** One poll cycle: the first runs at once, stop() waits for it. */
  const poll = async (replicaId = "replica-1") => {
    const poller = await startS3MemoryPoller({
      sql: db.sql,
      sqlDialect: "sqlite",
      memoryRepo: repo,
      replicaId,
      intervalMs: 60_000,
      s3: s3.config,
    });
    await new Promise((r) => setTimeout(r, 10));
    await poller.stop();
  };
  const write = (path: string, content: string, base?: string) =>
    service.writeByPath({
      tenantId: TENANT,
      storeId,
      path,
      content,
      actor,
      ...(base !== undefined ? { precondition: { type: "content_sha256" as const, content_sha256: sha256(base) } } : {}),
    });
  const list = () => service.listMemories({ tenantId: TENANT, storeId });
  const read = async (path: string) => (await service.readByPath({ tenantId: TENANT, storeId, path }))?.content;
  const versions = () => service.listVersions({ tenantId: TENANT, storeId });
  /** An index row as builds before this change wrote it. */
  const legacyRow = (id: string, path: string, content: string, etag = sha256(content)) =>
    db.sql
      .prepare(
        `INSERT INTO memories (id, store_id, path, content_sha256, etag, size_bytes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
      )
      .bind(id, storeId, path, sha256(content), etag, content.length)
      .run();

  describe("one note, one index row", () => {
    it("polling does not list an API note a second time", async () => {
      const created = await write("/a.md", "v1");
      await poll();
      expect((await list()).map((m) => [m.id, m.path])).toEqual([[created.id, "/a.md"]]);
      expect(await versions()).toHaveLength(1);
    });

    it("a note first seen in the bucket can be edited through the API", async () => {
      s3.put(`${storeId}/dir/a.md`, "from a sandbox");
      await poll();
      const [row] = await list();
      expect(row).toMatchObject({
        path: "/dir/a.md",
        content_sha256: sha256("from a sandbox"),
        etag: s3.objects.get(`${storeId}/dir/a.md`)!.etag,
      });
      await write("/dir/a.md", "edited", "from a sandbox");
      expect(s3.text(`${storeId}/dir/a.md`)).toBe("edited");
    });

    it("a note indexed by an older build keeps its row, stays editable and is not re-versioned", async () => {
      s3.put(`${storeId}/old.md`, "old");
      await legacyRow("mem-old", "old.md", "old");
      // Before any poll: the row still carries the hash instead of the ETag.
      await write("/old.md", "edited", "old");
      expect(await read("old.md")).toBe("edited");

      s3.put(`${storeId}/old2.md`, "old2");
      await legacyRow("mem-old2", "old2.md", "old2");
      await poll();
      const rows = await list();
      expect(rows.map((m) => [m.id, m.path]).sort()).toEqual([["mem-old", "old.md"], ["mem-old2", "old2.md"]]);
      expect(rows.find((m) => m.id === "mem-old2")!.etag).toBe(s3.objects.get(`${storeId}/old2.md`)!.etag);
      expect((await versions()).filter((v) => v.memory_id === "mem-old2")).toEqual([]);
    });

    it("existing duplicate rows are kept, and both follow the object", async () => {
      s3.put(`${storeId}/a.md`, "v1");
      await legacyRow("mem-api", "/a.md", "v1", s3.objects.get(`${storeId}/a.md`)!.etag);
      await legacyRow("mem-poller", "a.md", "v1");
      s3.put(`${storeId}/a.md`, "v2");
      await poll();
      const rows = await list();
      expect(rows.map((m) => m.id).sort()).toEqual(["mem-api", "mem-poller"]);
      expect(new Set(rows.map((m) => m.content_sha256))).toEqual(new Set([sha256("v2")]));
      // Deleting the note takes its second row along.
      await service.deleteById({ tenantId: TENANT, storeId, memoryId: "mem-api", actor });
      expect(await list()).toEqual([]);
    });

    it("a stale edit is still refused", async () => {
      s3.put(`${storeId}/a.md`, "v1");
      await legacyRow("mem", "a.md", "v1");
      s3.put(`${storeId}/a.md`, "someone else's v2");
      await expect(write("/a.md", "mine", "v1")).rejects.toMatchObject({ code: "memory_precondition_failed" });
      expect(s3.text(`${storeId}/a.md`)).toBe("someone else's v2");
    });
  });

  describe("metadata does not live next to notes", () => {
    it("writing and deleting /report leaves /report.meta.json alone", async () => {
      await write("/report.meta.json", `{"original":true}`);
      const report = await write("/report", "body");
      await service.deleteById({ tenantId: TENANT, storeId, memoryId: report.id, actor });
      expect(await read("/report.meta.json")).toBe(`{"original":true}`);
      expect([...s3.objects.keys()]).toEqual([`${storeId}/report.meta.json`]);
      await poll();
      expect((await list()).map((m) => m.path)).toEqual(["/report.meta.json"]);
    });

    it("a sidecar left by an older build is not indexed and goes with its note", async () => {
      const note = await write("/note.md", "body");
      s3.put(`${storeId}/note.md.meta.json`, `{"actor_type":"user","actor_id":"u"}`);
      await poll();
      expect((await list()).map((m) => m.path)).toEqual(["/note.md"]);
      await service.deleteById({ tenantId: TENANT, storeId, memoryId: note.id, actor });
      expect([...s3.objects.keys()]).toEqual([]);
    });
  });

  describe("what a poll picks up", () => {
    it("a new note and a rewrite that share the timestamp of the last poll", async () => {
      s3.put(`${storeId}/a.md`, "a1");
      await poll();
      s3.put(`${storeId}/a.md`, "a2");
      s3.put(`${storeId}/b.md`, "b1");
      await poll();
      expect((await list()).map((m) => [m.path, m.content_sha256])).toEqual([
        ["/a.md", sha256("a2")],
        ["/b.md", sha256("b1")],
      ]);
    });

    it("reads only objects that changed", async () => {
      s3.put(`${storeId}/a.md`, "a");
      s3.put(`${storeId}/b.md`, "b");
      await poll();
      s3.requests.length = 0;
      s3.state.now = new Date("2026-01-02T00:00:00Z");
      s3.put(`${storeId}/a.md`, "a"); // same bytes again, as the sandbox sync does
      s3.put(`${storeId}/b.md`, "b2");
      await poll();
      expect(s3.requests.filter((r) => r.startsWith("GET"))).toEqual([`GET ${storeId}/b.md`]);
    });

    it("a deletion, across listing pages, keeping the last content in history", async () => {
      s3.state.pageSize = 2;
      for (const n of [1, 2, 3, 4, 5]) s3.put(`${storeId}/${n}.md`, `note ${n}`);
      await poll();
      s3.objects.delete(`${storeId}/3.md`);
      await poll();
      expect((await list()).map((m) => m.path)).toEqual(["/1.md", "/2.md", "/4.md", "/5.md"]);
      const history = (await versions()).filter((v) => v.path === "/3.md");
      expect(history.map((v) => v.operation).sort()).toEqual(["created", "deleted"]);
      expect(history.find((v) => v.operation === "created")!.content).toBe("note 3");
    });

    it("does not drop a note that is written again while the poll runs", async () => {
      s3.put(`${storeId}/a.md`, "a");
      s3.put(`${storeId}/keep.md`, "keep");
      await poll();
      s3.objects.delete(`${storeId}/a.md`);
      s3.state.before = (method, key) => {
        if (method === "HEAD" && key.endsWith("/a.md")) s3.put(key, "back again");
      };
      await poll();
      s3.state.before = undefined;
      expect((await list()).map((m) => m.path)).toEqual(["/a.md", "/keep.md"]);
      await poll();
      expect(await read("/a.md")).toBe("back again");
    });

    it("keeps the index when the bucket holds no memories at all", async () => {
      s3.put(`${storeId}/a.md`, "a");
      s3.put(`${storeId}/b.md`, "b");
      await poll();
      s3.objects.clear();
      await poll();
      expect(await list()).toHaveLength(2);
    });

    it("keeps rows that never matched an object in this bucket", async () => {
      s3.put(`${storeId}/a.md`, "a");
      await legacyRow("mem-elsewhere", "/written-on-local-disk.md", "x");
      await poll();
      expect((await list()).map((m) => m.path)).toEqual(["/a.md", "/written-on-local-disk.md"]);
    });
  });

  describe("poller lease", () => {
    const setLease = (owner: string, expiresAt: number) =>
      db.sql
        .prepare(`INSERT INTO memory_blob_poller_lease (store_id, owner, expires_at, last_seen_ms) VALUES (?, ?, ?, 0)`)
        .bind(storeId, owner, expiresAt)
        .run();

    it("is not taken over before it expires", async () => {
      s3.put(`${storeId}/a.md`, "a");
      await setLease("other", Date.now() + 30_000);
      await poll("me");
      expect(s3.requests).toEqual([]);
    });

    it("is taken over once it has expired, and renewed by its holder", async () => {
      s3.put(`${storeId}/a.md`, "a");
      await setLease("other", Date.now() - 1);
      await poll("me");
      await poll("me");
      expect(s3.requests.filter((r) => r.startsWith("LIST"))).toHaveLength(2);
      const lease = await db.sql
        .prepare(`SELECT owner, last_seen_ms FROM memory_blob_poller_lease WHERE store_id = ?`)
        .bind(storeId)
        .first();
      expect(lease).toEqual({ owner: "me", last_seen_ms: s3.state.now.getTime() });
    });
  });
});
