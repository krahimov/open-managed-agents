// Request bodies: a body that is not a JSON object is the caller's mistake
// (400), not a server fault. Route handlers read `c.req.json()` and use its
// fields straight away, so malformed JSON or `null` used to surface as a 500.

import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";

function invalidBody(message: string): HTTPException {
  return new HTTPException(400, { res: Response.json({ error: message }, { status: 400 }) });
}

/**
 * Makes `c.req.json()` reject with a 400 unless the body is a JSON object.
 * The body is only read when a handler asks for it, and a handler that
 * catches the rejection (an optional body) keeps its own fallback.
 */
export const jsonObjectBodies = createMiddleware(async (c, next) => {
  const read = c.req.json.bind(c.req);
  c.req.json = (async () => {
    let body: unknown;
    try {
      body = await read();
    } catch {
      throw invalidBody("Request body must be valid JSON");
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw invalidBody("Request body must be a JSON object");
    }
    return body;
  }) as typeof c.req.json;
  await next();
});
