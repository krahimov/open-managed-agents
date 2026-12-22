// Memory store routes — REST CRUD on memory_stores + memories + versions.
// Wraps services.memory directly. Mounted by main-node; the CF worker serves
// the same surface from apps/main/src/routes/memory.ts.

import { Hono, type Context } from "hono";
import type { RouteServicesArg } from "../types";
import { resolveServices } from "../types";
import {
  MemoryBlobStoreError,
  MemoryContentTooLargeError,
  MemoryNotFoundError,
  MemoryPreconditionFailedError,
  MemoryStoreNotFoundError,
  MemoryValidationError,
  type Actor,
  type MemoryVersionRow,
  type WritePrecondition,
} from "@open-managed-agents/memory-store";

interface Vars {
  Variables: { tenant_id: string; user_id?: string };
}

export interface MemoryRoutesDeps {
  services: RouteServicesArg;
}

/** Same statuses as the CF routes. Anything unexpected stays a 500. */
function errorResponse(c: Context, err: unknown): Response {
  if (err instanceof MemoryStoreNotFoundError || err instanceof MemoryNotFoundError) {
    return c.json({ error: err.message }, 404);
  }
  if (err instanceof MemoryPreconditionFailedError) {
    return c.json({ error: err.code, detail: err.message }, 409);
  }
  if (err instanceof MemoryValidationError || err instanceof MemoryContentTooLargeError) {
    return c.json({ error: err.message }, 400);
  }
  if (err instanceof MemoryBlobStoreError) {
    console.error("memory_blob_store_error:", err.message, err.cause);
    return c.json({ error: err.code, detail: "blob store unavailable; try again" }, 503);
  }
  throw err;
}

/** At most `depth` path segments below `prefix`. Notes are stored with and
 *  without a leading slash, so it does not count on either side. */
function withinDepth(path: string, prefix: string, depth: number): boolean {
  const rest = path.replace(/^\//, "").slice(prefix.replace(/^\//, "").length);
  return rest.split("/").filter(Boolean).length <= depth;
}

/** Actor nested the way the SDK types it. */
function toApiVersion(v: MemoryVersionRow, opts: { content: boolean }) {
  const { actor_type, actor_id, content, redacted, ...rest } = v;
  return {
    ...rest,
    ...(opts.content ? { content: content ?? undefined } : {}),
    path: v.path ?? undefined,
    content_sha256: v.content_sha256 ?? undefined,
    size_bytes: v.size_bytes ?? undefined,
    actor: { type: actor_type, id: actor_id },
    redacted: redacted || undefined,
  };
}

export function buildMemoryRoutes(deps: MemoryRoutesDeps) {
  const app = new Hono<Vars>();
  app.onError((err, c) => errorResponse(c, err));

  const actorOf = (c: Context<Vars>): Actor => ({
    type: "user",
    id: c.var.user_id ?? c.var.tenant_id,
  });

  app.post("/", async (c) => {
    const services = resolveServices(deps.services, c);
    const body = await c.req.json<{ name: string; description?: string }>();
    if (!body.name) return c.json({ error: "name is required" }, 400);
    const row = await services.memory.createStore({
      tenantId: c.var.tenant_id,
      name: body.name,
      description: body.description,
    });
    return c.json(row, 201);
  });

  app.get("/", async (c) => {
    const services = resolveServices(deps.services, c);

    // status: enum filter on archive state. Whitelist strictly — any
    // unknown value is a 400, NOT a silent fallback to "any". Allowing
    // arbitrary strings here would mask client bugs (typo'd "active "
    // returning every row looks like a feature).
    const statusRaw = c.req.query("status");
    let status: "active" | "archived" | "any" | undefined;
    if (statusRaw !== undefined) {
      if (statusRaw === "active" || statusRaw === "archived" || statusRaw === "any") {
        status = statusRaw;
      } else {
        return c.json(
          {
            error: {
              type: "invalid_request_error",
              code: "invalid_status",
              message: `Invalid status '${statusRaw}'; expected one of active|archived|any.`,
            },
          },
          400,
        );
      }
    }

    // created_after / created_before: ISO timestamps → epoch ms. Reject
    // unparseable values explicitly so the client knows it's a malformed
    // request, not just "no results".
    const parseMs = (
      raw: string | undefined,
      field: string,
    ): { value: number | undefined; err?: Response } => {
      if (raw === undefined) return { value: undefined };
      const ms = Date.parse(raw);
      if (Number.isNaN(ms)) {
        return {
          value: undefined,
          err: c.json(
            {
              error: {
                type: "invalid_request_error",
                code: "invalid_timestamp",
                message: `Invalid ${field} '${raw}'; expected ISO-8601 timestamp.`,
              },
            },
            400,
          ),
        };
      }
      return { value: ms };
    };
    const createdAfterRes = parseMs(c.req.query("created_after"), "created_after");
    if (createdAfterRes.err) return createdAfterRes.err;
    const createdBeforeRes = parseMs(c.req.query("created_before"), "created_before");
    if (createdBeforeRes.err) return createdBeforeRes.err;

    // include_archived: legacy back-compat — older console builds sent
    // this checkbox boolean before the 3-way status chip existed.
    // Maps to status=any when the new `status` param isn't set. The
    // service layer keeps both for the same reason.
    const includeArchivedRaw = c.req.query("include_archived");
    const includeArchived = includeArchivedRaw === "true";

    const rows = await services.memory.listStores({
      tenantId: c.var.tenant_id,
      ...(status !== undefined ? { status } : {}),
      ...(includeArchivedRaw !== undefined ? { includeArchived } : {}),
      ...(createdAfterRes.value !== undefined
        ? { createdAfter: createdAfterRes.value }
        : {}),
      ...(createdBeforeRes.value !== undefined
        ? { createdBefore: createdBeforeRes.value }
        : {}),
    });
    return c.json({ data: rows });
  });

  app.get("/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    const row = await services.memory.getStore({
      tenantId: c.var.tenant_id,
      storeId: c.req.param("id"),
    });
    if (!row) return c.json({ error: "Memory store not found" }, 404);
    return c.json(row);
  });

  app.post("/:id/memories", async (c) => {
    const services = resolveServices(deps.services, c);
    const body = await c.req.json<{
      path: string;
      content: string;
      precondition?:
        | { type: "content_sha256"; content_sha256: string }
        | { type: "not_exists" };
    }>();
    if (!body.path || body.content === undefined) {
      return c.json({ error: "path and content are required" }, 400);
    }
    if (typeof body.content !== "string") return c.json({ error: "content must be a string" }, 400);
    const row = await services.memory.writeByPath({
      tenantId: c.var.tenant_id,
      storeId: c.req.param("id"),
      path: body.path,
      content: body.content,
      precondition: body.precondition,
      actor: actorOf(c),
    });
    return c.json(row, 201);
  });

  app.get("/:id/memories", async (c) => {
    const services = resolveServices(deps.services, c);
    const pathPrefix = c.req.query("path_prefix") ?? undefined;
    const depth = parseInt(c.req.query("depth") ?? "", 10);
    const rows = await services.memory.listMemories({
      tenantId: c.var.tenant_id,
      storeId: c.req.param("id"),
      pathPrefix,
    });
    return c.json({
      data:
        pathPrefix && depth >= 0
          ? rows.filter((m) => withinDepth(m.path, pathPrefix, depth))
          : rows,
    });
  });

  app.get("/:id/memories/:mid", async (c) => {
    const services = resolveServices(deps.services, c);
    const row = await services.memory.readById({
      tenantId: c.var.tenant_id,
      storeId: c.req.param("id"),
      memoryId: c.req.param("mid"),
    }).catch((err: unknown) => {
      if (err instanceof MemoryStoreNotFoundError) return null;
      throw err;
    });
    if (!row) return c.json({ error: "Memory not found" }, 404);
    return c.json(row);
  });

  app.on(["PUT", "POST"], "/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    const body = await c.req.json<{ name?: string; description?: string | null }>();
    return c.json(
      await services.memory.updateStore({
        tenantId: c.var.tenant_id,
        storeId: c.req.param("id"),
        name: body.name,
        description: body.description,
      }),
    );
  });

  app.post("/:id/archive", async (c) => {
    const services = resolveServices(deps.services, c);
    return c.json(
      await services.memory.archiveStore({
        tenantId: c.var.tenant_id,
        storeId: c.req.param("id"),
      }),
    );
  });

  app.delete("/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    await services.memory.deleteStore({
      tenantId: c.var.tenant_id,
      storeId: c.req.param("id"),
    });
    return c.json({ type: "memory_store_deleted", id: c.req.param("id") });
  });

  app.on(["PATCH", "POST"], "/:id/memories/:mid", async (c) => {
    const services = resolveServices(deps.services, c);
    const body = await c.req.json<{
      path?: string;
      content?: string;
      precondition?: WritePrecondition;
    }>();
    if (body.content !== undefined && typeof body.content !== "string") {
      return c.json({ error: "content must be a string" }, 400);
    }
    return c.json(
      await services.memory.updateById({
        tenantId: c.var.tenant_id,
        storeId: c.req.param("id"),
        memoryId: c.req.param("mid"),
        path: body.path,
        content: body.content,
        precondition: body.precondition,
        actor: actorOf(c),
      }),
    );
  });

  app.delete("/:id/memories/:mid", async (c) => {
    const services = resolveServices(deps.services, c);
    await services.memory.deleteById({
      tenantId: c.var.tenant_id,
      storeId: c.req.param("id"),
      memoryId: c.req.param("mid"),
      expectedSha: c.req.query("expected_content_sha256") ?? undefined,
      actor: actorOf(c),
    });
    return c.json({ type: "memory_deleted", id: c.req.param("mid") });
  });

  app.get("/:id/memory_versions", async (c) => {
    const services = resolveServices(deps.services, c);
    const versions = await services.memory.listVersions({
      tenantId: c.var.tenant_id,
      storeId: c.req.param("id"),
      memoryId: c.req.query("memory_id") ?? undefined,
    });
    return c.json({ data: versions.map((v) => toApiVersion(v, { content: false })) });
  });

  app.get("/:id/memory_versions/:vid", async (c) => {
    const services = resolveServices(deps.services, c);
    const version = await services.memory.getVersion({
      tenantId: c.var.tenant_id,
      storeId: c.req.param("id"),
      versionId: c.req.param("vid"),
    });
    if (!version) return c.json({ error: "Memory version not found" }, 404);
    return c.json(toApiVersion(version, { content: true }));
  });

  app.post("/:id/memory_versions/:vid/redact", async (c) => {
    const services = resolveServices(deps.services, c);
    const version = await services.memory.redactVersion({
      tenantId: c.var.tenant_id,
      storeId: c.req.param("id"),
      versionId: c.req.param("vid"),
    });
    return c.json(toApiVersion(version, { content: true }));
  });

  return app;
}
