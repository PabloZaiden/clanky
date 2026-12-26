/**
 * Owns bounded, expiring native history continuations and their iterators.
 */
import { createLogger } from "@pablozaiden/webapp/server";
import type { HarnessHistoryEvent, HarnessSessionHistory } from "@/shared/harness-history";
import type { HarnessEvent } from "@/shared/harness-events";
import { HarnessError } from "./harness-errors";
import { recoverNativeSessionHistory } from "./native-session-history";
import { raceWithAbort } from "../core/chat-startup-abort";

const log = createLogger("native-history-reader");
const MAX_READERS = 8;
const PAGE_EVENTS = 512;
const PAGE_BYTES = 1024 * 1024;
const CURSOR_TTL_MS = 60_000;

type HistoryPage<TEvent extends HarnessEvent> = HarnessSessionHistory<TEvent> & { checkpoint?: string };

// Copilot and Claude SDK reads cannot be interrupted once issued. Stop waiting
// for them here, inside the generator, so its return() can still finish promptly.
export function readHistoryRequest<T>(signal: AbortSignal | undefined, request: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  return raceWithAbort(request(), signal);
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
  private closing = false;

  open(): void { this.closing = false; }

  async read(options: {
    sessionId: string;
    cursor?: string;
    signal?: AbortSignal;
    source: () => AsyncGenerator<TEvent[], string | void>;
    processing: () => Promise<boolean>;
  }): Promise<HistoryPage<TEvent>> {
    options.signal?.throwIfAborted();
    // A fresh scan replaces a paused cursor, never an in-flight page.
    if (!options.cursor && !this.closing) {
      const previous = this.sessions.get(options.sessionId);
      if (previous?.cursor) await this.retire(previous);
    }
    if (this.closing) throw new HarnessError("harness_transport_closed", "Native history recovery is closing.");
    let reader: HistoryReader<TEvent>;
    if (options.cursor) {
      const previous = this.cursors.get(options.cursor);
      if (!previous || previous.sessionId !== options.sessionId) throw new HarnessError("harness_event_gap", "The native history cursor expired or belongs to a different conversation.");
      reader = previous;
      this.cursors.delete(options.cursor);
      reader.clearExpiry?.();
      reader.clearExpiry = undefined;
      reader.cursor = undefined;
    } else {
      if (this.sessions.has(options.sessionId)) throw new HarnessError("harness_event_gap", "Native history recovery is already in progress.");
      if (this.sessions.size >= MAX_READERS) throw new HarnessError("harness_input_capacity", "Native history recovery capacity was reached.");
      reader = { sessionId: options.sessionId, source: options.source(), processing: options.processing };
      this.sessions.set(options.sessionId, reader);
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
    this.closing = true;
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
