import { expect } from "bun:test";
import type { E2EApplication } from "./application";
import type { Snapshot } from "./chat-snapshot";
import { meshJsonRequest, type MeshHttpNode } from "./mesh-cluster";
import { LIFECYCLE_TIMEOUT_MS, operationSignal } from "./timeouts";

export interface AutomationConfig {
  id: string;
  enabled: boolean;
  paused: boolean;
  schedule?: { nextRunAt: string };
  definition: { id: string };
  source: { kind: string; repository: string; folder: string; revision: string; chatId?: string; commit?: string };
  issue?: string;
}

interface Run {
  id: string;
  status: string;
  error?: { message: string };
}

interface Trace {
  attachments: Array<{ id: string; blobId?: string; filename: string }>;
  steps: Array<{ key: string; stepId: string; status: string; output?: unknown; chatId?: string; error?: string }>;
}

// Subscribe before admission, then re-read authoritative state on invalidation.
// Capture the next notification before each read so a fast run cannot be missed.
async function observe<T>(
  baseUrl: string,
  resource: string,
  start: () => Promise<(signal: AbortSignal) => Promise<T>>,
  ready: (value: T) => boolean,
): Promise<T> {
  const socket = new WebSocket(`${baseUrl.replace(/^http/u, "ws")}/api/ws`, {
    headers: { origin: baseUrl },
  } as unknown as string[]);
  const closed = Promise.withResolvers<void>();
  let next = Promise.withResolvers<void>();
  let failure: string | undefined;
  let last: T | undefined;
  const fail = (reason: string) => { failure = reason; next.resolve(); };
  const subscription = operationSignal();
  const onTimeout = () => fail("deadline exceeded");
  subscription.addEventListener("abort", onTimeout, { once: true });
  socket.onopen = () => socket.send(JSON.stringify({
    type: "subscribe", subscriptionId: resource, generation: 1,
    interest: { kinds: ["state"], resources: [resource] },
  }));
  socket.onerror = () => fail("socket error");
  socket.onclose = () => { fail("socket closed"); closed.resolve(); };
  socket.onmessage = ({ data }) => {
    const frame = JSON.parse(String(data)) as { type: string; code?: string };
    if (frame.type === "error") fail(`subscription error: ${frame.code}`);
    if (frame.type === "event" || frame.type === "subscribed") {
      next.resolve();
      next = Promise.withResolvers<void>();
    }
  };
  try {
    await next.promise;
    subscription.removeEventListener("abort", onTimeout);
    if (failure) throw new Error(`${resource} subscription: ${failure}`);
    const read = await start();
    const signal = operationSignal(undefined, LIFECYCLE_TIMEOUT_MS);
    signal.addEventListener("abort", onTimeout, { once: true });
    while (!failure) {
      const changed = next.promise;
      last = await read(signal);
      if (ready(last)) return last;
      await changed;
    }
    throw new Error(`Waiting for ${resource}: ${failure}; last observed: ${JSON.stringify(last)}`);
  } finally {
    if (socket.readyState !== WebSocket.CLOSED) {
      socket.close();
      const cleanup = operationSignal();
      cleanup.addEventListener("abort", () => closed.reject(new Error(`${resource} socket did not close`)), { once: true });
      await closed.promise;
    }
  }
}

export async function askAutomationAuthor(app: E2EApplication, chatId: string, message: string) {
  const path = `/api/chats/${encodeURIComponent(chatId)}`;
  const status = await observe(app.baseUrl, "chats", async () => {
    await app.json(`${path}/messages`, { method: "POST", body: JSON.stringify({ message }) });
    return async signal => (await app.json<Pick<Snapshot, "state">>(path, { signal })).data.state.status;
  }, current => ["idle", "failed", "stopped"].includes(current));
  expect(status).toBe("idle");
  return (await app.json<Snapshot>(`${path}/snapshot?full=1`)).data;
}

export async function discoverAutomation(
  app: E2EApplication,
  workspaceId: string,
  definitionId: string,
  publish: () => Promise<void>,
  matches: (item: AutomationConfig) => boolean = () => true,
): Promise<AutomationConfig> {
  const selected = (item: AutomationConfig) => item.definition.id === definitionId && matches(item);
  const configs = await observe(app.baseUrl, "automations", async () => {
    await publish();
    await app.json(`/api/workspaces/${workspaceId}/automations/refresh`, { method: "POST" }, 202);
    return async (signal) => (await app.json<Array<{ config: AutomationConfig }>>(
      `/api/automations?workspaceId=${workspaceId}`, { signal },
    )).data.map(({ config }) => config);
  }, (items) => items.some(selected));
  const config = configs.find(selected)!;
  expect(config.issue).toBeUndefined();
  return config;
}

export async function runAutomation(
  app: E2EApplication | MeshHttpNode,
  path: string,
  body: object = {},
  outcome: "completed" | "failed" = "completed",
): Promise<Trace & { runId: string }> {
  async function request<T>(url: string, options: { signal?: AbortSignal; body?: object } = {}): Promise<T> {
    const status = options.body ? 202 : 200;
    if ("json" in app) {
      return (await app.json<T>(url, options.body
        ? { method: "POST", body: JSON.stringify(options.body) }
        : { signal: options.signal }, status)).data;
    }
    const result = await meshJsonRequest<T>(app, url, options);
    expect(result.status, result.request).toBe(status);
    return result.body;
  }
  const run = await observe(app.baseUrl, "automation-runs", async () => {
    const admitted = await request<Run>(path, { body });
    return async (signal) => {
      const { id, status, error } = await request<Run>(`/api/automation-runs/${admitted.id}`, { signal });
      return { id, status, error };
    };
  }, (item) => !["scheduled", "starting", "running"].includes(item.status));
  const trace = await request<Trace>(`/api/automation-runs/${run.id}/trace`);
  expect(run.status, JSON.stringify({ run, trace })).toBe(outcome);
  return { ...trace, runId: run.id };
}
