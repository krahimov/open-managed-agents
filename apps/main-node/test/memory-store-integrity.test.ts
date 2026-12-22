// What a memory store must never do to somebody's notes: mix two writes,
// overwrite a neighbour, or lose a rewritten note to a late delete notice.
// Local blobs + SQLite, as on a self-hosted server.

import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalFsBlobStore } from "@open-managed-agents/memory-store/adapters/local-fs-blob";
import { processMemoryEvent } from "@open-managed-agents/queue/handlers/memory-events";
import { startNodeMemoryQueue } from "../src/lib/node-memory-queue";
import { buildMemoryRig, TENANT, type MemoryRig } from "./_helpers/memory-rig";

const actor = { type: "user" as const, id: "u" };
const quiet = { log: () => {}, warn: () => {} };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

let rig: MemoryRig;
let storeId: string;
beforeEach(async () => {
  rig = await buildMemoryRig();
  storeId = (await rig.memoryService.createStore({ tenantId: TENANT, name: "notes" })).id;
});
afterEach(() => rig.cleanup());

const write = (path: string, content: string, base?: string) =>
  rig.memoryService.writeByPath({
    tenantId: TENANT,
    storeId,
    path,
    content,
    actor,
    ...(base !== undefined ? { precondition: { type: "content_sha256" as const, content_sha256: sha256(base) } } : {}),
  });
const list = async () => (await rig.memoryService.listMemories({ tenantId: TENANT, storeId })).map((m) => m.path);
const read = async (path: string) =>
  (await rig.memoryService.readByPath({ tenantId: TENANT, storeId, path }))?.content;
const remove = async (path: string) => {
  const row = await rig.memoryService.readByPath({ tenantId: TENANT, storeId, path });
  await rig.memoryService.deleteById({ tenantId: TENANT, storeId, memoryId: row!.id, actor });
};

describe("concurrent edits", () => {
  it("one of several writers with the same base wins, whole", async () => {
    await write("/docs", "original");
    for (let round = 0; round < 20; round++) {
      const base = (await read("/docs"))!;
      const drafts = [`${round} first`, `${round} the second and longer`, `${round} 3`];
      const results = await Promise.allSettled(drafts.map((draft) => write("/docs", draft, base)));
      const winners = drafts.filter((_, i) => results[i].status === "fulfilled");
      expect(winners).toHaveLength(1);
      expect(await read("/docs")).toBe(winners[0]);
      for (const r of results) {
        if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "memory_precondition_failed" });
      }
    }
  });

  it("holds across two stores on one directory, and create-only creates once", async () => {
    const twoStores = [0, 1].map(() => new LocalFsBlobStore({ baseDir: rig.memoryRoot }));
    const created = await Promise.all(
      twoStores.map((s, i) => s.put("s/new", `writer ${i}`, { precondition: { type: "ifNoneMatch", value: "*" } })),
    );
    expect(created.filter(Boolean)).toHaveLength(1);
  });

  it("leaves nothing but the note behind", async () => {
    await write("/docs", "one");
    await write("/docs", "two");
    expect(readdirSync(join(rig.memoryRoot, storeId))).toEqual(["docs"]);
    expect(readdirSync(join(rig.memoryRoot, ".tmp"))).toEqual([]);
  });
});

describe("neighbouring paths", () => {
  it("/report and /report.meta.json are independent notes", async () => {
    await write("/report.meta.json", `{"original":true}`);
    await write("/report", "body");
    expect(await read("/report.meta.json")).toBe(`{"original":true}`);
    await remove("/report");
    expect(await read("/report.meta.json")).toBe(`{"original":true}`);
    expect(await list()).toEqual(["/report.meta.json"]);
  });

  it("an old metadata sidecar goes with its note, an indexed note of that name does not", async () => {
    const sidecar = `{"actor_type":"user","actor_id":"u"}`;
    await write("/a", "a");
    await writeFile(join(rig.memoryRoot, storeId, "a.meta.json"), sidecar);
    await remove("/a");
    expect(existsSync(join(rig.memoryRoot, storeId, "a.meta.json"))).toBe(false);

    await write("/b", "b");
    await write("/b.meta.json", sidecar);
    await remove("/b");
    expect(await read("/b.meta.json")).toBe(sidecar);
  });
});

describe("path spellings", () => {
  it("finds and edits a note with or without the leading slash", async () => {
    const created = await write("/tasks.md", "v1");
    const edited = await write("tasks.md", "v2", "v1");
    expect(edited).toMatchObject({ id: created.id, path: "/tasks.md" });
    await write("plain.md", "v1");
    await write("/plain.md", "v2", "v1");
    expect(await list()).toEqual(["/tasks.md", "plain.md"]);
  });

  it("prefix listings match either spelling", async () => {
    await write("/notes/a.md", "a");
    await write("notes/b.md", "b");
    await write("/other.md", "c");
    for (const pathPrefix of ["/notes/", "notes/"]) {
      const rows = await rig.memoryService.listMemories({ tenantId: TENANT, storeId, pathPrefix });
      expect(rows.map((r) => r.path)).toEqual(["/notes/a.md", "notes/b.md"]);
    }
    expect(await rig.memoryService.listMemories({ tenantId: TENANT, storeId, pathPrefix: "/" })).toHaveLength(3);
  });
});

describe("a hash precondition", () => {
  it("fails when there is no note to match", async () => {
    await expect(write("/a.md", "new", "something")).rejects.toMatchObject({ code: "memory_precondition_failed" });
    expect(await list()).toEqual([]);
    await write("/a.md", "plain upserts still create");
    expect(await list()).toEqual(["/a.md"]);
  });
});

describe("late delete notices", () => {
  const notice = (action: "DeleteObject" | "PutObject") =>
    processMemoryEvent(
      { account: "node", action, bucket: "local", object: { key: `${storeId}/a.md` }, eventTime: "" },
      { blobs: rig.blobs, resolveRepo: () => rig.memoryRepo, logger: quiet },
    );

  it("do not remove a note that was written again", async () => {
    await write("/a.md", "v1");
    await remove("/a.md");
    const again = await write("/a.md", "v2");
    await notice("PutObject");
    await notice("DeleteObject");
    expect(await list()).toEqual(["/a.md"]);
    await write("/a.md", "v3", "v2");
    expect((await rig.memoryService.readByPath({ tenantId: TENANT, storeId, path: "/a.md" }))!.id).toBe(again.id);
  });

  it("do not remove a note rewritten while the notice is handled", async () => {
    await write("/a.md", "v1");
    await rig.blobs.delete(`${storeId}/a.md`);
    await processMemoryEvent(
      { account: "node", action: "DeleteObject", bucket: "local", object: { key: `${storeId}/a.md` }, eventTime: "" },
      {
        resolveRepo: () => rig.memoryRepo,
        logger: quiet,
        blobs: {
          getText: async (key) => {
            const seen = await rig.blobs.getText(key); // gone…
            await rig.blobs.put(key, "v2"); // …and back before the index is touched
            await notice("PutObject");
            return seen;
          },
        },
      },
    );
    expect(await read("/a.md")).toBe("v2");
  });

  it("still remove a note whose object is gone", async () => {
    await write("/a.md", "v1");
    await rig.blobs.delete(`${storeId}/a.md`);
    await notice("DeleteObject");
    expect(await list()).toEqual([]);
  });
});

describe("local watcher", () => {
  it("indexes sandbox writes and leaves API notes with one row and their own history", async () => {
    const watcher = await startNodeMemoryQueue({
      mode: "in-memory",
      memoryRepo: rig.memoryRepo,
      memoryBlobs: rig.blobs,
      memoryRoot: rig.memoryRoot,
      logger: quiet,
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      await write("api.md", "v1");
      await write("api.md", "v2", "v1");
      await writeFile(join(rig.memoryRoot, storeId, "sandbox.md"), "from bash");
      const deadline = Date.now() + 5_000;
      while (!(await list()).includes("/sandbox.md") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      await new Promise((r) => setTimeout(r, 300));
      expect(await list()).toEqual(["/sandbox.md", "api.md"]);
      const versions = await rig.memoryService.listVersions({ tenantId: TENANT, storeId });
      expect(versions.filter((v) => v.path === "api.md").map((v) => v.operation).sort()).toEqual(["created", "modified"]);
      expect(versions).toHaveLength(3);
    } finally {
      await watcher.stop();
    }
  });
});
