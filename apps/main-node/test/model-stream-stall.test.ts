import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { DefaultHarness } from '../../agent/src/harness/default-loop';
import { ModelStreamIdleError, withIdleTimeout } from '../../agent/src/harness/model-stream';
import { resolveModel } from '../../agent/src/harness/provider';
import type { HarnessContext } from '../../agent/src/harness/interface';

// Production 2026-12-21: OpenAI response streams died after the headers had
// arrived. The turn never ended and ignored Stop. These run the real provider
// and harness against a server that breaks its connections.

type Reply = 'tool' | 'answer' | 'drop' | 'drop-after-text' | 'silent';
const servers: http.Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });

async function start(replies: Reply[], signal = new AbortController().signal) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const n = ++requests;
      const reply = replies[n - 1] ?? 'silent';
      const send = (o: { type: string; [k: string]: unknown }) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
      const meta = { id: `resp_${n}`, created_at: 1, model: 'gpt-6.3-astra' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      send({ type: 'response.created', response: meta });
      const complete = (item: unknown) => {
        send({ type: 'response.output_item.done', output_index: 0, item });
        send({ type: 'response.completed', response: { ...meta, output: [item], usage: { input_tokens: 1, output_tokens: 1 } } });
        res.end();
      };
      if (reply === 'tool') {
        const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'bash', arguments: '{}', status: 'completed' };
        send({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } });
        complete(item);
      } else if (reply === 'answer' || reply === 'drop-after-text') {
        const item = { type: 'message', id: 'm1', role: 'assistant', content: [] };
        send({ type: 'response.output_item.added', output_index: 0, item });
        send({ type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'All good' });
        if (reply === 'answer') complete(item);
      }
      if (reply.startsWith('drop')) setTimeout(() => res.destroy(), 30);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const execute = vi.fn(async () => 'real tool result');
  const events: Array<Record<string, any>> = [];
  const ctx = {
    agent: { id: 'agent-test', model: 'gpt-6.3-astra', tools: [] },
    model: resolveModel('gpt-6.3-astra', 'test', `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, 'oai'),
    systemPrompt: 'Test', env: {},
    tools: { bash: tool({ inputSchema: z.object({}), execute }) },
    runtime: {
      abortSignal: signal,
      history: { getEvents: () => [{ type: 'user.message', content: [{ type: 'text', text: 'Check' }] }] },
      broadcast: (e: Record<string, any>) => { events.push(e); },
      broadcastStreamStart: vi.fn(), broadcastStreamEnd: vi.fn(), broadcastChunk: vi.fn(),
      broadcastThinkingStart: vi.fn(), broadcastThinkingChunk: vi.fn(), broadcastThinkingEnd: vi.fn(),
      broadcastToolInputStart: vi.fn(), broadcastToolInputChunk: vi.fn(), broadcastToolInputEnd: vi.fn(),
    },
  } as unknown as HarnessContext;
  return { run: new DefaultHarness().run(ctx), execute, events, requests: () => requests };
}
const spanEnds = (events: Array<Record<string, any>>) => events.filter((e) => e.type === 'span.model_request_end');

describe('model stream that dies after its headers', () => {
  it('fails the turn with the cause when output had already been shown', async () => {
    const t = await start(['tool', 'drop-after-text']);
    await expect(t.run).rejects.toThrow(/model_stream_error: terminated: .+/);
    expect(t.requests()).toBe(2);
    expect(t.execute).toHaveBeenCalledOnce();
    expect(spanEnds(t.events).at(-1)).toMatchObject({ is_error: true, finish_reason: 'error', error_message: expect.stringContaining('terminated') });
  }, 10_000);

  it('retries once, without re-running tools, when nothing had been produced', async () => {
    const t = await start(['tool', 'drop', 'answer']);
    await expect(t.run).resolves.toBeUndefined();
    expect(t.requests()).toBe(3);
    expect(t.execute).toHaveBeenCalledOnce();
    expect(t.events).toContainEqual(expect.objectContaining({ type: 'session.warning', source: 'model_stream' }));
    expect(t.events.filter((e) => e.type === 'agent.message')).toEqual([expect.objectContaining({ content: [{ type: 'text', text: 'All good' }] })]);
  }, 10_000);

  it('gives up after the retry fails too', async () => {
    const t = await start(['tool', 'drop', 'drop']);
    await expect(t.run).rejects.toThrow('model_stream_error');
    expect(t.requests()).toBe(3);
  }, 10_000);

  it.each(['user_interrupt', 'closed'])('stops a silent stream on abort (%s) without retrying', async (kind) => {
    const stop = new AbortController();
    const t = await start(['tool', 'silent'], stop.signal);
    const settled = t.run.then(() => 'resolved', () => 'rejected');
    await vi.waitFor(() => expect(t.requests()).toBe(2));
    stop.abort({ kind });
    await expect(settled).resolves.toBe('rejected');
    expect(t.requests()).toBe(2);
    expect(spanEnds(t.events).at(-1)).toMatchObject({ is_error: false, finish_reason: 'aborted' });
  }, 10_000);
});

describe('withIdleTimeout', () => {
  const sse = (body: ReadableStream<Uint8Array>) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const bytes = new TextEncoder().encode('x');

  it('errors and releases the connection when the provider goes silent', async () => {
    const cancel = vi.fn();
    const res = withIdleTimeout(sse(new ReadableStream({ start: (c) => c.enqueue(bytes), cancel })), 50);
    await expect(res.text()).rejects.toBeInstanceOf(ModelStreamIdleError);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('allows a slow but steady stream to outlast the limit', async () => {
    let n = 0;
    const res = withIdleTimeout(sse(new ReadableStream({ async pull(c) { await wait(40); if (++n > 6) c.close(); else c.enqueue(bytes); } })), 200);
    await expect(res.text()).resolves.toBe('xxxxxx');
  });
  it('does not count time the consumer spends paused', async () => {
    const reader = withIdleTimeout(sse(new ReadableStream({ start(c) { c.enqueue(bytes); c.enqueue(bytes); c.close(); } })), 50).body!.getReader();
    await reader.read();
    await wait(150);
    await expect(reader.read()).resolves.toMatchObject({ done: false });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
  });
  it('leaves non-streaming responses alone', () => {
    const res = Response.json({ ok: true });
    expect(withIdleTimeout(res, 50)).toBe(res);
  });
});
