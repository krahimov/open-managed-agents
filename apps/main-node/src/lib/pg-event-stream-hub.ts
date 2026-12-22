// EventStreamHub backed by Postgres LISTEN/NOTIFY.
//
// Replaces InProcessEventStreamHub when DATABASE_URL is postgres://.
// Same publisher API; the difference is that broadcasts cross replicas
// via PG NOTIFY instead of being confined to one process's Map.
//
// Channel choice: one shared channel `oma_session_events` for all
// sessions. Per-session channels would mean LISTEN/UNLISTEN on every
// session create/destroy; one channel keeps the LISTEN connection
// stable. Each NOTIFY payload carries `{sid, seq}` so subscribers can
// filter cheaply (skip when there's no local writer for sid).
//
// Delivery: while a session has local writers, its stored events reach
// them once each, in seq order. Seqs have no gaps, so the only state needed
// is the last one delivered. The next seq goes straight out; anything
// further ahead (another replica wrote in between, or a NOTIFY was lost)
// first fetches what is missing, and later frames wait behind that fetch.
// The echo of an own NOTIFY, or an overlapping one, is at or below the last
// seq and is dropped. A session without writers has no state.
//
// Frames that are not stored (token chunks, pending-queue notices) have no
// place in that order. They are local only.

import type { SessionEvent } from "@open-managed-agents/shared";
import { getLogger } from "@open-managed-agents/observability";
import type { EventStreamHub, EventWriter } from "./event-stream-hub";

const log = getLogger("pg-hub");

type PgRow = Record<string, unknown>;
interface PgQueryResult extends Array<PgRow> {
  count?: number;
}
interface PgListenHandle {
  unlisten: () => Promise<void>;
}
interface PgSql {
  unsafe(text: string, params?: unknown[]): Promise<PgQueryResult>;
  notify(channel: string, payload: string): Promise<unknown>;
  listen(
    channel: string,
    onPayload: (payload: string) => void,
    onListen?: () => void,
  ): Promise<PgListenHandle>;
  end?(opts?: { timeout?: number }): Promise<void>;
}

const CHANNEL = "oma_session_events";

/** Caller-supplied event fetcher. Mirrors SqlEventLog.getEventsAsync(sid,
 *  afterSeq); kept as a callback so the hub doesn't import event-log
 *  directly and the tests can inject a fake. */
export type FetchEventsAfter = (
  sessionId: string,
  afterSeq: number,
) => Promise<Array<SessionEvent & { seq?: number }>>;

export interface PgEventStreamHubOptions {
  dsn: string;
  fetchEventsAfter: FetchEventsAfter;
  /** Highest stored seq of a session, 0 when it has no events. */
  fetchLastSeq?: (sessionId: string) => Promise<number>;
}

type StreamEvent = SessionEvent & { seq?: number };

/** One thing to deliver: a frame, or word that `seq` was stored elsewhere. */
type Item = { seq?: number; event?: StreamEvent };

interface LiveSession {
  writers: Set<EventWriter>;
  /** Last stored seq the writers were given (or had before they joined). */
  last: number | undefined;
  /** Non-null while a fetch runs; whatever comes in meanwhile waits here. */
  waiting: Item[] | null;
  retry: ReturnType<typeof setTimeout> | null;
}

const RETRY_MS = 1_000;

/** The promotion notice repeats the seq of the message it is about. */
function storedSeq(event: StreamEvent): number | undefined {
  return (event.type as string) === "system.user_message_promoted" ? undefined : event.seq;
}

export class PgEventStreamHub implements EventStreamHub {
  private subs = new Map<string, LiveSession>();
  private listenHandle: PgListenHandle | null = null;
  private listenSql: PgSql | null = null;
  private notifySql: PgSql | null = null;

  private constructor(private opts: PgEventStreamHubOptions) {}

  static async create(opts: PgEventStreamHubOptions): Promise<PgEventStreamHub> {
    type PgFactory = (dsn: string, opts?: unknown) => PgSql;
    type PgModule = { default: PgFactory };
    const mod = (await import(/* @vite-ignore */ "postgres" as string)) as PgModule;
    const hub = new PgEventStreamHub(opts);
    // Two short-lived clients: postgres.js pins LISTEN to a single backend
    // connection (max:1), and we keep notify on its own small pool so
    // bursts of NOTIFYs don't starve the LISTEN reconnect path.
    hub.listenSql = mod.default(opts.dsn, { max: 1 });
    hub.notifySql = mod.default(opts.dsn, { max: 2 });
    hub.listenHandle = await hub.listenSql.listen(
      CHANNEL,
      (payload) => hub.onNotify(payload),
      // Also runs after a reconnect: NOTIFYs sent meanwhile are lost.
      () => {
        for (const sid of hub.subs.keys()) hub.deliver(sid, { seq: Number.POSITIVE_INFINITY });
      },
    );
    return hub;
  }

  /** Where a stream that is about to attach starts: pass it to attach().
   *  Undefined when unknown; the first event then sets the start. */
  async lastSeq(sessionId: string): Promise<number | undefined> {
    try {
      return await this.opts.fetchLastSeq?.(sessionId);
    } catch (err) {
      log.warn({ err, op: "pg_hub.fetch_last_seq_failed", session_id: sessionId }, "fetchLastSeq failed");
      return undefined;
    }
  }

  attach(sessionId: string, writer: EventWriter, sinceSeq?: number): () => void {
    let live = this.subs.get(sessionId);
    if (!live) {
      live = { writers: new Set(), last: undefined, waiting: null, retry: null };
      this.subs.set(sessionId, live);
    }
    live.last ??= sinceSeq;
    live.writers.add(writer);
    const joined = live;
    return () => {
      joined.writers.delete(writer);
      this.dropIfUnused(sessionId, joined);
    };
  }

  publish(sessionId: string, event: StreamEvent): void {
    // Local delivery first so the originating replica's clients see the
    // event even if NOTIFY round-trips slowly.
    const seq = storedSeq(event);
    this.deliver(sessionId, { event, seq });
    // Other replicas read the event from the log; without a seq there is
    // nothing there to read.
    if (seq === undefined || !this.notifySql) return;
    void this.notifySql.notify(CHANNEL, JSON.stringify({ sid: sessionId, seq })).catch((err) => {
      log.warn({ err, op: "pg_hub.notify_failed" }, "NOTIFY failed");
    });
  }

  closeSession(sessionId: string): void {
    const live = this.subs.get(sessionId);
    if (!live) return;
    for (const w of live.writers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    live.writers.clear();
    this.dropIfUnused(sessionId, live);
  }

  async stop(): Promise<void> {
    try {
      await this.listenHandle?.unlisten();
    } catch {
      /* best-effort */
    }
    try {
      await this.listenSql?.end?.({ timeout: 1 });
    } catch {
      /* best-effort */
    }
    try {
      await this.notifySql?.end?.({ timeout: 1 });
    } catch {
      /* best-effort */
    }
  }

  // ── internals ──────────────────────────────────────────────────────

  private onNotify(payload: string): void {
    try {
      const { sid, seq } = JSON.parse(payload) as { sid?: string; seq?: number | null };
      // No seq: a process from before this version announcing a frame it
      // did not store.
      if (typeof sid === "string" && typeof seq === "number") this.deliver(sid, { seq });
    } catch {
      // not ours
    }
  }

  private deliver(sessionId: string, item: Item): void {
    const live = this.subs.get(sessionId);
    if (!live) return;
    if (live.waiting) live.waiting.push(item);
    else if (!this.deliverNow(sessionId, live, item)) void this.catchUp(sessionId, live, item);
  }

  /** False when `item` is ahead of what the writers have. */
  private deliverNow(sessionId: string, live: LiveSession, { seq, event }: Item): boolean {
    if (seq === undefined) {
      if (event) this.localFanout(sessionId, live, event);
      return true;
    }
    if (live.last === undefined) {
      if (!Number.isFinite(seq)) return true;
      live.last = seq - 1;
    }
    if (seq <= live.last) return true;
    if (!event || seq > live.last + 1) return false;
    live.last = seq;
    this.localFanout(sessionId, live, event);
    return true;
  }

  private async catchUp(sessionId: string, live: LiveSession, first: Item): Promise<void> {
    const waiting = (live.waiting = [first]);
    try {
      for (let item = waiting.shift(); item; item = waiting.shift()) {
        if (this.deliverNow(sessionId, live, item)) continue;
        const events = await this.opts.fetchEventsAfter(sessionId, live.last!);
        if (this.subs.get(sessionId) !== live) return; // everyone left meanwhile
        for (const event of events) this.deliverNow(sessionId, live, { event, seq: event.seq });
        // Announced but not in the log: the session was deleted. Pass it on
        // rather than ask again forever.
        if (item.event && item.seq! > live.last!) {
          live.last = item.seq;
          this.localFanout(sessionId, live, item.event);
        }
      }
    } catch (err) {
      log.warn({ err, op: "pg_hub.fetch_events_failed", session_id: sessionId }, "fetchEventsAfter failed");
      // The log still has everything stored, so only other frames are lost.
      // Nothing else may ever be published for this session: ask again.
      live.retry ??= setTimeout(() => {
        live.retry = null;
        this.deliver(sessionId, { seq: Number.POSITIVE_INFINITY });
      }, RETRY_MS);
      live.retry.unref?.();
    } finally {
      live.waiting = null;
    }
  }

  private localFanout(sessionId: string, live: LiveSession, event: StreamEvent): void {
    for (const w of live.writers) {
      if (w.closed) {
        live.writers.delete(w);
        continue;
      }
      try {
        w.write(event);
      } catch {
        // half-closed; sweep next time
      }
    }
    this.dropIfUnused(sessionId, live);
  }

  private dropIfUnused(sessionId: string, live: LiveSession): void {
    if (live.writers.size > 0 || this.subs.get(sessionId) !== live) return;
    this.subs.delete(sessionId);
    if (live.retry) clearTimeout(live.retry);
  }
}
