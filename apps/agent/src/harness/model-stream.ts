// Guards for provider response streams that die after the headers arrive.
//
// Such a stream has no HTTP error to report: the connection goes quiet or
// drops mid-body. These helpers bound the silence and retry the call when
// nothing of the response has been used yet.

import type { LanguageModelMiddleware } from "ai";

export class ModelStreamIdleError extends Error {
  constructor(idleMs: number) {
    super(`the model stopped responding: no data for ${Math.round(idleMs / 1000)}s`);
    this.name = "ModelStreamIdleError";
  }
}

/**
 * Fail an SSE response body when the provider sends no bytes for `idleMs`.
 * Only time spent waiting on the provider counts: the timer runs while a read
 * is pending, so a consumer that pauses (a long tool call holding the stream
 * back) never trips it. Other responses pass through untouched.
 */
export function withIdleTimeout(res: Response, idleMs: number): Response {
  if (!res.body || !res.headers.get("content-type")?.includes("text/event-stream")) return res;
  const reader = res.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const { done, value } = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new ModelStreamIdleError(idleMs)), idleMs);
            }),
          ]);
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (err) {
          void reader.cancel(err).catch(() => {});
          throw err;
        } finally {
          clearTimeout(timer);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/**
 * Call the model again when its stream breaks before producing any content.
 * Once a content part has been passed on it may already be on the user's
 * screen, or a tool may be running, so later failures are never retried here.
 */
export function retryEmptyStream(opts: {
  maxRetries?: number;
  onRetry?: (error: unknown) => void;
} = {}): LanguageModelMiddleware {
  const maxRetries = opts.maxRetries ?? 1;
  return {
    specificationVersion: "v3",
    wrapStream: async ({ doStream, params }) => {
      const first = await doStream();
      type Part = typeof first.stream extends ReadableStream<infer P> ? P : never;
      let reader = first.stream.getReader();
      // Preamble parts carry no content; held so a retry doesn't repeat them.
      let held: Part[] = [];
      let committed = false;
      let retries = 0;
      const stream = new ReadableStream<Part>(
        {
          async pull(controller) {
            const commit = () => {
              committed = true;
              for (const part of held) controller.enqueue(part);
              held = [];
            };
            for (;;) {
              try {
                const { done, value } = await reader.read();
                if (done) {
                  commit();
                  controller.close();
                  return;
                }
                if (!committed && (value.type === "stream-start" || value.type === "response-metadata")) {
                  held.push(value);
                  continue;
                }
                if (!committed) commit();
                controller.enqueue(value);
                return;
              } catch (err) {
                if (committed || retries >= maxRetries || params.abortSignal?.aborted) throw err;
                retries++;
                held = [];
                opts.onRetry?.(err);
                reader = (await doStream()).stream.getReader();
              }
            }
          },
          cancel: (reason) => reader.cancel(reason),
        },
        { highWaterMark: 0 },
      );
      return { ...first, stream };
    },
  };
}
