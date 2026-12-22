// Local filesystem implementation of memory-store's BlobStore — backs
// memory-store content with a directory tree on the host instead of R2/S3.
//
// File layout: <baseDir>/<key> with parents auto-created. Each file holds
// the memory's text content and nothing else is stored next to it: any
// sibling name is a valid memory path. Etag is the sha256 hex of content.
//
// Writes go to a temporary file that is renamed into place, so readers never
// see half a note. The precondition check and the rename run under a per-file
// lock. The lock is per process: replicas sharing one directory still race.
//
// SECURITY: this adapter has no isolation between memory stores beyond
// directory paths. Multi-tenant deployments must scope baseDir per tenant
// or use a real S3-backed adapter. Local dev / single-tenant only.

import { promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type {
  BlobMetadata,
  BlobPrecondition,
  BlobReadResult,
  BlobStore,
} from "../ports";

export interface LocalFsBlobStoreOptions {
  /** Root directory under which memory store content lives. */
  baseDir: string;
}

/** Tail of the pending writes per absolute path, shared by all instances. */
const writeLocks = new Map<string, Promise<unknown>>();

async function withWriteLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const run = (writeLocks.get(path) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  writeLocks.set(path, tail);
  try {
    return await run;
  } finally {
    if (writeLocks.get(path) === tail) writeLocks.delete(path);
  }
}

export class LocalFsBlobStore implements BlobStore {
  /** Absolute path to the directory holding blob content. Public so callers
   *  that need filesystem access alongside the BlobStore API (e.g. the local
   *  sandbox bind-mounting memory stores) can read it without re-resolving. */
  readonly baseDir: string;

  constructor(opts: LocalFsBlobStoreOptions) {
    this.baseDir = resolve(opts.baseDir);
  }

  async head(key: string): Promise<BlobMetadata | null> {
    try {
      const path = this.pathFor(key);
      const stat = await fs.stat(path);
      const buf = await fs.readFile(path);
      const etag = sha256Hex(buf);
      return { etag, size: stat.size };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async getText(key: string): Promise<BlobReadResult | null> {
    try {
      const path = this.pathFor(key);
      const buf = await fs.readFile(path);
      const text = buf.toString("utf8");
      return {
        text,
        etag: sha256Hex(buf),
        size: buf.byteLength,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async put(
    key: string,
    body: string,
    opts?: {
      precondition?: BlobPrecondition;
      actorMetadata?: { actor_type: string; actor_id: string };
    },
  ): Promise<BlobMetadata | null> {
    const path = this.pathFor(key);
    return withWriteLock(path, async () => {
      const existing = opts?.precondition ? await this.head(key) : null;
      if (opts?.precondition?.type === "ifNoneMatch") {
        if (existing) return null; // create-only and key already present
      } else if (opts?.precondition?.type === "ifMatch") {
        if (!existing || existing.etag !== opts.precondition.etag) return null;
      }

      const buf = Buffer.from(body, "utf8");
      // Outside every store directory, and with the suffix the directory
      // watchers skip, so no agent or index ever sees it.
      const tmp = join(this.baseDir, ".tmp", `${randomUUID()}.meta.json`);
      await fs.mkdir(dirname(tmp), { recursive: true });
      await fs.mkdir(dirname(path), { recursive: true });
      try {
        await fs.writeFile(tmp, buf);
        await fs.rename(tmp, path);
      } catch (err) {
        await fs.rm(tmp, { force: true });
        throw err;
      }
      return { etag: sha256Hex(buf), size: buf.byteLength };
    });
  }

  async delete(key: string): Promise<void> {
    const path = this.pathFor(key);
    await withWriteLock(path, () => fs.rm(path, { force: true }));
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private pathFor(key: string): string {
    // Strip any leading slash to keep keys workdir-relative; reject path
    // traversal via the resolve() check below.
    const rel = key.replace(/^\/+/, "");
    const full = join(this.baseDir, rel);
    if (!full.startsWith(this.baseDir)) {
      throw new Error(`LocalFsBlobStore: path traversal rejected for key ${key}`);
    }
    return full;
  }
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}
