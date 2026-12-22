// Memory stores on a Daytona box are copies of S3 objects that other writers
// (the API, the console, sessions on other computers) change at any time.
// These tests run the real sync against an in-memory box and an in-memory
// bucket that honours If-Match / If-None-Match like S3.

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaytonaSandbox } from "../src/adapters/daytona";
import { AgentMachineManager } from "../src/machines/manager";
import { InMemoryAgentMachineStore } from "../src/machines/ports";
import type { AgentMachineSpec } from "../src/machines/ports";
import { FakeDaytona, fakeDaytonaModule } from "./fake-daytona";

const silent = { log() {}, warn() {} };
const memoryBucket = { endpoint: "https://s3.test", accessKey: "ak", secretKey: "sk", bucketName: "bkt" };
const NOTE = "/mnt/memory/notes/note.md";

class FakeBucket {
  readonly objects = new Map<string, Buffer>();
  readonly puts: string[] = [];
  /** Runs once before the next PUT reaches the bucket. */
  beforePut: (() => void) | null = null;
  failPuts = false;
  failGet: string | null = null;

  set(key: string, text: string) { this.objects.set(key, Buffer.from(text)); }
  text(key: string) { return this.objects.get(key)?.toString("utf8") ?? null; }

  attachTo(adapter: DaytonaSandbox) {
    const etag = (b: Buffer) => `"${createHash("md5").update(b).digest("hex")}"`;
    const fail = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
    const command = (run: (input: Record<string, never>) => unknown) =>
      class { constructor(readonly input: Record<string, never>) {} run() { return run(this.input); } };
    const runtime = {
      client: { send: async (c: { run(): unknown }) => c.run() },
      ListObjectsV2Command: command(({ Prefix }) => ({
        Contents: [...this.objects].filter(([k]) => k.startsWith(Prefix)).map(([Key, b]) => ({ Key, Size: b.byteLength, ETag: etag(b) })),
      })),
      GetObjectCommand: command(({ Key }) => {
        if (Key === this.failGet) throw fail("ServiceUnavailable", 503);
        const b = this.objects.get(Key);
        if (!b) throw fail("NoSuchKey", 404);
        return { Body: b, ETag: etag(b) };
      }),
      PutObjectCommand: command(({ Key, Body, IfMatch, IfNoneMatch }) => {
        const hook = this.beforePut;
        this.beforePut = null;
        hook?.();
        if (this.failPuts) throw fail("ServiceUnavailable", 503);
        const current = this.objects.get(Key);
        if (IfNoneMatch && current) throw fail("PreconditionFailed", 412);
        if (IfMatch && !current) throw fail("NoSuchKey", 404);
        if (IfMatch && etag(current!) !== IfMatch) throw fail("PreconditionFailed", 412);
        this.puts.push(Key);
        this.objects.set(Key, Buffer.from(Body));
        return { ETag: etag(Buffer.from(Body)) };
      }),
    };
    (adapter as unknown as { s3RuntimePromise: unknown }).s3RuntimePromise = Promise.resolve(runtime);
  }
}

const managers: AgentMachineManager[] = [];
afterEach(async () => { await Promise.all(managers.splice(0).map((m) => m.dispose())); });

const spec: AgentMachineSpec = {
  image: "node:22-bookworm", workdir: "/workspace", aptPackages: [],
  bootstrapTools: false, browser: false, idleStopMinutes: 30, sdkMode: "tools_only",
};

/** `adapter()` is a session; in agent scope all of them share one computer. */
function fixture(scope: "session" | "agent") {
  const fake = new FakeDaytona();
  const bucket = new FakeBucket();
  const store = new InMemoryAgentMachineStore();
  let n = 0;
  const adapter = () => {
    const sessionId = `sess-${++n}`;
    let box;
    if (scope === "agent") {
      // One manager per session: each stands for another server process.
      const manager = new AgentMachineManager({ store, daytonaModule: fakeDaytonaModule(fake), apiKey: "k", tickIntervalMs: 0, bootstrap: async () => {} });
      managers.push(manager);
      box = manager.provider({ tenantId: "t", agentId: "a", sessionId, spec });
    }
    const a = new DaytonaSandbox({ sessionId, apiKey: "k", daytonaModule: fakeDaytonaModule(fake), logger: silent, bootstrapTools: false, memoryBucket, ...(box ? { box } : {}) });
    bucket.attachTo(a);
    return a;
  };
  const mount = (a: DaytonaSandbox, readOnly = false) => a.mountMemoryStore({ storeName: "notes", storeId: "store-1", readOnly });
  const sb = () => [...fake.sandboxes.values()].at(-1)!;
  return { fake, bucket, adapter, mount, sb };
}

describe.each(["session", "agent"] as const)("memory store sync (%s scope)", (scope) => {
  async function mounted(files: Record<string, string> = { "note.md": "v1" }) {
    const f = fixture(scope);
    for (const [path, text] of Object.entries(files)) f.bucket.set(`store-1/${path}`, text);
    const a = f.adapter();
    await f.mount(a);
    return { ...f, a };
  }

  it("does not touch the store when a command changed nothing", async () => {
    const { a, bucket } = await mounted();
    await a.exec("true");
    await a.exec("cat /mnt/memory/notes/note.md");
    expect(bucket.puts).toEqual([]);
  });

  it("keeps an edit made elsewhere while an unrelated command ran", async () => {
    const { a, bucket, sb } = await mounted();
    const run = sb().process.executeCommand;
    sb().process.executeCommand = async (cmd, ...rest) => {
      if (cmd.endsWith("echo unrelated")) bucket.set("store-1/note.md", "v2");
      return run(cmd, ...rest);
    };
    await a.exec("echo unrelated");
    expect(bucket.text("store-1/note.md")).toBe("v2");
    expect(await a.exec(`cat ${NOTE}`)).toBe("v2");
  });

  it("keeps a delete made elsewhere, and removes the copy from the box", async () => {
    const { a, bucket, sb } = await mounted({ "note.md": "v1", "keep.md": "k" });
    bucket.objects.delete("store-1/note.md");
    await a.exec("true");
    await a.exec("true");
    expect([...bucket.objects.keys()]).toEqual(["store-1/keep.md"]);
    expect(sb().isFile(NOTE)).toBe(false);
    expect(sb().readText("/mnt/memory/notes/keep.md")).toBe("k");
  });

  it("writes back what the command itself changed and added", async () => {
    const { a, bucket } = await mounted({ "note.md": "v1", "other.md": "o" });
    await a.exec(`echo mine > ${NOTE}; echo new > /mnt/memory/notes/new.md`);
    expect(bucket.text("store-1/note.md")).toBe("mine\n");
    expect(bucket.text("store-1/new.md")).toBe("new\n");
    expect([...bucket.puts].sort()).toEqual(["store-1/new.md", "store-1/note.md"]);
    await a.exec(`echo again > ${NOTE}`);
    expect(bucket.text("store-1/note.md")).toBe("again\n");
  });

  it.each([
    ["an edit", (b: FakeBucket) => b.set("store-1/note.md", "theirs"), "theirs"],
    ["a delete", (b: FakeBucket) => { b.objects.delete("store-1/note.md"); }, null],
  ])("lets %s made elsewhere at the same moment win over the command's own edit", async (_what, elsewhere, expected) => {
    const { a, bucket, sb } = await mounted();
    bucket.beforePut = () => elsewhere(bucket);
    await a.exec(`echo mine > ${NOTE}`);
    expect(bucket.text("store-1/note.md")).toBe(expected);
    expect(sb().readText(NOTE) ?? null).toBe(expected);
    await a.exec("true");
    expect(bucket.text("store-1/note.md")).toBe(expected);
  });

  it("does not replace a file created elsewhere under the same new name", async () => {
    const { a, bucket } = await mounted();
    bucket.beforePut = () => bucket.set("store-1/new.md", "theirs");
    await a.exec("echo mine > /mnt/memory/notes/new.md");
    expect(bucket.text("store-1/new.md")).toBe("theirs");
  });

  it("a local edit that could not be saved is saved by the next command", async () => {
    const { a, bucket } = await mounted();
    bucket.failPuts = true;
    await a.exec(`echo mine > ${NOTE}`);
    expect(bucket.text("store-1/note.md")).toBe("v1");
    bucket.failPuts = false;
    await a.exec("true");
    expect(bucket.text("store-1/note.md")).toBe("mine\n");
  });

  it("the write tool saves, and refuses to overwrite a version it never saw", async () => {
    const { a, bucket } = await mounted();
    await a.writeFile(NOTE, "mine");
    await a.writeFile(NOTE, "mine 2");
    await a.writeFile("/mnt/memory/notes/new.md", "n");
    expect(bucket.text("store-1/note.md")).toBe("mine 2");
    expect(bucket.text("store-1/new.md")).toBe("n");

    bucket.set("store-1/note.md", "theirs");
    await expect(a.writeFile(NOTE, "stale edit")).rejects.toThrow(/changed elsewhere[\s\S]*not saved/);
    expect(bucket.text("store-1/note.md")).toBe("theirs");
    // Reading again shows the other version, and a write on top of it works.
    expect(await a.readFile(NOTE)).toBe("theirs");
    await a.writeFile(NOTE, "merged");
    expect(bucket.text("store-1/note.md")).toBe("merged");

    bucket.objects.delete("store-1/note.md");
    await expect(a.writeFile(NOTE, "stale edit")).rejects.toThrow(/deleted elsewhere/);
    expect(bucket.text("store-1/note.md")).toBeNull();
    await a.writeFile(NOTE, "on purpose");
    expect(bucket.text("store-1/note.md")).toBe("on purpose");
  });

  it("saves files written in parallel", async () => {
    const { a, bucket } = await mounted();
    await Promise.all([
      a.writeFile(NOTE, "one"),
      a.writeFile("/mnt/memory/notes/two.md", "two"),
      a.exec("echo three > /mnt/memory/notes/three.md"),
    ]);
    expect([...bucket.objects.keys()].sort().map((k) => bucket.text(k))).toEqual(["one", "three\n", "two"]);
  });

  it("a background process saves its own edits and keeps the ones made elsewhere", async () => {
    const { a, bucket, fake, sb } = await mounted({ "note.md": "v1", "other.md": "o1" });
    const handle = await a.startProcess("python work.py");
    // The fake records background commands without running them.
    sb().writeText("/mnt/memory/notes/new.md", "from-process\n");
    const [name, session] = [...sb().sessions].at(-1)!;
    fake.completeCommand(name, session.commands[0]!.id, 0);
    bucket.set("store-1/note.md", "v2");
    bucket.objects.delete("store-1/other.md");
    await vi.waitFor(async () => {
      await handle!.getStatus();
      expect(bucket.text("store-1/new.md")).toBe("from-process\n");
    });
    expect(bucket.text("store-1/note.md")).toBe("v2");
    expect(bucket.text("store-1/other.md")).toBeNull();
  });

  it("removes files deleted elsewhere from a read-only store", async () => {
    const f = fixture(scope);
    f.bucket.set("store-1/note.md", "v1");
    const a = f.adapter();
    await f.mount(a, true);
    f.bucket.objects.delete("store-1/note.md");
    await a.exec("true");
    expect(f.sb().isFile(NOTE)).toBe(false);
  });

  it("restores a read-only store's files and never writes them back", async () => {
    const f = fixture(scope);
    f.bucket.set("store-1/note.md", "v1");
    const a = f.adapter();
    await f.mount(a, true);
    f.sb().writeText(NOTE, "tampered");
    await a.exec("true");
    expect(f.sb().readText(NOTE)).toBe("v1");
    expect(f.bucket.puts).toEqual([]);
  });

  it("starts over on a replacement box", async () => {
    const { a, bucket, fake, sb } = await mounted();
    fake.vanish(sb().id);
    bucket.set("store-1/note.md", "v2");
    expect(await a.exec(`cat ${NOTE}`)).toBe("v2");
    expect(bucket.puts).toEqual([]);
  });
});

describe("memory store sync on a computer several sessions share", () => {
  it("a delete made while nothing was attached survives the next session", async () => {
    const f = fixture("agent");
    f.bucket.set("store-1/note.md", "v1");
    const first = f.adapter();
    await f.mount(first);
    await first.destroy();
    f.bucket.objects.delete("store-1/note.md");
    const second = f.adapter();
    await f.mount(second);
    await second.exec("true");
    expect(f.bucket.text("store-1/note.md")).toBeNull();
    expect(f.sb().isFile(NOTE)).toBe(false);
  });

  it("does not copy one store's files into another store that took its name", async () => {
    const f = fixture("agent");
    f.bucket.set("store-1/note.md", "v1");
    await f.mount(f.adapter());
    const second = f.adapter();
    await second.mountMemoryStore({ storeName: "notes", storeId: "store-2", readOnly: false });
    await second.exec("true");
    expect([...f.bucket.objects.keys()]).toEqual(["store-1/note.md"]);
  });

  it("two sessions do not undo each other's edits", async () => {
    const f = fixture("agent");
    f.bucket.set("store-1/note.md", "v1");
    const a = f.adapter();
    const b = f.adapter();
    await f.mount(a);
    await f.mount(b);
    await a.exec(`echo from-a > ${NOTE}`);
    await b.exec("true");
    expect(f.bucket.text("store-1/note.md")).toBe("from-a\n");
    await b.exec(`echo from-b >> ${NOTE}`);
    await a.exec("true");
    expect(f.bucket.text("store-1/note.md")).toBe("from-a\nfrom-b\n");
  });

  it("does not bring back files an earlier release left on the box, and keeps them aside", async () => {
    const f = fixture("agent");
    f.bucket.set("store-1/note.md", "v1");
    // The box as the previous release left it: files, and no record of them.
    const a = f.adapter();
    await a.exec("mkdir -p /mnt/memory/notes; echo gone > /mnt/memory/notes/deleted.md");
    await f.mount(a);
    await a.exec("true");
    expect([...f.bucket.objects.keys()]).toEqual(["store-1/note.md"]);
    expect(f.sb().isFile("/mnt/memory/notes/deleted.md")).toBe(false);
    expect(f.sb().readText("/var/lib/oma/memory-set-aside/notes/deleted.md")).toBe("gone\n");
  });

  // A session box starts with an empty mount, so only a first pull that
  // stopped partway leaves files without a record. Its user may not be able
  // to write to /var/lib/oma.
  it("sets files of an interrupted first pull aside under /tmp on a session box", async () => {
    const f = fixture("session");
    f.bucket.set("store-1/a.md", "a");
    f.bucket.set("store-1/b.md", "b");
    f.bucket.failGet = "store-1/b.md";
    const a = f.adapter();
    await expect(f.mount(a)).rejects.toThrow();
    f.bucket.failGet = null;
    f.bucket.objects.delete("store-1/a.md");
    await a.exec("true");
    expect([...f.bucket.objects.keys()]).toEqual(["store-1/b.md"]);
    expect(f.sb().isFile("/mnt/memory/notes/a.md")).toBe(false);
    expect(f.sb().readText("/tmp/oma/memory-set-aside/notes/a.md")).toBe("a");
  });
});
