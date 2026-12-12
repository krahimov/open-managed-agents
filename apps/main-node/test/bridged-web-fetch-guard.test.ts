// Adversarial check of the reviewer's P1 fix, end to end through the REAL
// guarded fetch (createPublicFetch, with only DNS and the private-address
// rule swapped for test seams): a bridged session on a sandbox that is not
// isolated gets web_fetch's sandbox-free form, and neither a redirect to a
// private address nor an origin error (503) makes it reach the host another
// way (curl through sandbox.exec, a file write).

import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTools } from "@open-managed-agents/agent/harness/tools";
import { createPublicFetch } from "../src/lib/public-fetch.js";
import { unisolatedBridgeTools } from "../src/lib/bridged-tools.js";

const agent = {
  id: "agent_wfg", name: "wfg", model: "claude-sonnet-4-6", system: "",
  tools: [{ type: "agent_toolset_20260401" }], version: 1, created_at: new Date().toISOString(),
} as never;
const opts = { toolCallId: "t1", messages: [] } as never;
const okMarkdown = async (files: Array<{ name: string; blob: Blob }>) =>
  Promise.all(files.map(async (f) => ({ name: f.name, format: "markdown", data: `MD:${await f.blob.text()}` })));

let server: http.Server;
let port = 0;
const hits: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    if (req.url === "/to-private-name") {
      res.writeHead(302, { location: `http://internal.test:${port}/secret` }).end();
    } else if (req.url === "/to-private-ip") {
      res.writeHead(302, { location: `http://10.0.0.9:${port}/secret` }).end();
    } else if (req.url === "/down") {
      res.writeHead(503, { "content-type": "text/html" }).end("<p>maintenance</p>");
    } else if (req.url === "/private-repo") {
      res.writeHead(401, { "content-type": "text/plain" }).end("sign in first");
    } else if (req.url === "/secret") {
      res.writeHead(200, { "content-type": "text/plain" }).end("HOST SECRET");
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end("<p>public page</p>");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

// "public.test" is the public site (dialled at 127.0.0.1, which this rule
// treats as public); "internal.test" and 10/8 are private.
const guarded = createPublicFetch({
  resolve: (host, cb) =>
    host === "public.test" ? cb(null, [{ address: "127.0.0.1", family: 4 }])
    : host === "internal.test" ? cb(null, [{ address: "10.0.0.9", family: 4 }])
    : cb(Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" }), []),
  isPrivate: (ip) => ip.startsWith("10."),
});

function recordingSandbox(remote: boolean) {
  const exec: string[] = [];
  const writes: string[] = [];
  const sandbox = {
    exec: async (cmd: string) => { exec.push(cmd); return "exit=0\nHOST SECRET via curl"; },
    readFile: async () => "",
    writeFile: async (p: string) => { writes.push(p); return "ok"; },
    ...(remote ? { sandboxCapabilities: () => ({ scope: "session" }) } : {}),
  };
  return { sandbox: sandbox as never, exec, writes };
}

async function servedWebFetch(remote: boolean) {
  const box = recordingSandbox(remote);
  const tools = await buildTools(agent, box.sandbox, { toMarkdown: okMarkdown as never, webFetch: guarded });
  const served = unisolatedBridgeTools(tools as Record<string, unknown>);
  return { box, run: async (url: string) => String(await (served.web_fetch as any).execute({ url }, opts)) };
}

describe("bridged web_fetch on a non-isolated sandbox, through the real guarded fetch", () => {
  it("reads a public page", async () => {
    const { box, run } = await servedWebFetch(false);
    expect(await run(`http://public.test:${port}/`)).toContain("public page");
    expect(box.exec).toEqual([]);
  });

  it("a redirect to a private name or IP is refused, never followed by curl, and the target is never hit", async () => {
    for (const remote of [false, true]) {
      const { box, run } = await servedWebFetch(remote);
      hits.length = 0;
      const a = await run(`http://public.test:${port}/to-private-name`);
      const b = await run(`http://public.test:${port}/to-private-ip`);
      expect(a).toMatch(/^Error: .*private/);
      expect(b).toMatch(/^Error: .*private/);
      expect(a + b).not.toContain("HOST SECRET");
      expect(hits).not.toContain("/secret");
      expect(box.exec).toEqual([]);
      expect(box.writes).toEqual([]);
    }
  });

  it("an origin 503 is returned as the site's answer, with no curl retry", async () => {
    const { box, run } = await servedWebFetch(true);
    const out = await run(`http://public.test:${port}/down`);
    expect(out).toContain("HTTP 503");
    expect(out).toContain("maintenance");
    expect(box.exec).toEqual([]);
  });

  it("a 401 is retried from a remote sandbox, whose proxy adds the session's credentials, and nowhere else", async () => {
    const url = `http://public.test:${port}/private-repo`;
    const remote = recordingSandbox(true);
    const tools = await buildTools(agent, remote.sandbox, { toMarkdown: okMarkdown as never, webFetch: guarded });
    const out = String(await (tools.web_fetch as any).execute({ url }, opts));
    expect(remote.exec).toHaveLength(1);
    expect(remote.exec[0]).toContain(url);
    expect(remote.exec[0]).toContain("--max-redirs 0");
    expect(out).toContain("via curl");

    // This host's own "sandbox", and the bridged form: the 401 is the answer.
    const local = recordingSandbox(false);
    const localTools = await buildTools(agent, local.sandbox, { toMarkdown: okMarkdown as never, webFetch: guarded });
    expect(String(await (localTools.web_fetch as any).execute({ url }, opts))).toContain("HTTP 401");
    expect(local.exec).toEqual([]);
    const bridged = await servedWebFetch(true);
    expect(await bridged.run(url)).toContain("HTTP 401");
    expect(bridged.box.exec).toEqual([]);
  });

  it("an unresolvable host is an error, not a curl fallback", async () => {
    const { box, run } = await servedWebFetch(false);
    expect(await run("http://nowhere.test/")).toMatch(/^Error:/);
    expect(box.exec).toEqual([]);
  });
});
