/**
 * Bidirectional JSON-RPC 2.0 session over Grok Build's newline-delimited stdio ACP transport.
 */

import { z } from "zod";
import { createLogger } from "@pablozaiden/webapp/server";
import { HarnessError } from "../harness-errors";
import type { GrokNotification } from "./protocol";

const FrameSchema = z.object({
  jsonrpc: z.string().optional(),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({
    code: z.number().int(),
    message: z.string(),
    data: z.unknown().optional(),
  }).optional(),
});

const log = createLogger("grok-rpc");
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export class GrokRpcError extends HarnessError {
  constructor(
    readonly method: string,
    readonly rpcCode: number,
    readonly rpcData: unknown,
    message: string,
  ) {
    super(
      rpcCode === -32601 ? "harness_unsupported_feature" : "harness_request_failed",
      message,
    );
  }
}

export interface GrokIncomingRequest {
  id: string | number;
  method: string;
  params: unknown;
  signal: AbortSignal;
}

export interface GrokRequestOptions {
  signal?: AbortSignal;
  /** Timeout in ms, or null to disable timeout (e.g. long-running `session/prompt`). */
  timeoutMs?: number | null;
}

export class GrokRpcSession {
  private readonly requests = new Map<number, {
    method: string;
    deferred: ReturnType<typeof Promise.withResolvers<unknown>>;
  }>();
  private readonly callbacks = new Map<string | number, AbortController>();
  private readonly callbackTasks = new Set<Promise<void>>();
  private readonly listeners = new Set<(event: GrokNotification) => void>();
  private nextId = 0;
  private closed = false;
  private handler?: (request: GrokIncomingRequest) => Promise<unknown>;

  constructor(private readonly write: (frame: string) => Promise<void>) {}

  setRequestHandler(handler: (request: GrokIncomingRequest) => Promise<unknown>): void {
    this.handler = handler;
  }

  onNotification(listener: (event: GrokNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isOpen(): boolean {
    return !this.closed;
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    options?: GrokRequestOptions,
  ): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    if (this.closed) {
      throw new HarnessError("harness_transport_closed", "The Grok protocol session is closed.");
    }
    if (this.requests.size >= 256) {
      throw new HarnessError("harness_request_failed", "Too many pending Grok protocol requests.");
    }
    const id = ++this.nextId;
    const deferred = Promise.withResolvers<unknown>();
    this.requests.set(id, { method, deferred });
    const abort = (): void => {
      deferred.reject(signal?.reason ?? new HarnessError("harness_request_failed", "The Grok protocol request was aborted."));
    };
    signal?.addEventListener("abort", abort, { once: true });
    const timeoutMs = options?.timeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : options.timeoutMs;
    const timer = timeoutMs !== null
      ? setTimeout(
        () => deferred.reject(new HarnessError("harness_request_failed", `The Grok protocol request '${method}' timed out.`)),
        timeoutMs,
      )
      : undefined;
    try {
      const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined) payload["params"] = params;
      const [, result] = await Promise.all([
        this.write(JSON.stringify(payload)),
        deferred.promise,
      ]);
      return result as T;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      this.requests.delete(id);
    }
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (this.closed) return;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload["params"] = params;
    await this.write(JSON.stringify(payload));
  }

  receive(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      // Ignore stray non-JSON stdout banner lines if the CLI prints diagnostics.
      return;
    }
    const parsed = FrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new HarnessError("harness_event_gap", "The Grok runtime emitted an invalid protocol frame.", { cause: parsed.error });
    }
    const frame = parsed.data;
    if (frame.method && frame.id !== undefined) {
      if (this.callbacks.size >= 256) {
        throw new HarnessError("harness_request_failed", "Too many concurrent Grok callbacks.");
      }
      const controller = new AbortController();
      this.callbacks.set(frame.id, controller);
      const task = this.handleRequest({
        id: frame.id,
        method: frame.method,
        params: frame.params,
        signal: controller.signal,
      }).finally(() => {
        this.callbacks.delete(frame.id!);
        this.callbackTasks.delete(task);
      });
      this.callbackTasks.add(task);
      void task.catch((error: unknown) => this.fail(error instanceof Error ? error : new Error(String(error))));
    } else if (frame.method) {
      const event: GrokNotification = { method: frame.method, params: frame.params };
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (error) {
          log.error("Grok notification listener failed", { method: frame.method, error: String(error) });
        }
      }
    } else if (typeof frame.id === "number") {
      const pending = this.requests.get(frame.id);
      if (!pending) return;
      if (frame.error) {
        pending.deferred.reject(new GrokRpcError(
          pending.method,
          frame.error.code,
          frame.error.data,
          frame.error.message,
        ));
      } else if ("result" in frame) {
        pending.deferred.resolve(frame.result);
      } else {
        pending.deferred.resolve(undefined);
      }
    }
  }

  fail(error: Error): void {
    this.closed = true;
    for (const pending of this.requests.values()) pending.deferred.reject(error);
    for (const callback of this.callbacks.values()) callback.abort();
    this.listeners.clear();
  }

  async close(): Promise<void> {
    this.fail(new HarnessError("harness_transport_closed", "The native Grok runtime closed."));
    await Promise.allSettled(this.callbackTasks);
    this.requests.clear();
    this.callbacks.clear();
  }

  private async handleRequest(request: GrokIncomingRequest): Promise<void> {
    let response: { result: unknown } | { error: { code: number; message: string } };
    try {
      if (!this.handler) {
        throw new HarnessError("harness_unsupported_feature", `The native callback '${request.method}' is unsupported.`);
      }
      response = { result: await this.handler(request) };
    } catch (error) {
      if (error instanceof GrokRpcError) {
        response = { error: { code: error.rpcCode, message: error.message } };
      } else {
        if (!(error instanceof HarnessError && (error.code === "harness_unsupported_feature" || error.code === "harness_transport_closed"))) {
          log.error("Grok native callback failed", { method: request.method, error: String(error) });
        }
        response = {
          error: {
            code: error instanceof HarnessError && error.code === "harness_unsupported_feature" ? -32601 : -32000,
            message: error instanceof Error ? error.message : "The Clanky native callback could not complete.",
          },
        };
      }
    }
    if (!this.closed && !request.signal.aborted) {
      await this.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...response }));
    }
  }
}
