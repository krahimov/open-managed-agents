// Node OutputsAdapter — exposes /mnt/session/outputs for self-hosted sessions.
//
// Local subprocess/litebox providers symlink /mnt/session/outputs to a host
// directory. Remote providers such as Daytona mount the same path through an
// S3-compatible bucket, so the API has to read the matching bucket prefix.

import { createReadStream } from "node:fs";
import { stat as fsStat, readdir as fsReaddir, realpath as fsRealpath, rm as fsRm } from "node:fs/promises";
import { join, resolve as resolvePath, sep } from "node:path";
import { Readable } from "node:stream";
import {
  guessSessionOutputMime,
  isSafeSessionOutputPath,
  SESSION_OUTPUT_MAX_DEPTH,
} from "@open-managed-agents/shared";

/** Listing cap: an outputs folder is for deliverables, not a build tree. */
export const SESSION_OUTPUT_MAX_FILES = 2000;

/** The real path of `path` when it stays inside `realRoot` (symlinks resolved), else null. */
async function realInside(realRoot: string, path: string): Promise<string | null> {
  try {
    const real = await fsRealpath(path);
    return real.startsWith(realRoot + sep) ? real : null;
  } catch {
    return null;
  }
}

export interface S3OutputsAdapterOptions {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  forcePathStyle?: boolean;
  prefix?: string;
}

export function nodeOutputsAdapter(outputsRoot: string) {
  return {
    /** Every file under the session's outputs folder, sub-folders included ("charts/q3.png").
     *  Symlinked directories are not followed (no loops, no escaping the folder). */
    async list(tenantId: string, sessionId: string) {
      const dir = resolvePath(outputsRoot, tenantId, sessionId);
      const out: Array<{
        filename: string;
        size_bytes: number;
        uploaded_at: string;
        media_type: string;
      }> = [];
      let realRootP: Promise<string> | null = null;
      const realRoot = () => (realRootP ??= fsRealpath(dir));
      const walk = async (rel: string, depth: number): Promise<void> => {
        let entries: Array<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }>;
        try {
          entries = await fsReaddir(rel ? join(dir, rel) : dir, { withFileTypes: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
          if (rel) return; // an unreadable sub-folder: skip it
          throw err;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (out.length >= SESSION_OUTPUT_MAX_FILES) return;
          const filename = rel ? `${rel}/${entry.name}` : entry.name;
          if (!isSafeSessionOutputPath(filename)) continue;
          if (entry.isDirectory()) {
            if (depth + 1 < SESSION_OUTPUT_MAX_DEPTH) await walk(filename, depth + 1);
            continue;
          }
          try {
            // Directories via symlink are skipped (Dirent.isDirectory() is false for the link);
            // a symlinked file lists only when it resolves inside the folder, as read() requires.
            if (entry.isSymbolicLink() && !(await realInside(await realRoot(), join(dir, filename)))) continue;
            const st = await fsStat(join(dir, filename));
            if (!st.isFile()) continue;
            out.push({
              filename,
              size_bytes: st.size,
              uploaded_at: new Date(st.mtimeMs).toISOString(),
              media_type: guessSessionOutputMime(filename),
            });
          } catch {
            /* skip unreadable entries */
          }
        }
      };
      await walk("", 0);
      return out;
    },
    async read(tenantId: string, sessionId: string, filename: string) {
      if (!isSafeSessionOutputPath(filename)) return null;
      const root = resolvePath(outputsRoot, tenantId, sessionId);
      let realRoot: string;
      try {
        realRoot = await fsRealpath(root);
      } catch {
        return null;
      }
      // Resolve symlinks: a link (file or folder) pointing outside the session folder is refused.
      const full = await realInside(realRoot, resolvePath(root, filename));
      if (!full) return null;
      let st;
      try {
        st = await fsStat(full);
        if (!st.isFile()) return null;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
      const nodeStream = createReadStream(full);
      const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
      return {
        body: webStream,
        size: st.size,
        contentType: guessSessionOutputMime(filename),
      };
    },
    async deleteAll(tenantId: string, sessionId: string) {
      const dir = resolvePath(outputsRoot, tenantId, sessionId);
      await fsRm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export function nodeS3OutputsAdapter(opts: S3OutputsAdapterOptions) {
  let clientPromise: Promise<{
    client: S3Client;
    ListObjectsV2Command: S3CommandCtor<unknown, ListObjectsV2Output>;
    GetObjectCommand: S3CommandCtor<unknown, GetObjectOutput>;
    DeleteObjectsCommand: S3CommandCtor<unknown, unknown>;
  }> | null = null;

  const ensureClient = async () => {
    if (!clientPromise) {
      clientPromise = (async () => {
        const sdk = (await import(
          /* @vite-ignore */ "@aws-sdk/client-s3" as string
        )) as {
          S3Client: new (cfg: unknown) => S3Client;
          ListObjectsV2Command: S3CommandCtor<unknown, ListObjectsV2Output>;
          GetObjectCommand: S3CommandCtor<unknown, GetObjectOutput>;
          DeleteObjectsCommand: S3CommandCtor<unknown, unknown>;
        };
        const client = new sdk.S3Client({
          endpoint: opts.endpoint,
          region: opts.region ?? "us-east-1",
          forcePathStyle: opts.forcePathStyle ?? true,
          credentials: {
            accessKeyId: opts.accessKeyId,
            secretAccessKey: opts.secretAccessKey,
          },
        });
        return {
          client,
          ListObjectsV2Command: sdk.ListObjectsV2Command,
          GetObjectCommand: sdk.GetObjectCommand,
          DeleteObjectsCommand: sdk.DeleteObjectsCommand,
        };
      })();
    }
    return clientPromise;
  };

  const keyPrefix = (tenantId: string, sessionId: string) =>
    `${opts.prefix ?? ""}session-outputs/${tenantId}/${sessionId}/`;

  return {
    async list(tenantId: string, sessionId: string) {
      const { client, ListObjectsV2Command } = await ensureClient();
      const prefix = keyPrefix(tenantId, sessionId);
      const out: Array<{
        filename: string;
        size_bytes: number;
        uploaded_at: string;
        media_type: string;
      }> = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: opts.bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        for (const obj of page.Contents ?? []) {
          if (!obj.Key || obj.Key.endsWith("/")) continue;
          const filename = obj.Key.slice(prefix.length);
          if (!isSafeSessionOutputPath(filename)) continue;
          if (out.length >= SESSION_OUTPUT_MAX_FILES) break;
          out.push({
            filename,
            size_bytes: obj.Size ?? 0,
            uploaded_at: (obj.LastModified ?? new Date(0)).toISOString(),
            media_type: guessSessionOutputMime(filename),
          });
        }
        token = page.NextContinuationToken;
      } while (token);
      return out;
    },
    async read(_tenantId: string, _sessionId: string, filename: string) {
      if (!isSafeSessionOutputPath(filename)) return null;
      const { client, GetObjectCommand } = await ensureClient();
      const key = `${keyPrefix(_tenantId, _sessionId)}${filename}`;
      try {
        const obj = await client.send(
          new GetObjectCommand({ Bucket: opts.bucket, Key: key }),
        );
        const bytes = obj.Body ? await obj.Body.transformToByteArray() : new Uint8Array();
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          size: obj.ContentLength ?? bytes.byteLength,
          contentType: obj.ContentType ?? guessSessionOutputMime(filename),
        };
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },
    async deleteAll(tenantId: string, sessionId: string) {
      const { client, ListObjectsV2Command, DeleteObjectsCommand } = await ensureClient();
      const prefix = keyPrefix(tenantId, sessionId);
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: opts.bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        const keys = (page.Contents ?? [])
          .map((obj) => obj.Key)
          .filter((key): key is string => typeof key === "string" && key.length > 0);
        for (let i = 0; i < keys.length; i += 1000) {
          const batch = keys.slice(i, i + 1000);
          if (batch.length === 0) continue;
          await client.send(
            new DeleteObjectsCommand({
              Bucket: opts.bucket,
              Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
            }),
          );
        }
        token = page.NextContinuationToken;
      } while (token);
    },
  };
}

interface S3Client {
  send<O>(command: { output?: O }): Promise<O>;
}

type S3CommandCtor<I, O> = new (input: I) => { output?: O };

interface ListObjectsV2Output {
  Contents?: Array<{
    Key?: string;
    Size?: number;
    LastModified?: Date;
  }>;
  NextContinuationToken?: string;
}

interface GetObjectOutput {
  ContentLength?: number;
  ContentType?: string;
  Body?: {
    transformToByteArray(): Promise<Uint8Array>;
  };
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NoSuchKey" ||
    e?.name === "NotFound" ||
    e?.$metadata?.httpStatusCode === 404;
}
