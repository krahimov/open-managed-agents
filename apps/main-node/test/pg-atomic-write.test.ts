// atomicWrite on Postgres: a batch either commits whole or not at all.
//
// The batch used to open a transaction and then run every statement through
// the outer client, i.e. on other connections: each one autocommitted, and
// with every pool connection holding an open transaction nobody could get
// the second connection they were waiting for.
//
// The real-Postgres half is skipped unless PG_TEST_URL is set (see
// pg-queue.test.ts). It creates and drops its own schema, so any scratch
// database works. CI has no Postgres, hence the recording client as well.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import { atomicWrite, asBuilder, type OmaDb } from "@open-managed-agents/db-schema";
import { memories, memory_stores } from "@open-managed-agents/db-schema/cf-auth";
import { SqlMemoryRepo } from "@open-managed-agents/memory-store";
import { SqlAgentRepo } from "../../../packages/agents-store/src/adapters/sql-agent-repo";
import { SqlSessionRepo } from "../../../packages/sessions-store/src/adapters/sql-session-repo";

const PG_URL = process.env.PG_TEST_URL ?? "";
const d = /^postgres(ql)?:\/\//.test(PG_URL) ? describe : describe.skip;
const SCHEMA = `atomic_${process.pid}_${Date.now().toString(36)}`;

describe("atomicWrite statement routing", () => {
  it("sends every statement to the transaction's own connection", async () => {
    const seen: string[] = [];
    const connection = (name: string) => ({
      options: { parsers: {}, serializers: {} },
      unsafe: async (text: string) => {
        seen.push(`${name}: ${text.split(" ")[0]}`);
        return [];
      },
    });
    const db = drizzle({
      ...connection("pool"),
      begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(connection("tx")),
    } as never) as unknown as OmaDb;
    const q = asBuilder(db);
    await atomicWrite(db, [
      q.insert(memory_stores).values({ id: "s", tenant_id: "t", name: "n", created_at: 1 }),
      q.update(memory_stores).set({ name: "m" }).where(eq(memory_stores.id, "s")),
      q.delete(memory_stores).where(eq(memory_stores.id, "s")),
    ]);
    expect(seen).toEqual(["tx: insert", "tx: update", "tx: delete"]);
  });
});

d("atomicWrite on Postgres", () => {
  let client: postgres.Sql;
  let db: OmaDb;

  beforeAll(async () => {
    // One connection: a statement that leaves the transaction waits forever.
    client = postgres(PG_URL, {
      max: 1,
      onnotice: () => {},
      connection: { search_path: SCHEMA },
      types: {
        bigint: { to: 20, from: [20], serialize: (v: number) => v.toString(), parse: (v: string) => Number(v) },
      },
    });
    await client.unsafe(`
      CREATE SCHEMA ${SCHEMA};
      CREATE TABLE memory_stores (id text PRIMARY KEY, tenant_id text NOT NULL, name text NOT NULL,
        description text, created_at bigint NOT NULL, updated_at bigint, archived_at bigint);
      CREATE TABLE memories (id text PRIMARY KEY, store_id text NOT NULL, path text NOT NULL,
        content_sha256 text NOT NULL, etag text NOT NULL, size_bytes bigint NOT NULL,
        created_at bigint NOT NULL, updated_at bigint NOT NULL, UNIQUE (store_id, path));
      CREATE TABLE memory_versions (id text PRIMARY KEY, memory_id text NOT NULL, store_id text NOT NULL,
        operation text NOT NULL, path text, content text, content_sha256 text, size_bytes bigint,
        actor_type text NOT NULL, actor_id text NOT NULL, created_at bigint NOT NULL,
        redacted bigint NOT NULL DEFAULT 0);
      CREATE TABLE agents (id text PRIMARY KEY, tenant_id text NOT NULL, config text NOT NULL,
        version integer NOT NULL, created_at bigint NOT NULL, updated_at bigint, archived_at bigint);
      CREATE TABLE agent_versions (agent_id text NOT NULL, tenant_id text NOT NULL, version integer NOT NULL,
        snapshot text NOT NULL, created_at bigint NOT NULL, PRIMARY KEY (agent_id, version));
      CREATE TABLE sessions (id text PRIMARY KEY, tenant_id text NOT NULL, agent_id text NOT NULL,
        environment_id text NOT NULL, title text NOT NULL, status text NOT NULL, vault_ids text,
        agent_snapshot text, environment_snapshot text, metadata text, created_at bigint NOT NULL,
        updated_at bigint, archived_at bigint, turn_id text, turn_started_at bigint, terminated_at bigint);
      CREATE TABLE session_resources (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL,
        config text NOT NULL, created_at bigint NOT NULL);
    `);
    db = drizzle(client) as unknown as OmaDb;
  });

  afterAll(async () => {
    if (!client) return;
    // A regression leaves the only connection inside a transaction, so drop
    // the schema from a fresh one.
    await client.end({ timeout: 0 });
    const admin = postgres(PG_URL, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  const within = <T>(p: Promise<T>): Promise<T> =>
    Promise.race([
      p,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error("deadlocked waiting for a second connection")), 5_000),
      ),
    ]);

  const memoryRow = (id: string, path: string) => ({
    id, storeId: "s1", path, contentSha256: "sha", etag: "etag", sizeBytes: 1, createdAt: 1, updatedAt: 1,
  });
  const version = (id: string, memoryId: string) => ({
    id, memoryId, storeId: "s1", operation: "created" as const, path: "/a", content: "x",
    contentSha256: "sha", sizeBytes: 1, actor: { type: "user" as const, id: "u" }, createdAt: 1,
  });

  it("commits every statement using a single connection", async () => {
    const repo = new SqlMemoryRepo(db);
    const row = await within(repo.createWithVersion(memoryRow("m-ok", "/ok"), version("v-ok", "m-ok")));
    expect(row).toMatchObject({ id: "m-ok", path: "/ok" });
    expect(await client`SELECT id FROM memory_versions WHERE memory_id = 'm-ok'`).toHaveLength(1);
  });

  it("rolls the first statement back when the second fails", async () => {
    const q = asBuilder(db);
    await client`INSERT INTO memory_stores (id, tenant_id, name, description, created_at) VALUES ('st', 't', 'n', 'before', 1)`;
    await expect(
      within(atomicWrite(db, [
        q.update(memory_stores).set({ description: "after" }).where(eq(memory_stores.id, "st")),
        q.update(memory_stores).set({ name: null as never }).where(eq(memory_stores.id, "st")),
      ])),
    ).rejects.toMatchObject({ cause: { code: "23502" } });
    const [row] = await client`SELECT description FROM memory_stores WHERE id = 'st'`;
    expect(row.description).toBe("before");
  });

  it("does not index a memory whose version row was refused", async () => {
    const repo = new SqlMemoryRepo(db);
    await within(repo.createWithVersion(memoryRow("m-1", "/one"), version("v-dup", "m-1")));
    await expect(
      within(repo.createWithVersion(memoryRow("m-2", "/two"), version("v-dup", "m-2"))),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
    expect(await asBuilder(db).select().from(memories).where(eq(memories.id, "m-2"))).toEqual([]);
  });

  it("does not leave a session behind when one of its resources is refused", async () => {
    const repo = new SqlSessionRepo(db);
    const session = {
      id: "sess", tenantId: "t", agentId: "a", environmentId: "e", title: "", status: "idle" as const,
      vaultIds: null, agentSnapshot: null, environmentSnapshot: null, metadata: null, createdAt: 1,
    };
    const resource = {
      id: "dup", sessionId: "sess", resource: { type: "memory_store", memory_store_id: "s1" } as never, createdAt: 1,
    };
    await expect(within(repo.insertWithResources(session, [resource, resource]))).rejects.toThrow();
    expect(await repo.get("t", "sess")).toBeNull();
    expect(await repo.countResources("sess")).toBe(0);
  });

  it("does not record an agent version when the agent update fails", async () => {
    const repo = new SqlAgentRepo(db, "postgres");
    const config = { id: "agent", name: "A", version: 1 } as never;
    await repo.insert({ id: "agent", tenantId: "t", config, createdAt: 1 });
    await expect(
      within(repo.updateWithVersionSnapshot(
        "t", "agent",
        { config, version: null as never, updatedAt: 2 },
        { agentId: "agent", tenantId: "t", version: 1, snapshot: config, createdAt: 2 },
      )),
    ).rejects.toMatchObject({ cause: { code: "23502" } });
    expect(await repo.listVersions("t", "agent")).toEqual([]);
  });
});
