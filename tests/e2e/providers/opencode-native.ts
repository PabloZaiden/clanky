/**
 * External OpenCode 2 HTTP peer that loads native Promise plugins normally.
 */

import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectAttachedFiles } from "./file-input";
import { createPng } from "../support/png-fixtures";
import { SECRET_TOOL, consumeSecretFile, secretRequest, secretUnavailable } from "./secret-file";
import {
  BACKGROUND_DELEGATED, backgroundControlRequests, backgroundFollowUp, backgroundWork, readBackgroundFile, type BackgroundWork,
} from "./background-work";

interface Session {
  id: string;
  parentID?: string;
  projectID: string;
  location: { directory: string };
  model: { id: string; providerID: string };
  title: string;
  agent: string;
  metadata: Record<string, unknown>;
  instructions?: Record<string, unknown>;
  permissions: Array<{ action: string; resource: string; effect: string }>;
  time: { created: number; updated: number };
  sequence: number;
  messages: Array<{ id: string; type: string }>;
  events: Array<Record<string, unknown>>;
  backgroundResult?: string;
  backgroundPrompt?: string;
  cost: number;
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
}

interface Tool {
  name: string;
  description: string;
  input: unknown;
  execute(input: unknown, invocation: { sessionID: string; messageID: string; signal: AbortSignal }): Promise<{
    output: unknown; content: string | Array<{ type: string; text?: string; uri?: string; mime?: string }>;
  }>;
}

interface ContextEvent { sessionID: string; tools: Record<string, { description: string; input: unknown }> }
interface Plugin {
  id: string;
  setup(context: {
    tool: {
      transform(edit: (editor: { add(tool: Tool): void }) => void): Promise<{ dispose(): Promise<void> }>;
      reload(): Promise<void>;
    };
    session: {
      hook(name: string, handler: (event: { sessionID: string; tools?: ContextEvent["tools"] }) => Promise<void>): Promise<{ dispose(): Promise<void> }>;
    };
  }): Promise<() => Promise<void>>;
}

const sessions = new Map<string, Session>();
const active = new Map<string, {
  prompt: string; abort: AbortController; running?: Promise<void>; background?: BackgroundWork;
}>();
const backgrounds = new Map<string, { controller: AbortController; operation: Promise<void> }>();
const tools = new Map<string, Tool>();
const toolTransforms = new Set<() => void>();
const contextHooks = new Set<(event: ContextEvent) => Promise<void>>();
const promptHooks = new Set<(event: { sessionID: string }) => Promise<void>>();
const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
const pluginCleanups: Array<() => Promise<void>> = [];
const plugins: Array<{ id: string; source: { type: string; path: string }; state: { status: string } }> = [];
const operations = new Set<Promise<void>>();
const stateDirectory = join(process.env["XDG_DATA_HOME"]!, "e2e-opencode-sessions");
await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
for (const file of await readdir(stateDirectory)) {
  if (!file.endsWith(".json")) continue;
  const session: Session = JSON.parse(await Bun.file(join(stateDirectory, file)).text());
  sessions.set(session.id, session);
}

const config = JSON.parse(process.env["OPENCODE_CONFIG_CONTENT"] ?? "{}");
for (const entry of config.plugins ?? []) {
  const directory = typeof entry === "string" ? entry : entry.package;
  const pluginPath = join(directory, "index.js");
  const plugin: Plugin = (await import(pathToFileURL(pluginPath).href)).default;
  pluginCleanups.push(await plugin.setup({
    tool: {
      async transform(edit) {
        const registered = new Set<string>();
        const apply = () => {
          for (const name of registered) tools.delete(name);
          registered.clear();
          edit({ add(tool) { tools.set(tool.name, tool); registered.add(tool.name); } });
        };
        toolTransforms.add(apply);
        apply();
        return { async dispose() {
          toolTransforms.delete(apply);
          for (const name of registered) tools.delete(name);
        } };
      },
      async reload() { for (const apply of toolTransforms) apply(); },
    },
    session: {
      async hook(name, handler) {
        if (name === "prompt") {
          promptHooks.add(handler);
          return { async dispose() { promptHooks.delete(handler); } };
        }
        if (name === "context") {
          contextHooks.add(handler);
          return { async dispose() { contextHooks.delete(handler); } };
        }
        throw new Error(`Unsupported fixture hook: ${name}`);
      },
    },
  }));
  plugins.push({ id: plugin.id, source: { type: "local", path: pluginPath }, state: { status: "active" } });
}

async function save(session: Session): Promise<void> {
  await Bun.write(join(stateDirectory, `${session.id}.json`), JSON.stringify(session));
}

async function waitForVoiceEndRelease(directory: string, signal: AbortSignal): Promise<void> {
  const releasePath = join(directory, ".clanky-e2e-voice-end-release");
  while (!signal.aborted && !await Bun.file(releasePath).exists()) await Bun.sleep(20);
}

function broadcast(event: Record<string, unknown>): void {
  const data = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  for (const stream of streams) stream.enqueue(data);
}

function emit(session: Session, type: string, data: Record<string, unknown> = {}): void {
  if (type === "session.step.ended") {
    session.tokens.input += 100;
    session.tokens.output += 50;
    session.tokens.reasoning += 10;
    session.tokens.cache.read += 25;
    session.tokens.cache.write += 5;
    data = { ...data, cost: 0, tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 25, write: 5 } } };
  }
  const event = {
    id: crypto.randomUUID(), created: Date.now(), type,
    durable: { aggregateID: session.id, seq: ++session.sequence, version: 1 },
    data: { sessionID: session.id, ...data },
  };
  session.events = [...session.events.slice(-1_999), event];
  broadcast(event);
}

async function reviewBackground(options: {
  session: Session;
  messageID: string;
  work: BackgroundWork;
  signal: AbortSignal;
}): Promise<void> {
  const { session, messageID, work, signal } = options;
  const report = session.backgroundResult!;
  const id = crypto.randomUUID();
  emit(session, "session.tool.input.started", { id, name: "read_file" });
  emit(session, "session.tool.called", { id, input: { path: work.resultPath } });
  emit(session, "session.tool.success", { id, content: [{ type: "text", text: report }] });
  const requests = backgroundControlRequests(session.backgroundPrompt ?? "");
  const results: unknown[] = [];
  if (requests.length) {
    for (const hook of promptHooks) await hook({ sessionID: session.id });
    const event: ContextEvent = {
      sessionID: session.id,
      tools: Object.fromEntries([...tools].map(([name, tool]) => [name, { description: tool.description, input: tool.input }])),
    };
    for (const hook of contextHooks) await hook(event);
    for (const request of requests) {
      if (signal.aborted) return;
      const tool = tools.get(request.name);
      if (!event.tools[request.name] || !tool) {
        results.push({ ok: false, error: { code: "tool_unavailable", message: `Tool ${request.name} is unavailable in continuation context.` } });
        continue;
      }
      const callId = crypto.randomUUID();
      emit(session, "session.tool.input.started", { id: callId, name: request.name });
      emit(session, "session.tool.called", { id: callId, input: request.input });
      const result = await tool.execute(request.input, { sessionID: session.id, messageID, signal });
      results.push(result.output);
      emit(session, "session.tool.success", {
        id: callId, content: typeof result.content === "string" ? [{ type: "text", text: result.content }] : result.content,
      });
    }
  }
  const controlLine = requests.length ? `\nBackground control results: ${JSON.stringify(results)}` : "";
  emit(session, "session.text.ended", { assistantMessageID: messageID, ordinal: 0, text: `Background report: ${report}${controlLine}` });
  emit(session, "session.step.ended", { assistantMessageID: messageID });
  await save(session);
  if (await readBackgroundFile(work.releasePath, signal) === undefined) return;
  active.delete(session.id);
  emit(session, "session.execution.succeeded");
}

async function execute(session: Session): Promise<void> {
  const execution = active.get(session.id);
  if (!execution) return;
  const messageID = crypto.randomUUID();
  emit(session, "session.step.started", { assistantMessageID: messageID });
  try {
    const delegated = backgroundWork(execution.prompt);
    if (delegated) {
      session.backgroundPrompt = execution.prompt;
      emit(session, "session.text.ended", { assistantMessageID: messageID, ordinal: 0, text: BACKGROUND_DELEGATED });
      emit(session, "session.step.ended", { assistantMessageID: messageID });
      active.delete(session.id);
      emit(session, "session.execution.succeeded");
      await save(session);
      startBackground(session, delegated);
      return;
    }
    if (execution.background) {
      await reviewBackground({ session, messageID, work: execution.background, signal: execution.abort.signal });
      return;
    }
    if (session.backgroundResult) {
      emit(session, "session.text.ended", {
        assistantMessageID: messageID, ordinal: 0, text: backgroundFollowUp(execution.prompt, session.backgroundResult),
      });
      emit(session, "session.step.ended", { assistantMessageID: messageID });
      active.delete(session.id);
      emit(session, "session.execution.succeeded");
      return;
    }
    for (const hook of promptHooks) await hook({ sessionID: session.id });
    const event: ContextEvent = {
      sessionID: session.id,
      tools: Object.fromEntries([...tools].map(([name, tool]) => [name, { description: tool.description, input: tool.input }])),
    };
    for (const hook of contextHooks) await hook(event);
    if (execution.prompt.includes("[voice-end-wait]")) {
      await waitForVoiceEndRelease(session.location.directory, execution.abort.signal);
      if (execution.abort.signal.aborted) return;
    }
    const requests: Array<{ name: string; input: unknown }> = execution.prompt.split("\n")
      .filter((line) => line.startsWith("Control request: "))
      .flatMap((line) => JSON.parse(line.slice("Control request: ".length)));
    const secret = secretRequest(execution.prompt);
    if (secret && event.tools[SECRET_TOOL]) requests.push({ name: SECRET_TOOL, input: secret });
    if (execution.prompt.includes("then list workspaces for the Live caller.")) {
      requests.push({ name: "clanky_list_workspaces", input: {} });
    }
    const results: unknown[] = [];
    for (const request of requests) {
      const tool = tools.get(request.name);
      if (!event.tools[request.name] || !tool) throw new Error("Clanky tools unavailable.");
      const id = crypto.randomUUID();
      emit(session, "session.tool.input.started", { id, name: request.name });
      emit(session, "session.tool.called", { id, input: request.input });
      const result = await tool.execute(request.input, { sessionID: session.id, messageID, signal: execution.abort.signal });
      results.push(result.output);
      emit(session, "session.tool.success", {
        id, content: typeof result.content === "string" ? [{ type: "text", text: result.content }] : result.content,
      });
    }
    if (execution.abort.signal.aborted) return;
    const fileReceipt = await inspectAttachedFiles(execution.prompt, session.location.directory);
    const text = [
      secret ? event.tools[SECRET_TOOL] ? await consumeSecretFile(results[0])
        : await secretUnavailable(execution.prompt, session.location.directory)
        : requests.length > 0 ? `Control results: ${JSON.stringify(results)}` : `Agent received: ${execution.prompt}`,
      fileReceipt,
    ].filter(Boolean).join("\n");
    emit(session, "session.text.ended", { assistantMessageID: messageID, ordinal: 0, text });
    emit(session, "session.step.ended", { assistantMessageID: messageID });
    active.delete(session.id);
    emit(session, "session.execution.succeeded");
  } catch (error) {
    if (!execution.abort.signal.aborted) {
      active.delete(session.id);
      emit(session, "session.execution.failed", { error: { message: String(error) } });
    }
  } finally {
    await save(session);
  }
}

function startBackground(session: Session, work: BackgroundWork): void {
  const child: Session = {
    ...structuredClone(session), id: crypto.randomUUID(), parentID: session.id,
    title: "Workspace inventory", agent: "explore", metadata: {}, sequence: 0, messages: [], events: [],
    time: { created: Date.now(), updated: Date.now() },
    cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  sessions.set(child.id, child);
  emit(child, "session.created", {
    parentID: session.id, projectID: child.projectID, location: child.location, title: child.title, agent: child.agent, model: child.model,
  });
  const childMessageID = `${child.id}:response`;
  const inboxID = `${child.id}:input`;
  emit(child, "session.inbox.enqueued", { inboxID, item: { type: "user", delivery: "queue",
    payload: { text: "Inspect the reusable modules and report the inventory." } } });
  emit(child, "session.inbox.delivered", { inboxID });
  active.set(child.id, { prompt: "Inventory", abort: new AbortController() });
  emit(child, "session.execution.started");
  emit(child, "session.step.started", { assistantMessageID: childMessageID });
  emit(child, "session.text.delta", { assistantMessageID: childMessageID, ordinal: 0, delta: "Inspecting reusable modules..." });
  emit(child, "session.reasoning.delta", { assistantMessageID: childMessageID, ordinal: 1, delta: "Checking the reusable modules." });
  const controller = new AbortController();
  // The native child remains owned while the principal is idle.
  const operation = (async () => {
    try {
      await save(child);
      const report = await readBackgroundFile(work.resultPath, controller.signal);
      if (report === undefined || controller.signal.aborted) return;
      emit(child, "session.tool.input.started", { id: `${child.id}:read`, name: "read_file" });
      emit(child, "session.tool.called", { id: `${child.id}:read`, input: { path: work.resultPath } });
      emit(child, "session.tool.success", { id: `${child.id}:read`, content: [
        { type: "text", text: report }, { type: "image", mimeType: "image/png", data: createPng(2, 2).toString("base64") },
      ] });
      emit(child, "session.reasoning.ended", { assistantMessageID: childMessageID, ordinal: 1,
        text: "Checking the reusable modules. The inventory is ready." });
      emit(child, "session.text.ended", { assistantMessageID: childMessageID, ordinal: 0, text: `Subagent findings: ${report}` });
      emit(child, "session.step.ended", { assistantMessageID: childMessageID });
      active.delete(child.id);
      emit(child, "session.execution.succeeded");
      await save(child);
      session.backgroundResult = report;
      active.set(session.id, { prompt: "", abort: controller, background: work });
      emit(session, "session.execution.started");
      startExecution(session);
    } catch (error) {
      if (!controller.signal.aborted) {
        emit(session, "session.execution.failed", { error: { message: String(error) } });
        await save(session);
      }
    } finally {
      if (backgrounds.get(session.id)?.controller === controller) backgrounds.delete(session.id);
    }
  })().finally(() => { operations.delete(operation); });
  backgrounds.set(session.id, { controller, operation });
  operations.add(operation);
}

async function stopBackground(sessionId: string): Promise<void> {
  const background = backgrounds.get(sessionId);
  background?.controller.abort();
  await background?.operation;
}

function startExecution(session: Session): void {
  const execution = active.get(session.id)!;
  // Native turns outlive prompt admission and report failures through SSE.
  const operation = execute(session).finally(() => { operations.delete(operation); });
  execution.running = operation;
  operations.add(operation);
}

const password = process.env["OPENCODE_SERVER_PASSWORD"]!;
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request, server) {
    if (request.headers.get("authorization") !== `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`) {
      return new Response(null, { status: 401 });
    }
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/info") return Response.json({ version: "2.0.22" });
    if (path === "/api/plugin") return Response.json({ data: plugins });
    if (path === "/api/integration") return Response.json({ data: [] });
    if (path === "/api/model") return Response.json({ data: [{
      id: "e2e-opencode-model", providerID: "e2e-openai", name: "E2E OpenCode", enabled: true, variants: [],
    }] });
    if (path === "/api/shell") return Response.json({ data: [] });
    if (path === "/api/experimental/usage/limits") {
      return Response.json({
        location: { directory: url.searchParams.get("directory") ?? "/" },
        data: {
          workspace: { id: "wrk_e2e", name: "E2E", usageURL: "https://opencode.ai/console" },
          go: {
            rolling: { percent: 28, limited: false, resetsAt: Date.now() + 3_600_000 },
            weekly: { percent: 9, limited: false, resetsAt: Date.now() + 86_400_000 * 5 },
            monthly: { percent: 4, limited: false, resetsAt: Date.now() + 86_400_000 * 20 },
          },
          budgets: [],
        },
      });
    }
    if (path === "/api/event") {
      server.timeout(request, 0);
      let controller: ReadableStreamDefaultController<Uint8Array>;
      return new Response(new ReadableStream<Uint8Array>({
        start(stream) {
          controller = stream;
          streams.add(stream);
          stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
            id: crypto.randomUUID(), created: Date.now(), type: "server.connected", data: {},
          })}\n\n`));
        },
        cancel() { streams.delete(controller); },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    if (path === "/api/session/active") {
      return Response.json({ data: Object.fromEntries([...active.keys()].map((id) => [id, { status: "busy" }])) });
    }
    if (path === "/api/session" && request.method === "POST") {
      const input = await request.json();
      const session: Session = {
        id: crypto.randomUUID(), projectID: "e2e-project", agent: "build",
        title: input.title ?? "E2E session", location: input.location,
        model: input.model ?? { id: "e2e-opencode-model", providerID: "e2e-openai" },
        metadata: input.metadata ?? {}, permissions: input.permissions ?? [],
        time: { created: Date.now(), updated: Date.now() }, sequence: 0, messages: [], events: [],
        cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      };
      sessions.set(session.id, session);
      emit(session, "session.created", { session: structuredClone(session) });
      await save(session);
      return Response.json({ data: session });
    }
    if (path === "/api/session") return Response.json({
      data: [...sessions.values()].filter((session) => session.parentID === url.searchParams.get("parentID")), cursor: {},
    });
    const instructions = /^\/api\/experimental\/session\/([^/]+)\/instructions\/entries(?:\/([^/]+))?$/.exec(path);
    if (instructions) {
      const session = sessions.get(instructions[1]!);
      if (!session) return new Response(null, { status: 404 });
      const key = instructions[2] ? decodeURIComponent(instructions[2]) : undefined;
      if (!key && request.method === "GET") return Response.json({
        data: Object.entries(session.instructions ?? {}).map(([key, value]) => ({ key, value })),
      });
      if (key && request.method === "PUT") {
        session.instructions ??= {};
        session.instructions[key] = (await request.json()).value;
        await save(session);
        return new Response(null, { status: 204 });
      }
      if (key && request.method === "DELETE") {
        delete session.instructions?.[key];
        await save(session);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 405 });
    }
    const logSessionId = /^\/api\/experimental\/session\/([^/]+)\/log$/.exec(path)?.[1];
    if (logSessionId) {
      const session = sessions.get(logSessionId);
      if (!session) return new Response(null, { status: 404 });
      const after = Number(url.searchParams.get("after") ?? 0);
      const events = session.events.filter((event) => (event["durable"] as { seq: number }).seq > after);
      const synced = { type: "log.synced", aggregateID: session.id, seq: session.sequence };
      return new Response([...events, synced].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    const match = /^\/api\/session\/([^/]+)(?:\/([^/]+))?$/.exec(path);
    const session = match ? sessions.get(match[1]!) : undefined;
    if (!session) return new Response(null, { status: 404 });
    const operation = match![2];
    if (!operation && request.method === "GET") return Response.json({ data: session });
    if (!operation && request.method === "PATCH") {
      const input = await request.json();
      session.metadata = { ...session.metadata, ...input.metadata };
      if (input.permissions) session.permissions = input.permissions;
      await save(session);
      return new Response(null, { status: 204 });
    }
    if (!operation && request.method === "DELETE") {
      await stopBackground(session.id);
      active.get(session.id)?.abort.abort();
      await active.get(session.id)?.running;
      active.delete(session.id);
      sessions.delete(session.id);
      await Bun.file(join(stateDirectory, `${session.id}.json`)).delete();
      return new Response(null, { status: 204 });
    }
    if (operation === "message") return Response.json({ data: session.messages, cursor: {} });
    if (operation === "model") {
      session.model = (await request.json()).model;
      await save(session);
      return new Response(null, { status: 204 });
    }
    if (operation === "interrupt") {
      await stopBackground(session.id);
      const execution = active.get(session.id);
      execution?.abort.abort();
      await execution?.running;
      active.delete(session.id);
      if (execution) emit(session, "session.execution.interrupted", { reason: "user" });
      await save(session);
      return new Response(null, { status: 204 });
    }
    if (operation === "prompt") {
      const input = await request.json();
      const current = active.get(session.id);
      if (current && input.delivery !== "steer") return new Response(null, { status: 409 });
      const message = { id: crypto.randomUUID(), type: "user" };
      session.messages = [...session.messages.slice(-999), message];
      if (current) {
        current.prompt += `\n${input.text}`;
        if (input.text.includes("Continue.") || input.text.startsWith("Live steering request ")) startExecution(session);
      } else {
        active.set(session.id, { prompt: input.text, abort: new AbortController() });
        emit(session, "session.execution.started");
        if (!input.text.startsWith("Wait for steering.") && !input.text.startsWith("Wait for a steering instruction")) startExecution(session);
      }
      await save(session);
      return Response.json({ data: message });
    }
    return new Response(null, { status: 404 });
  },
});

process.stdout.write(`${JSON.stringify({ url: server.url.origin })}\n`);
let closing: Promise<void> | undefined;
function close(): Promise<void> {
  closing ??= (async () => {
    for (const background of backgrounds.values()) background.controller.abort();
    for (const execution of active.values()) execution.abort.abort();
    await Promise.allSettled(operations);
    for (const cleanup of pluginCleanups) await cleanup();
    for (const stream of streams) stream.close();
    streams.clear();
    await server.stop(true);
  })();
  return closing;
}
process.on("SIGTERM", async () => {
  try { await close(); process.exit(0); } catch (error) { console.error(String(error)); process.exit(1); }
});
for await (const _chunk of Bun.stdin.stream()) {}
await close();
