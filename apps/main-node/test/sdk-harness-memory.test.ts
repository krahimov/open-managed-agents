// The memory/ directory of the SDK harnesses: notes are written there before a
// turn and saved back after it. The directory outlives the turn.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSdkMemoryPort, materializeMemory, writeBackMemory } from "../src/lib/sdk-harness-memory";
import { buildMemoryRig, TENANT, type MemoryRig } from "./_helpers/memory-rig";

const actor = { type: "user" as const, id: "u" };

let rig: MemoryRig;
let storeId: string;
beforeEach(async () => {
  rig = await buildMemoryRig();
  storeId = (await rig.memoryService.createStore({ tenantId: TENANT, name: "notes" })).id;
});
afterEach(() => rig.cleanup());

const write = (path: string, content: string) =>
  rig.memoryService.writeByPath({ tenantId: TENANT, storeId, path, content, actor });
const list = async () => (await rig.memoryService.listMemories({ tenantId: TENANT, storeId })).map((m) => m.path);
const read = async (path: string) =>
  (await rig.memoryService.readByPath({ tenantId: TENANT, storeId, path }))?.content;
const remove = async (path: string) => {
  const row = await rig.memoryService.readByPath({ tenantId: TENANT, storeId, path });
  await rig.memoryService.deleteById({ tenantId: TENANT, storeId, memoryId: row!.id, actor });
};

describe("SDK harness workdir", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "oma-sdk-memory-"));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  let listing: "ok" | "down" = "ok";
  const port = () =>
    createSdkMemoryPort({
      attachments: async () => [{ storeId, access: "read_write" }],
      memoryService: {
        getStore: (o) => rig.memoryService.getStore(o),
        readByPath: (o) => rig.memoryService.readByPath(o),
        writeByPath: (o) => rig.memoryService.writeByPath(o),
        listMemories: (o) =>
          listing === "ok" ? rig.memoryService.listMemories(o) : Promise.reject(new Error("db down")),
      },
    });
  const file = (rel: string) => join(cwd, "memory", "notes", rel);
  const turn = async (work: () => Promise<void> = async () => {}) => {
    const materialized = await materializeMemory(port(), TENANT, "sess", cwd);
    await work();
    return writeBackMemory(port(), TENANT, "sess", cwd, materialized);
  };

  it("saves edits to notes stored with a leading slash", async () => {
    await write("/note.md", "before");
    expect(await turn(() => writeFile(file("note.md"), "after"))).toEqual({ saved: 1, conflicts: [] });
    expect(await read("/note.md")).toBe("after");
    expect(await list()).toEqual(["/note.md"]);
  });

  it("stores new notes under the canonical path", async () => {
    await turn(async () => {
      await mkdir(file("sub"), { recursive: true });
      await writeFile(file("sub/new.md"), "new");
    });
    expect(await list()).toEqual(["/sub/new.md"]);
  });

  it("does not bring back a note deleted between turns", async () => {
    await write("/old.md", "obsolete");
    await turn(() => writeFile(file("mine.md"), "written by the agent"));
    await remove("/old.md");
    await remove("/mine.md");
    expect(await turn()).toEqual({ saved: 0, conflicts: [] });
    expect(await list()).toEqual([]);
    expect(existsSync(file("old.md"))).toBe(false);
  });

  it("does not bring back a note deleted while the agent was editing it", async () => {
    await write("/old.md", "obsolete");
    const result = await turn(async () => {
      await writeFile(file("old.md"), "edited");
      await remove("/old.md");
    });
    expect(result).toEqual({ saved: 0, conflicts: ["notes/old.md"] });
    expect(await turn()).toEqual({ saved: 0, conflicts: [] });
    expect(await list()).toEqual([]);
  });

  it("keeps a new note when the turn died before saving it", async () => {
    await materializeMemory(port(), TENANT, "sess", cwd);
    await writeFile(file("unsaved.md"), "do not lose me");
    expect(await turn()).toEqual({ saved: 1, conflicts: [] });
    expect(await read("/unsaved.md")).toBe("do not lose me");
  });

  it("keeps the local copies when the store cannot be listed", async () => {
    await write("/a.md", "a");
    await turn();
    listing = "down";
    try {
      await turn();
    } finally {
      listing = "ok";
    }
    expect(await readFile(file("a.md"), "utf8")).toBe("a");
    await remove("/a.md");
    await turn();
    expect(await list()).toEqual([]);
  });
});
