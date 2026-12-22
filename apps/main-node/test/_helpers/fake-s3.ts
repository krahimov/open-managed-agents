// The slice of the S3 API that memory uses, on a loopback port, so tests run
// the real SDK client. ETags are MD5 as on S3 (not the SHA-256 the memory
// index stores as content hash) and conditional PUTs are atomic.

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

interface StoredObject {
  body: Buffer;
  etag: string;
  lastModified: Date;
}

export async function startFakeS3(bucket = "test-bucket") {
  const objects = new Map<string, StoredObject>();
  const requests: string[] = [];
  const state = {
    /** LastModified of the next write. */
    now: new Date("2026-01-01T00:00:00Z"),
    pageSize: 1000,
    /** Runs before a request is answered; tests interleave writers here. */
    before: undefined as undefined | ((method: string, key: string) => void | Promise<void>),
  };
  const put = (key: string, content: string | Buffer) => {
    const body = Buffer.from(content);
    const object = { body, etag: createHash("md5").update(body).digest("hex"), lastModified: state.now };
    objects.set(key, object);
    return object;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://s3");
    const key = decodeURIComponent(url.pathname.slice(`/${bucket}/`.length));
    const listing = url.searchParams.get("list-type") === "2";
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push(`${listing ? "LIST" : req.method} ${listing ? url.searchParams.get("prefix") : key}`);
    await state.before?.(listing ? "LIST" : req.method!, key);

    const fail = (status: number, code: string) => {
      res.writeHead(status, { "content-type": "application/xml" });
      res.end(req.method === "HEAD" ? undefined : `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);
    };
    if (listing) {
      const prefix = url.searchParams.get("prefix") ?? "";
      const from = Number(url.searchParams.get("continuation-token") ?? 0);
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const page = keys.slice(from, from + state.pageSize);
      const next = from + page.length;
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<ListBucketResult><IsTruncated>${next < keys.length}</IsTruncated>` +
          (next < keys.length ? `<NextContinuationToken>${next}</NextContinuationToken>` : "") +
          page.map((k) => {
            const o = objects.get(k)!;
            return `<Contents><Key>${k}</Key><LastModified>${o.lastModified.toISOString()}</LastModified>` +
              `<ETag>&quot;${o.etag}&quot;</ETag><Size>${o.body.length}</Size></Contents>`;
          }).join("") +
          `</ListBucketResult>`,
      );
      return;
    }
    const existing = objects.get(key);
    if (req.method === "PUT") {
      const ifMatch = req.headers["if-match"]?.replace(/"/g, "");
      if (req.headers["if-none-match"] === "*" && existing) return fail(412, "PreconditionFailed");
      if (ifMatch !== undefined && existing?.etag !== ifMatch) return fail(412, "PreconditionFailed");
      res.writeHead(200, { etag: `"${put(key, Buffer.concat(chunks)).etag}"` });
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    if (!existing) return fail(404, "NoSuchKey");
    res.writeHead(200, {
      etag: `"${existing.etag}"`,
      "content-length": existing.body.length,
      "last-modified": existing.lastModified.toUTCString(),
    });
    res.end(req.method === "HEAD" ? undefined : existing.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    objects,
    requests,
    state,
    put,
    text: (key: string) => objects.get(key)?.body.toString("utf8"),
    config: {
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      bucket,
      accessKey: "test",
      secretKey: "test",
      region: "us-east-1",
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export type FakeS3 = Awaited<ReturnType<typeof startFakeS3>>;
