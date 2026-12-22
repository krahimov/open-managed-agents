// Memories on Postgres + S3, the hosted setup, with the tables as the
// migrations create them. SQLite covers the behaviour (s3-memory-sync.test.ts);
// this covers what only Postgres can get wrong: its SQL, its NOT NULL columns
// and two replicas at once.
//
// Skipped unless PG_TEST_URL is set (see pg-queue.test.ts). It creates and
// drops its own schema, so any scratch database works.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import type { OmaDb } from "@open-managed-agents/db-schema";
import { createSqliteMemoryStoreService, SqlMemoryRepo } from "@open-managed-agents/memory-store";
import { S3BlobStore } from "@open-managed-agents/memory-store/adapters/s3-blob";
import { processMemoryEvent } from "@open-managed-agents/queue/handlers/memory-events";
import { createPostgresSqlClient, type SqlClient } from "@open-managed-agents/sql-client";
import { startS3MemoryPoller } from "../src/lib/s3-memory-poller.js";
import { startFakeS3, type FakeS3 } from "./_helpers/fake-s3";

const PG_URL = process.env.PG_TEST_URL ?? "";
const d = /^postgres(ql)?:\/\//.test(PG_URL) ? describe : describe.skip;
const SCHEMA = `memory_${process.pid}_${Date.now().toString(36)}`;
const TENANT = "tn";
const actor = { type: "user" as const, id: "u" };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

d("memories on Postgres and S3", () => {
  let client: postgres.Sql;
  let sql: SqlClient;
  let repo: SqlMemoryRepo;
  let s3: FakeS3;
  let service: ReturnType<typeof createSqliteMemoryStoreService>;
  let storeId: string;

  beforeAll(async () => {
    client = postgres(PG_URL, {
      max: 4,
      onnotice: () => {},
      connection: { search_path: SCHEMA },
      types: {
        bigint: { to: 20, from: [20], serialize: (v: number) => v.toString(), parse: (v: string) => Number(v) },
      },
    });
    await client.unsafe(`CREATE SCHEMA ${SCHEMA}`);
    const migration = readFileSync(new URL("../migrations/0000_consolidated.sql", import.meta.url), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (/^\s*CREATE .*"memor/.test(statement)) await client.unsafe(statement);
    }
    const url = new URL(PG_URL);
    url.searchParams.set("search_path", SCHEMA);
    sql = await createPostgresSqlClient(url.toString());
  });
  afterAll(async () => {
    await client?.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await client?.end();
  });
  beforeEach(async () => {
    s3 = await startFakeS3();
    const db = drizzle(client) as unknown as OmaDb;
    repo = new SqlMemoryRepo(db);
    service = createSqliteMemoryStoreService({
      db,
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
    await client`DELETE FROM memory_stores`;
    await s3.stop();
  });

  const poll = async (replicaId = "replica-1") => {
    const poller = await startS3MemoryPoller({
      sql, sqlDialect: "postgres", memoryRepo: repo, replicaId, intervalMs: 60_000, s3: s3.config,
    });
    await new Promise((r) => setTimeout(r, 10));
    await poller.stop();
  };
  const write = (path: string, content: string, base?: string) =>
    service.writeByPath({
      tenantId: TENANT, storeId, path, content, actor,
      ...(base !== undefined ? { precondition: { type: "content_sha256" as const, content_sha256: sha256(base) } } : {}),
    });
  const list = async () =>
    (await service.listMemories({ tenantId: TENANT, storeId })).map((m) => [m.path, m.content_sha256]);

  it("API notes and bucket notes end up with one row each, and stay editable", async () => {
    await write("/api.md", "v1");
    s3.put(`${storeId}/sandbox.md`, "v1");
    await client`INSERT INTO memories (id, store_id, path, content_sha256, etag, size_bytes, created_at, updated_at)
      VALUES ('mem-old', ${storeId}, 'old.md', ${sha256("v1")}, ${sha256("v1")}, 2, 1, 1)`;
    s3.put(`${storeId}/old.md`, "v1");
    await poll();
    const paths = ["/api.md", "/sandbox.md", "/old.md"];
    expect((await list()).map(([p]) => p).sort()).toEqual(["/api.md", "/sandbox.md", "old.md"]);
    for (const path of paths) await write(path, "v2", "v1");
    expect(await list()).toHaveLength(3);
    for (const path of paths) expect(s3.text(storeId + path)).toBe("v2");
  });

  it("replicas polling together index a note once", async () => {
    for (let n = 0; n < 5; n++) s3.put(`${storeId}/${n}.md`, `note ${n}`);
    await Promise.all(["a", "b", "c"].map(poll));
    expect(await list()).toHaveLength(5);
    expect(await service.listVersions({ tenantId: TENANT, storeId })).toHaveLength(5);
    expect(s3.requests.filter((r) => r.startsWith("LIST"))).toHaveLength(1);
  });

  it("a vanished object takes its row along; a late delete notice does not", async () => {
    s3.put(`${storeId}/a.md`, "a");
    s3.put(`${storeId}/b.md`, "b");
    await poll();
    s3.objects.delete(`${storeId}/a.md`);
    await poll();
    expect(await list()).toEqual([["/b.md", sha256("b")]]);
    await processMemoryEvent(
      { account: "node", action: "DeleteObject", bucket: "b", object: { key: `${storeId}/b.md` }, eventTime: "" },
      {
        resolveRepo: () => repo,
        blobs: new S3BlobStore({
          endpoint: s3.config.endpoint, bucket: s3.config.bucket,
          accessKeyId: s3.config.accessKey, secretAccessKey: s3.config.secretKey,
        }),
        logger: { log: () => {}, warn: () => {} },
      },
    );
    expect(await list()).toEqual([["/b.md", sha256("b")]]);
  });

  it("redacting a version works with the NOT NULL columns", async () => {
    await write("/a.md", "secret");
    await write("/a.md", "clean");
    const old = (await service.listVersions({ tenantId: TENANT, storeId })).find((v) => v.operation === "created")!;
    const redacted = await service.redactVersion({ tenantId: TENANT, storeId, versionId: old.id });
    expect(redacted).toMatchObject({ redacted: true, path: null, content: null, content_sha256: null, size_bytes: null });
    expect(await client`SELECT 1 FROM memory_versions WHERE content = 'secret'`).toHaveLength(0);
  });
});
