/**
 * Owns bounded, expiring native history continuations and their iterators.
 */
import { setTimeout as delay } from "node:timers/promises";
import { createLogger } from "@pablozaiden/webapp/server";
import type { HarnessHistoryEvent, HarnessSessionHistory } from "@/shared/harness-history";
import type { HarnessAdapter, HarnessEvent } from "@/shared/harness-events";
import { logHarnessFailure } from "./harness-diagnostics";
import { HarnessError } from "./harness-errors";
import { recoverNativeSessionHistory } from "./native-session-history";
import { raceWithAbort } from "../core/chat-startup-abort";

const log = createLogger("native-history-reader");
const MAX_READERS = 8;
const PAGE_EVENTS = 512;
const PAGE_BYTES = 1024 * 1024;
const CURSOR_TTL_MS = 60_000;
const HISTORY_RETRY_DELAYS_MS = [100, 200, 400, 800, 1600, 3200];

type HistoryPage<TEvent extends HarnessEvent> = HarnessSessionHistory<TEvent> & { checkpoint?: string };

// Copilot and Claude SDK reads cannot be interrupted once issued. Stop waiting
// for them here, inside the generator, so its return() can still finish promptly.
export function readHistoryRequest<T>(signal: AbortSignal | undefined, request: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  return raceWithAbort(request(), signal);
}

export interface HistoryRead {
  signal: AbortSignal;
  request<T>(read: () => Promise<T>): Promise<T>;
}

interface HistoryReader<TEvent extends HarnessEvent> {
  sessionId: string;
  source: AsyncGenerator<TEvent[], string | void>;
  processing: () => Promise<boolean>;
  pending?: TEvent[];
  cursor?: string;
  clearExpiry?: () => void;
}

export class NativeHistoryReader<TEvent extends HarnessEvent = HarnessHistoryEvent> {
  private readonly cursors = new Map<string, HistoryReader<TEvent>>();
  private readonly sessions = new Map<string, HistoryReader<TEvent>>();
  private readonly operations = new Set<Promise<HarnessSessionHistory<TEvent>>>();
  private lifetime = new AbortController();

  constructor(
    private readonly adapter: HarnessAdapter,
    private readonly retryable: (error: unknown) => boolean,
  ) {}

  open(): void { this.lifetime = new AbortController(); }

  // Retry only a provider read before its result is applied. Neither the generator
  // nor a single-use Mesh continuation can be replayed after partial progress.
  private historyRead(sessionId: string, activityId?: string, cancellation?: AbortSignal): HistoryRead {
    const signal = cancellation ? AbortSignal.any([cancellation, this.lifetime.signal]) : this.lifetime.signal;
    return {
      signal,
      request: async <T>(read: () => Promise<T>) => {
        for (const wait of HISTORY_RETRY_DELAYS_MS) {
          try {
            return await readHistoryRequest(signal, read);
          } catch (error) {
            signal.throwIfAborted();
            if (!this.retryable(error)) throw error;
            logHarnessFailure(error, {
              adapter: this.adapter, operation: activityId ? "subagent-history" : "history", conversationId: sessionId,
            }, "warn");
            await delay(wait, undefined, { signal }).catch((failure: unknown) => {
              signal.throwIfAborted();
              throw failure;
            });
          }
        }
        return readHistoryRequest(signal, read);
      },
    };
  }

  private get closing(): boolean { return this.lifetime.signal.aborted; }

  async read(options: {
    sessionId: string;
    activityId?: string;
    cursor?: string;
    signal?: AbortSignal;
    source: (read: HistoryRead) => AsyncGenerator<TEvent[], string | void>;
    processing: (signal: AbortSignal) => Promise<boolean>;
  }): Promise<HistoryPage<TEvent>> {
    options.signal?.throwIfAborted();
    const sessionId = options.activityId === undefined ? options.sessionId : JSON.stringify([options.sessionId, options.activityId]);
    // A fresh scan replaces a paused cursor, never an in-flight page.
    if (!options.cursor && !this.closing) {
      const previous = this.sessions.get(sessionId);
      if (previous?.cursor) await this.retire(previous);
    }
    if (this.closing) throw new HarnessError("harness_transport_closed", "Native history recovery is closing.");
    let reader: HistoryReader<TEvent>;
    if (options.cursor) {
      const previous = this.cursors.get(options.cursor);
      if (!previous || previous.sessionId !== sessionId) throw new HarnessError("harness_event_gap", "The native history cursor expired or belongs to a different conversation.");
      reader = previous;
      this.cursors.delete(options.cursor);
      reader.clearExpiry?.();
      reader.clearExpiry = undefined;
      reader.cursor = undefined;
    } else {
      if (this.sessions.has(sessionId)) throw new HarnessError("harness_event_gap", "Native history recovery is already in progress.");
      if (this.sessions.size >= MAX_READERS) throw new HarnessError("harness_input_capacity", "Native history recovery capacity was reached.");
      const read = this.historyRead(options.sessionId, options.activityId, options.signal);
      reader = { sessionId, source: options.source(read), processing: () => read.request(() => options.processing(read.signal)) };
      this.sessions.set(sessionId, reader);
    }
    const operation = recoverNativeSessionHistory(() => this.page(reader, options.signal))
      .finally(() => { this.operations.delete(operation); });
    this.operations.add(operation);
    return operation;
  }

  private async page(reader: HistoryReader<TEvent>, signal?: AbortSignal): Promise<HistoryPage<TEvent>> {
    const events: TEvent[] = [];
    let bytes = 0;
    let done = false;
    let checkpoint: string | undefined;
    try {
      while (!this.closing) {
        signal?.throwIfAborted();
        const next = reader.pending ? { done: false as const, value: reader.pending } : await reader.source.next();
        reader.pending = undefined;
        if (next.done) {
          done = true;
          if (next.value && next.value.length <= 500) checkpoint = next.value;
          break;
        }
        const size = Buffer.byteLength(JSON.stringify(next.value));
        if (events.length && (events.length + next.value.length > PAGE_EVENTS || bytes + size > PAGE_BYTES)) {
          reader.pending = next.value;
          break;
        }
        events.push(...next.value);
        bytes += size;
        if (events.length >= PAGE_EVENTS || bytes >= PAGE_BYTES) break;
      }
      if (this.closing) throw new HarnessError("harness_transport_closed", "Native history recovery closed.");
      signal?.throwIfAborted();
      const principalProcessing = await reader.processing();
      signal?.throwIfAborted();
      if (done) {
        await this.retire(reader);
        return { events, principalProcessing, ...(checkpoint ? { checkpoint } : {}) };
      }
      const nextCursor = crypto.randomUUID();
      reader.cursor = nextCursor;
      this.cursors.set(nextCursor, reader);
      const expire = () => {
        void this.retire(reader).catch((error: unknown) => {
          log.warn("Native history cursor cleanup failed", { errorType: error instanceof Error ? error.name : typeof error });
        });
      };
      const timer = setTimeout(expire, CURSOR_TTL_MS);
      signal?.addEventListener("abort", expire, { once: true });
      reader.clearExpiry = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", expire);
      };
      return { events, principalProcessing, nextCursor };
    } catch (error) {
      await this.retire(reader);
      throw error;
    }
  }

  async forget(sessionId: string): Promise<void> {
    await Promise.allSettled(this.operations);
    const reader = this.sessions.get(sessionId);
    if (reader) await this.retire(reader);
  }

  async close(): Promise<void> {
    this.lifetime.abort(new HarnessError("harness_transport_closed", "Native history recovery is closing."));
    await Promise.allSettled(this.operations);
    await Promise.all([...this.sessions.values()].map((reader) => this.retire(reader)));
  }

  private async retire(reader: HistoryReader<TEvent>): Promise<void> {
    reader.clearExpiry?.();
    if (reader.cursor) this.cursors.delete(reader.cursor);
    if (this.sessions.get(reader.sessionId) === reader) this.sessions.delete(reader.sessionId);
    await reader.source.return(undefined);
  }
}
