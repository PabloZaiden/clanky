/**
 * EventStream<T> - A simple async stream for event consumption.
 *
 * This provides a clean alternative to AsyncIterable/AsyncIterator,
 * using standard Promise-based async/await patterns.
 *
 * Usage:
 * ```typescript
 * const stream = await backend.subscribeToEvents(sessionId);
 * let event = await stream.next();
 * while (event !== null) {
 *   // handle event
 *   event = await stream.next();
 * }
 * ```
 */

import { createLogger } from "@pablozaiden/webapp/server";

const log = createLogger("EventStream");

export interface EventStream<T> {
  /**
   * Get the next item from the stream.
   * Returns null when the stream has ended.
   */
  next(): Promise<T | null>;

  /**
   * Close the stream early (e.g., when aborting).
   */
  close(): void;
}

type EventStreamTerminalState =
  | { status: "ended" }
  | { status: "failed"; error: Error }
  | { status: "closed" };

type EventStreamState =
  | { status: "open" }
  | EventStreamTerminalState;

/**
 * Create an EventStream from a source that pushes events.
 * The producer calls `push()` for each event and `end()` when done.
 */
export function createEventStream<T>(): {
  stream: EventStream<T>;
  push: (item: T) => void;
  end: () => void;
  fail: (error: Error) => void;
} {
  const items: T[] = [];
  const waiters: Array<{
    resolve: (value: T | null) => void;
    reject: (error: Error) => void;
  }> = [];
  let state: EventStreamState = { status: "open" };

  const streamId = Math.random().toString(36).substring(2, 8);
  log.trace("Creating new event stream", { streamId });

  function transition(nextState: EventStreamTerminalState): boolean {
    if (state.status !== "open") {
      return false;
    }

    state = nextState;
    if (nextState.status !== "ended") items.length = 0;
    if (nextState.status === "failed") {
      for (const waiter of waiters) {
        waiter.reject(nextState.error);
      }
    } else {
      for (const waiter of waiters) {
        waiter.resolve(null);
      }
    }
    waiters.length = 0;
    return true;
  }

  function push(item: T): void {
    if (state.status !== "open") {
      log.trace("Push ignored (stream not open)", { streamId, state: state.status });
      return;
    }

    const waiter = waiters.shift();
    if (waiter) {
      log.trace("Push: resolving waiting consumer", { streamId });
      waiter.resolve(item);
    } else {
      log.trace("Push: buffering item", { streamId, bufferSize: items.length + 1 });
      items.push(item);
    }
  }

  function end(): void {
    const pendingWaiters = waiters.length;
    if (!transition({ status: "ended" })) {
      log.trace("End ignored (stream already terminal)", { streamId, state: state.status });
      return;
    }
    log.trace("Stream ending", { streamId, pendingWaiters });
  }

  function fail(err: Error): void {
    const pendingWaiters = waiters.length;
    if (!transition({ status: "failed", error: err })) {
      log.trace("Fail ignored (stream already terminal)", { streamId, state: state.status });
      return;
    }
    log.debug("Stream failing", { streamId, pendingWaiters });
  }

  const stream: EventStream<T> = {
    async next(): Promise<T | null> {
      if (state.status === "failed") {
        log.trace("Next: throwing stored error", { streamId });
        throw state.error;
      }

      if (state.status === "closed") {
        log.trace("Next: returning null (stream closed)", { streamId });
        return null;
      }

      const item = items.shift();
      if (item !== undefined) {
        log.trace("Next: returning buffered item", { streamId, remainingBuffer: items.length });
        return item;
      }

      if (state.status === "ended") {
        log.trace("Next: returning null (stream ended)", { streamId });
        return null;
      }

      log.trace("Next: waiting for item", { streamId, queuePosition: waiters.length + 1 });
      return new Promise<T | null>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },

    close(): void {
      log.trace("Stream closing", { streamId, pendingWaiters: waiters.length });
      transition({ status: "closed" });
    },
  };

  return { stream, push, end, fail };
}
