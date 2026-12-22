import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { jsonObjectBodies } from "@open-managed-agents/http-routes";

const app = new Hono();
app.use("*", jsonObjectBodies);
const sub = new Hono();
sub.post("/needs", async (c) => c.json({ name: (await c.req.json<{ name: string }>()).name ?? null }));
sub.post("/optional", async (c) => c.json(await c.req.json().catch(() => ({ fallback: true }))));
sub.post("/raw", async (c) => c.text(await c.req.text()));
app.route("/v1", sub);
const post = (path: string, body: string) => app.request(`/v1/${path}`, { method: "POST", body });

describe("jsonObjectBodies", () => {
  it("answers 400 for a body that is not a JSON object", async () => {
    for (const body of ["", "{", "null", "[]", '"x"', "3"]) {
      const res = await post("needs", body);
      expect(res.status, body).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/^Request body must be/);
    }
  });

  it("passes objects through, leaves optional bodies optional and raw bodies alone", async () => {
    expect(await (await post("needs", '{"name":"a"}')).json()).toEqual({ name: "a" });
    expect(await (await post("optional", "")).json()).toEqual({ fallback: true });
    expect(await (await post("raw", "[1]")).text()).toBe("[1]");
  });
});
