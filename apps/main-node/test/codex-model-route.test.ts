import { it, expect } from "vitest";
import { Hono } from "hono";
import { buildAgentRoutes } from "@open-managed-agents/http-routes";
import { createInMemoryAgentService } from "@open-managed-agents/agents-store/test-fakes";

it("passes subscription context only for the primary model, including on partial updates", async () => {
  const { service: agents } = createInMemoryAgentService();
  const app = new Hono<{ Variables: { tenant_id: string } }>();
  app.use("*", async (c, next) => {
    c.set("tenant_id", "workspace");
    await next();
  });
  app.route("/agents", buildAgentRoutes({
    services: { agents } as never,
    validateModel: async (_tenant, _model, primary) => ({
      valid: primary?.harness === "codex-sdk", error: "missing card",
    }),
  }));
  const post = (path: string, body: object) => app.request(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const config = { name: "test", model: "gpt-6.3-astra" };
  expect((await post("/agents", config)).status).toBe(400);
  const created = await post("/agents", { ...config, _oma: { harness: "codex-sdk" } });
  expect(created.status).toBe(201);
  const path = "/agents/" + ((await created.json()) as { id: string }).id;
  expect((await post(path, { model: "gpt-6-astra" })).status).toBe(200);
  expect((await post(path, { _oma: { aux_model: "gpt-6-astra" } })).status).toBe(400);
  expect((await post(path, { _oma: { harness: "default" } })).status).toBe(400);
});
