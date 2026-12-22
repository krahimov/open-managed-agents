// S3 memory poller — keeps the SQL `memories` index in sync with writes
// that hit the bucket directly (sandbox FUSE → s3fs → S3 PUT). Plays the
// same role as chokidar for LocalFsBlobStore but for the S3 path that
// remote sandboxes use.
//
// How it runs:
//   - Every N seconds (default 30), list every memory store registered in
//     the `memory_stores` table; for each store the lease holder LISTs
//     the bucket prefix `<storeId>/`, fetches the objects whose ETag the
//     index does not have, and calls memoryRepo.upsertFromEvent with the
//     same payload shape the chokidar watcher uses. Index rows whose object
//     is gone from the bucket are removed (see removeVanished).
//   - Multi-replica safe via a `memory_blob_poller_lease` row per store.
//     Acquired with INSERT ... ON CONFLICT DO UPDATE WHERE expires_at <
//     now (atomic claim). Lease TTL 60s; the holder bumps `expires_at`
//     each cycle. If the holder dies, another replica claims the next
//     poll.
//
// Why polling and not S3 event notifications: most S3-compatible
// endpoints (MinIO, R2 in S3 mode, Wasabi) ship with very different
// notification setups. A 30s LIST against a per-store prefix bounds the
// blast radius while keeping the operator setup to "set 4 env vars".
// Operators on AWS S3 with SQS / SNS notifications can wire those up
// later as a separate adapter behind the same MemoryRepo sink.
//
// `.meta.json` keys are metadata that S3BlobStore used to write next to a
// memory. They are skipped, unless the index has a memory by that name.

import { createHash } from "node:crypto";
import { generateMemoryVersionId } from "@open-managed-agents/shared";
import { getLogger } from "@open-managed-agents/observability";
import { parseR2Key, r2Key, type MemoryRepo, type MemoryRow } from "@open-managed-agents/memory-store";
import type { SqlClient } from "@open-managed-agents/sql-client";

const log = getLogger("s3-memory-poller");

interface PollerS3Object {
  Key?: string;
  LastModified?: Date;
  ETag?: string;
  Size?: number;
}
interface PollerListOutput {
  Contents?: PollerS3Object[];
  IsTruncated?: boolean;
  NextContinuationToken?: string;
}
interface PollerGetOutput {
  ETag?: string;
  Body?: { transformToByteArray(): Promise<Uint8Array> };
}
type PollerCmdCtor<I, O> = new (input: I) => { output?: O };
interface PollerSdk {
  ListObjectsV2Command: PollerCmdCtor<unknown, PollerListOutput>;
  GetObjectCommand: PollerCmdCtor<unknown, PollerGetOutput>;
  HeadObjectCommand: PollerCmdCtor<unknown, unknown>;
}
interface PollerS3Client {
  send<O>(command: { output?: O }): Promise<O>;
  destroy(): void;
}

export interface S3MemoryPollerOptions {
  sql: SqlClient;
  sqlDialect: "postgres" | "sqlite";
  memoryRepo: MemoryRepo;
  /** Per-process token used as the lease owner — survives only this process. */
  replicaId: string;
  intervalMs: number;
  s3: {
    endpoint: string;
    bucket: string;
    accessKey: string;
    secretKey: string;
    region: string;
  };
}

const LEASE_TTL_MS = 60_000;

export async function startS3MemoryPoller(
  opts: S3MemoryPollerOptions,
): Promise<{ stop: () => Promise<void> }> {
  const sdk = (await import(
    /* @vite-ignore */ "@aws-sdk/client-s3" as string
  )) as PollerSdk & { S3Client: new (cfg: unknown) => PollerS3Client };
  const client = new sdk.S3Client({
    endpoint: opts.s3.endpoint,
    region: opts.s3.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: opts.s3.accessKey,
      secretAccessKey: opts.s3.secretKey,
    },
  });

  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> | null = null;

  const tick = async () => {
    if (stopped) return;
    inFlight = runOnce(opts, client, sdk).catch((err) => {
      log.warn({ err, op: "s3_poller.tick_failed" }, "tick failed");
    });
    await inFlight;
    inFlight = null;
    if (!stopped) timer = setTimeout(tick, opts.intervalMs);
  };

  log.info(
    { op: "s3_poller.started", bucket: opts.s3.bucket, interval_ms: opts.intervalMs, replica_id: opts.replicaId },
    "s3 memory poller started",
  );
  // Kick off first cycle on next tick so other init can finish.
  timer = setTimeout(tick, 0);

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (inFlight) await inFlight.catch(() => {});
      try {
        client.destroy();
      } catch {
        /* best-effort */
      }
    },
  };
}

async function runOnce(
  opts: S3MemoryPollerOptions,
  client: PollerS3Client,
  sdk: PollerSdk,
): Promise<void> {
  const stores = await opts.sql
    .prepare(`SELECT id FROM memory_stores WHERE archived_at IS NULL`)
    .all<{ id: string }>();
  const vanished: MemoryRow[] = [];
  let bucketHasMemories = false;
  for (const row of stores.results ?? []) {
    const claimed = await tryClaimLease(opts, row.id);
    if (!claimed) continue;
    try {
      const result = await pollStore(opts, client, sdk, row.id, claimed.lastSeenMs);
      if (result.listed > 0) bucketHasMemories = true;
      vanished.push(...result.vanished);
    } catch (err) {
      log.warn({ err, op: "s3_poller.store_failed", store_id: row.id }, "store poll failed");
    }
  }
  // Not one memory in any store looks like the wrong bucket, not like
  // everybody deleting everything. Keep the index.
  if (bucketHasMemories) await removeVanished(opts, client, sdk, vanished);
  else if (vanished.length > 0) {
    log.warn(
      { op: "s3_poller.bucket_empty", bucket: opts.s3.bucket, indexed: vanished.length },
      "bucket holds no memories but the index does; leaving the index alone",
    );
  }
}

/** Drop index rows whose object is gone, each confirmed on its own. The
 *  last content stays in memory_versions. */
async function removeVanished(
  opts: S3MemoryPollerOptions,
  client: PollerS3Client,
  sdk: PollerSdk,
  rows: MemoryRow[],
): Promise<void> {
  for (const row of rows) {
    try {
      const exists = await client
        .send(new sdk.HeadObjectCommand({ Bucket: opts.s3.bucket, Key: r2Key(row.store_id, row.path) }))
        .then(() => true, (err: unknown) => {
          if (isNotFound(err)) return false;
          throw err;
        });
      if (exists) continue;
      await opts.memoryRepo.deleteFromEvent({
        storeId: row.store_id,
        path: row.path,
        observed: [row],
        actor: { type: "agent_session", id: "s3-poller" },
        nowMs: Date.now(),
        versionId: generateMemoryVersionId(),
      });
    } catch (err) {
      log.warn({ err, op: "s3_poller.delete_failed", store_id: row.store_id }, "stale memory not removed");
    }
  }
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;
}

function normalizeEtag(etag: string | undefined): string {
  return (etag ?? "").replace(/^"(.*)"$/, "$1");
}

interface ClaimedLease {
  lastSeenMs: number;
}

async function tryClaimLease(
  opts: S3MemoryPollerOptions,
  storeId: string,
): Promise<ClaimedLease | null> {
  const now = Date.now();
  const expiresAt = now + LEASE_TTL_MS;
  // Atomic claim: insert a row, renew our own, or take it from a holder
  // whose lease has run out by now.
  const upsert = await opts.sql
    .prepare(
      `INSERT INTO memory_blob_poller_lease (store_id, owner, expires_at, last_seen_ms)
       VALUES (?, ?, ?, 0)
       ON CONFLICT(store_id) DO UPDATE
         SET owner = excluded.owner,
             expires_at = excluded.expires_at
         WHERE memory_blob_poller_lease.expires_at <= ?
            OR memory_blob_poller_lease.owner = excluded.owner`,
    )
    .bind(storeId, opts.replicaId, expiresAt, now)
    .run();
  // SQLite returns changes=0 when WHERE filtered the update out; PG also
  // returns rowCount=0. In either case we lost the race.
  if ((upsert.meta?.changes ?? 0) === 0) {
    // Re-check: maybe we already own a fresh lease (renewing).
    const existing = await opts.sql
      .prepare(
        `SELECT owner, expires_at, last_seen_ms FROM memory_blob_poller_lease WHERE store_id = ?`,
      )
      .bind(storeId)
      .first<{ owner: string; expires_at: number; last_seen_ms: number }>();
    if (!existing) return null;
    if (existing.owner !== opts.replicaId) return null;
    return { lastSeenMs: existing.last_seen_ms ?? 0 };
  }
  // Read back last_seen_ms for the cycle.
  const row = await opts.sql
    .prepare(
      `SELECT last_seen_ms FROM memory_blob_poller_lease WHERE store_id = ?`,
    )
    .bind(storeId)
    .first<{ last_seen_ms: number }>();
  return { lastSeenMs: row?.last_seen_ms ?? 0 };
}

async function pollStore(
  opts: S3MemoryPollerOptions,
  client: PollerS3Client,
  sdk: PollerSdk,
  storeId: string,
  lastSeenMs: number,
): Promise<{ listed: number; vanished: MemoryRow[] }> {
  const prefix = `${storeId}/`;
  let token: string | undefined = undefined;
  let highWater = lastSeenMs;
  let renewAt = Date.now() + LEASE_TTL_MS / 2;
  // Read before the listing: a memory indexed later may be missing from it.
  const indexed = new Map<string, MemoryRow[]>();
  for (const row of await opts.memoryRepo.list(storeId, {})) {
    const key = r2Key(storeId, row.path);
    indexed.set(key, [...(indexed.get(key) ?? []), row]);
  }
  const present = new Set<string>();
  do {
    const list: PollerListOutput = await client.send(
      new sdk.ListObjectsV2Command({
        Bucket: opts.s3.bucket,
        Prefix: prefix,
        ContinuationToken: token,
      }),
    );
    for (const obj of list.Contents ?? []) {
      if (!obj.Key) continue;
      present.add(obj.Key);
      const rows = indexed.get(obj.Key) ?? [];
      if (obj.Key.endsWith(".meta.json") && rows.length === 0) continue;
      const lm = obj.LastModified instanceof Date ? obj.LastModified.getTime() : 0;
      if (lm > highWater) highWater = lm;
      // The ETag decides, not the time: two writes can share a timestamp.
      const listedEtag = normalizeEtag(obj.ETag);
      if (listedEtag ? rows.length > 0 && rows.every((r) => r.etag === listedEtag) : lm <= lastSeenMs) {
        continue;
      }
      const memoryPath = parseR2Key(obj.Key)?.memoryPath;
      if (!memoryPath) continue;
      if (Date.now() >= renewAt) {
        if (!(await saveLease(opts, storeId, lastSeenMs))) throw new Error("lost the poller lease");
        renewAt = Date.now() + LEASE_TTL_MS / 2;
      }
      let get: PollerGetOutput;
      try {
        get = await client.send(
          new sdk.GetObjectCommand({ Bucket: opts.s3.bucket, Key: obj.Key }),
        );
      } catch (err) {
        if (isNotFound(err)) continue; // deleted since the listing
        throw err;
      }
      const bytes = (await get.Body?.transformToByteArray()) ?? new Uint8Array();
      const text = Buffer.from(bytes).toString("utf8");
      const sha = createHash("sha256").update(bytes).digest("hex");
      await opts.memoryRepo.upsertFromEvent({
        storeId,
        path: memoryPath,
        contentSha256: sha,
        // The object's own ETag, of these very bytes: conditional writes
        // compare against it.
        etag: normalizeEtag(get.ETag) || listedEtag || sha,
        sizeBytes: bytes.byteLength,
        actor: { type: "agent_session", id: "s3-poller" },
        nowMs: Date.now(),
        versionId: generateMemoryVersionId(),
        content: text,
      });
    }
    token = list.IsTruncated ? list.NextContinuationToken : undefined;
  } while (token);
  // Renew lease + advance high-water. Only endpoints that list no ETags
  // still need it (and an older replica during a deploy).
  if (!(await saveLease(opts, storeId, highWater))) throw new Error("lost the poller lease");
  return {
    listed: present.size,
    // A row whose etag is still the content hash was never matched to an
    // object in this bucket (written by an older build, or on another blob
    // store), so its absence here proves nothing.
    vanished: [...indexed]
      .filter(([key]) => !present.has(key))
      .flatMap(([, rows]) => rows)
      .filter((row) => row.etag && row.etag !== row.content_sha256),
  };
}

/** Extend our lease. False when another replica has taken it over. */
async function saveLease(
  opts: S3MemoryPollerOptions,
  storeId: string,
  lastSeenMs: number,
): Promise<boolean> {
  const r = await opts.sql
    .prepare(
      `UPDATE memory_blob_poller_lease
          SET expires_at = ?, last_seen_ms = ?
        WHERE store_id = ? AND owner = ?`,
    )
    .bind(Date.now() + LEASE_TTL_MS, lastSeenMs, storeId, opts.replicaId)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}
