// P1: a bridged session on a sandbox that is not isolated (a local
// subprocess "sandbox", or none) must not reach this host through any tool
// it is still served. The six shell/file tools are left out; web_fetch is
// served only in a form that never shells out or writes to the sandbox; a
// browser screenshot cannot be saved to a file. One helper decides this for
// all three SDK harnesses (claude-agent-sdk, codex-sdk, acp).
//
// And everywhere: web_fetch's curl fallback no longer runs on a sandbox that
// shares this host's network when the guarded fetch is configured, and where
// it still runs it follows no redirects (the guarded fetch re-checks every
// hop; curl -L did not).

import { describe, expect, it, vi } from "vitest";
import { tool } from "ai";
import { z } from "zod";
import { buildTools, SANDBOX_FREE_VARIANT } from "@open-managed-agents/agent/harness/tools";
import { HOST_REACHING_TOOLS, unisolatedBridgeTools } from "../src/lib/bridged-tools.js";

const agent = {
  id: "agent_wf", name: "wf", model: "claude-sonnet-4-6", system: "",
  tools: [{ type: "agent_toolset_20260401" }], version: 1, created_at: new Date().toISOString(),
} as never;
const opts = { toolCallId: "t1", messages: [] } as never;
const okMarkdown = async (files: Array<{ name: string; blob: Blob }>) =>
  Promise.all(files.map(async (f) => ({ name: f.name, format: "markdown", data: `MD:${await f.blob.text()}` })));
const failingMarkdown = async (files: Array<{ name: string }>) =>
  files.map((f) => ({ name: f.name, format: "error", error: "converter down" }));

function recordingSandbox(opts2: { remote?: boolean } = {}) {
  const exec: string[] = [];
  const writes: string[] = [];
  const sandbox = {
    exec: async (cmd: string) => { exec.push(cmd); return "exit=0\nfrom the sandbox"; },
    readFile: async () => "",
    writeFile: async (p: string) => { writes.push(p); return "ok"; },
    writeFileBytes: async (p: string) => { writes.push(p); return "ok"; },
    ...(opts2.remote ? { sandboxCapabilities: () => ({ scope: "session" }) } : {}),
  };
  return { sandbox: sandbox as never, exec, writes };
}

const page = (body: string, status = 200) =>
  vi.fn(async () => new Response(body, { status, headers: { "content-type": "text/html" } }));

describe("web_fetch's curl fallback", () => {
  it("is never used on a sandbox without its own network when the guarded fetch is there: an extraction failure returns the guarded body", async () => {
    const box = recordingSandbox();
    const tools = await buildTools(agent, box.sandbox, { toMarkdown: failingMarkdown as never, webFetch: page("<p>raw page</p>") });
    const out = String(await (tools.web_fetch as any).execute({ url: "https://example.com/a" }, opts));
    expect(out).toContain("<p>raw page</p>");
    expect(box.exec).toEqual([]);
  });

  it("…nor for an error status from the origin (the guarded response is the answer)", async () => {
    const box = recordingSandbox();
    const tools = await buildTools(agent, box.sandbox, { toMarkdown: okMarkdown as never, webFetch: page("gone", 503) });
    const out = String(await (tools.web_fetch as any).execute({ url: "https://example.com/a" }, opts));
    expect(out).toContain("503");
    expect(box.exec).toEqual([]);
  });

  it("…nor when the guarded fetch fails for another reason", async () => {
    const box = recordingSandbox();
    const webFetch = vi.fn(async () => { throw Object.assign(new Error("response too large"), { code: "too_large" }); });
    const tools = await buildTools(agent, box.sandbox, { toMarkdown: okMarkdown as never, webFetch });
    const out = String(await (tools.web_fetch as any).execute({ url: "https://example.com/a" }, opts));
    expect(out).toMatch(/^Error: .*response too large/);
    expect(box.exec).toEqual([]);
  });

  it("an isolated sandbox still extracts from the guarded body first, and its curl follows no redirect", async () => {
    const box = recordingSandbox({ remote: true });
    const tools = await buildTools(agent, box.sandbox, { toMarkdown: failingMarkdown as never, webFetch: page("<p>raw</p>") });
    expect(String(await (tools.web_fetch as any).execute({ url: "https://example.com/a" }, opts))).toContain("<p>raw</p>");
    expect(box.exec).toEqual([]);

    const failing = vi.fn(async () => { throw Object.assign(new Error("refused: private address"), { code: "private_address" }); });
    const remote = await buildTools(agent, box.sandbox, { toMarkdown: okMarkdown as never, webFetch: failing });
    await (remote.web_fetch as any).execute({ url: "http://10.0.0.5:3000/" }, opts);
    expect(box.exec).toHaveLength(1);
    expect(box.exec[0]).toContain("curl");
    expect(box.exec[0]).not.toMatch(/\s-[a-zA-Z]*L/);
    expect(box.exec[0]).toContain("--max-redirs 0");
  });

  it("without a guarded fetch or converter (Workers), curl follows no redirect either", async () => {
    const box = recordingSandbox();
    const tools = await buildTools(agent, box.sandbox, {});
    await (tools.web_fetch as any).execute({ url: "https://example.com/a" }, opts);
    expect(box.exec).toHaveLength(1);
    expect(box.exec[0]).not.toMatch(/\s-[a-zA-Z]*L/);
    expect(box.exec[0]).toContain("--max-redirs 0");
  });
});

describe("web_fetch's sandbox-free form", () => {
  it("is attached to the tool and never shells out or writes the sandbox, even with an aux model and a big page", async () => {
    const box = recordingSandbox();
    const big = `<p>${"x".repeat(9000)}</p>`;
    const auxModel = { specificationVersion: "v2", provider: "x", modelId: "y", doGenerate: async () => { throw new Error("aux down"); } };
    const tools = await buildTools(agent, box.sandbox, {
      toMarkdown: okMarkdown as never,
      webFetch: page(big),
      auxModel: auxModel as never,
      auxModelInfo: { model_id: "y" },
    });
    const free = (tools.web_fetch as any)[SANDBOX_FREE_VARIANT];
    expect(free).toBeTruthy();
    expect(typeof free.execute).toBe("function");
    expect(free.description).not.toContain("/workspace/.web");
    const out = String(await free.execute({ url: "https://example.com/a" }, opts));
    expect(out).toContain("xxxx");
    expect(box.exec).toEqual([]);
    expect(box.writes).toEqual([]);
    // The ordinary tool still offloads there (unchanged).
    await (tools.web_fetch as any).execute({ url: "https://example.com/a" }, opts);
    expect(box.writes.some((p) => p.startsWith("/workspace/.web/"))).toBe(true);
  });

  it("with no guarded fetch, the sandbox-free form refuses instead of using curl", async () => {
    const box = recordingSandbox();
    const tools = await buildTools(agent, box.sandbox, {});
    const free = (tools.web_fetch as any)[SANDBOX_FREE_VARIANT];
    const out = String(await free.execute({ url: "https://example.com/a" }, opts));
    expect(out).toMatch(/^Error:/);
    expect(box.exec).toEqual([]);
  });
});

describe("unisolatedBridgeTools (the one list, for every SDK harness)", () => {
  const plain = (name: string, ran: string[]) =>
    tool({ description: name, inputSchema: z.object({}).passthrough(), execute: async (input: unknown) => (ran.push(`${name} ${JSON.stringify(input)}`), `${name} ran`) });

  it("drops the shell and file tools, serves web_fetch only in its sandbox-free form, keeps the rest", async () => {
    const ran: string[] = [];
    const webFetch = plain("web_fetch", ran) as any;
    const free = plain("web_fetch(sandbox-free)", ran);
    Object.defineProperty(webFetch, SANDBOX_FREE_VARIANT, { value: free, enumerable: false });
    const all: Record<string, any> = Object.fromEntries([...HOST_REACHING_TOOLS].map((n) => [n, plain(n, ran)]));
    all.web_fetch = webFetch;
    all.mcp__linear__list_issues = plain("mcp__linear__list_issues", ran);
    const served = unisolatedBridgeTools(all);
    expect(Object.keys(served).sort()).toEqual(["mcp__linear__list_issues", "web_fetch"]);
    expect(served.web_fetch).toBe(free);
    expect([...HOST_REACHING_TOOLS].sort()).toEqual(["bash", "edit", "glob", "grep", "read", "write"]);
  });

  it("a web_fetch without a sandbox-free form (or one ask-gated, rebuilt without it) is left out", () => {
    const ran: string[] = [];
    expect(unisolatedBridgeTools({ web_fetch: plain("web_fetch", ran) })).toEqual({});
    expect(unisolatedBridgeTools({ web_fetch: tool({ description: "w", inputSchema: z.object({}) }) })).toEqual({});
  });

  it("a browser screenshot is never saved to a file", async () => {
    const ran: string[] = [];
    const served = unisolatedBridgeTools({ browser_screenshot: plain("browser_screenshot", ran) });
    const shot = served.browser_screenshot as any;
    expect(String(await shot.execute({ save_path: "/tmp/x.png" }, opts))).toMatch(/save_path is not available/);
    expect(ran).toEqual([]);
    expect(await shot.execute({ full_page: true }, opts)).toBe("browser_screenshot ran");
    expect(ran).toEqual(['browser_screenshot {"full_page":true}']);
    // An ask-gated screenshot (no execute) would be run later, unwrapped: left out.
    expect(unisolatedBridgeTools({ browser_screenshot: tool({ description: "s", inputSchema: z.object({}) }) })).toEqual({});
  });

  it("the real web_fetch from buildTools keeps its sandbox-free form through the helper", async () => {
    const box = recordingSandbox();
    const tools = await buildTools(agent, box.sandbox, { toMarkdown: failingMarkdown as never, webFetch: page("<p>hi</p>") });
    const served = unisolatedBridgeTools(tools);
    expect(Object.keys(served)).toContain("web_fetch");
    for (const name of HOST_REACHING_TOOLS) expect(served).not.toHaveProperty(name);
    expect(String(await (served.web_fetch as any).execute({ url: "https://example.com/a" }, opts))).toContain("<p>hi</p>");
    expect(box.exec).toEqual([]);
  });
});
