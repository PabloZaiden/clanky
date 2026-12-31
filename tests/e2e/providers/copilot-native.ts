/**
 * External Copilot SDK stdio peer with durable sessions.
 */

import { mkdir, readdir } from "node:fs/promises";
import { $ } from "bun";
import { join } from "node:path";
import { parseJsonRpcMessage, type JsonRpcId, type JsonRpcMessage } from "./codex-json-rpc";
import { E2E_IMAGE_DATA, readCopilotImageReceipts } from "./image-input";
import { inspectAttachedFiles } from "./file-input";
import { instructionReport } from "./native-instructions";
import {
  LIST_SECRETS_TOOL,
  SECRET_TOOL,
  consumeSecretFile,
  formatListedSecrets,
  isListSecretsRequest,
  secretRequest,
} from "./secret-file";
import {
  BACKGROUND_DELEGATED, backgroundControlRequests, backgroundWork, readBackgroundFile, type BackgroundWork,
} from "./background-work";

const MAX_FRAME_BYTES = 96 * 1024 * 1024;

interface Session {
  id: string;
  directory: string;
  model: string;
  tools: Array<{
    name: string;
    parameters?: { required?: string[]; properties?: Record<string, { type: string }> };
  }>;
  mcpServerKeys: string[];
  offered?: Array<{ name: string; mcpServerName?: string; mcpToolName?: string }>;
  systemMessageContent?: string;
  skillRoots?: string[];
  metadata: Record<string, string>;
  processing: boolean;
  prompt: string;
  events: Array<Record<string, unknown>>;
  control?: {
    requests: Array<{ name: string; input: Record<string, unknown> }>;
    results: unknown[];
  };
  usage: Record<string, { inputTokens: number; outputTokens: number; reasoningTokens: number; cacheReadTokens: number; cacheWriteTokens: number }>;
  children?: Array<{
    id: string; toolCallId: string; description: string; prompt: string; status: string; startedAt: string;
  }>;
}

const sessions = new Map<string, Session>();
const recovering = new Map<string, { remainingReadFailures: number; inventory: PromiseWithResolvers<void> }>();
const pending = new Map<string, {
  session: Session; name: string; timer?: ReturnType<typeof setTimeout>; resolve?: (value: unknown) => void;
}>();
const waiting = new Map<string, AbortController>();
const userQuestions = new Map<JsonRpcId, Session>();
const background = new Map<string, { controller: AbortController; operation: Promise<void> }>();
const stateDirectory = join(process.env["HOME"]!, "copilot-native-sessions");
await mkdir(stateDirectory, { recursive: true });

function sessionPath(id: string): string {
  return join(stateDirectory, `${encodeURIComponent(id)}.json`);
}

async function loadSession(id: string): Promise<Session | undefined> {
  const existing = sessions.get(id);
  if (existing) return existing;
  const file = Bun.file(sessionPath(id));
  if (!await file.exists()) return undefined;
  const session: Session = { ...await file.json(), processing: false };
  sessions.set(id, session);
  return session;
}

async function loadAllSessions(): Promise<Session[]> {
  const entries = await readdir(stateDirectory).catch(() => [] as string[]);
  const loaded: Session[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const id = decodeURIComponent(name.slice(0, -".json".length));
    const session = await loadSession(id);
    if (session) loaded.push(session);
  }
  return loaded;
}

function sessionMetadata(session: Session) {
  return {
    sessionId: session.id,
    startTime: String(session.events[0]?.["timestamp"] ?? new Date().toISOString()),
    modifiedTime: String(session.events.at(-1)?.["timestamp"] ?? new Date().toISOString()),
    summary: typeof session.metadata["summary"] === "string" ? session.metadata["summary"] : undefined,
    isRemote: false,
    context: { cwd: session.directory },
  };
}

function pageEvents(events: Session["events"], params: Record<string, unknown>) {
  const maximum = typeof params["max"] === "number" ? params["max"] : 200;
  const forward = params["direction"] !== "backward";
  const position = params["cursor"] === undefined ? (forward ? 0 : events.length) : Number(params["cursor"]);
  const start = forward ? position : Math.max(0, position - maximum);
  const end = forward ? Math.min(events.length, position + maximum) : position;
  return {
    events: events.slice(start, end),
    cursor: String(forward ? end : start),
    hasMore: forward ? end < events.length : start > 0,
    cursorStatus: "ok",
  };
}

async function save(): Promise<void> {
  await Promise.all([...sessions.values()].map((session) =>
    Bun.write(sessionPath(session.id), JSON.stringify(session)),
  ));
}

function write(message: Record<string, unknown>): void {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

function event(session: Session, type: string, data: Record<string, unknown>, agentId?: string): void {
  if (type === "assistant.message") {
    const usage = session.usage[session.model] ??= {
      inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    };
    usage.inputTokens += 100;
    usage.outputTokens += 50;
    usage.reasoningTokens += 10;
    usage.cacheReadTokens += 25;
    usage.cacheWriteTokens += 5;
  }
  const value = { id: crypto.randomUUID(), timestamp: new Date().toISOString(), parentId: null, type, data, ...(agentId ? { agentId } : {}) };
  session.events.push(value);
  session.events = session.events.slice(-500);
  write({ method: "session.event", params: { sessionId: session.id, event: value } });
}

function idle(session: Session, data: { aborted?: boolean } = {}): void {
  session.processing = false;
  event(session, "assistant.idle", data);
  event(session, "session.idle", data);
}

function finish(session: Session, content: string): void {
  event(session, "assistant.message", { messageId: crypto.randomUUID(), content });
  idle(session);
}

function requestTool(
  session: Session,
  name: string,
  args: Record<string, unknown>,
  resolve?: (value: unknown) => void,
): void {
  const id = crypto.randomUUID();
  const timer = name === SECRET_TOOL ? undefined : setTimeout(() => {
    pending.delete(id);
    if (resolve) {
      resolve({ ok: false, error: { code: "tool_timeout", message: `Timed out waiting for ${name}.` } });
      return;
    }
    event(session, "session.error", { errorType: "protocol", message: `Timed out waiting for ${name}.` });
    idle(session);
  }, 5_000);
  pending.set(id, { session, name, timer, resolve });
  event(session, "tool.execution_start", { toolCallId: id, toolName: name, arguments: args });
  event(session, "external_tool.requested", { requestId: id, toolCallId: id, toolName: name, arguments: args });
}

function requestToolAsync(session: Session, name: string, args: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve) => { requestTool(session, name, args, resolve); });
}

function extractMcpServerKeys(params: Record<string, unknown>): string[] {
  const direct = params["mcpServers"];
  const nested = (params["mcp"] as { servers?: unknown } | undefined)?.servers;
  const candidate = direct && typeof direct === "object"
    ? direct
    : nested && typeof nested === "object"
      ? nested
      : undefined;
  return candidate ? Object.keys(candidate as Record<string, unknown>).sort() : [];
}

function execute(session: Session): void {
  if (session.prompt.includes("[tool-inventory]")) {
    const names = session.offered?.map(tool => tool.name).sort() ?? [];
    const report = (value: unknown) => {
      if (names.includes("return_result")) {
        requestTool(session, "return_result", { names, value });
      } else {
        finish(session, JSON.stringify({ names, value }));
      }
    };
    if (names.includes("custom_quote")) {
      requestTool(session, "custom_quote", {}, error => {
        if ((error as { code?: string }).code !== "invalid_arguments") return finish(session, "Expected input rejection");
        requestTool(session, "custom_quote", { tickets: 3 }, response => {
          const receipt = response as { result?: unknown; code?: string };
          report(receipt.result ?? receipt.code);
        });
      });
    } else report("none");
    return;
  }
  if (session.prompt.includes("[exhibition-caption]")) {
    const tool = session.tools.find(({ name }) => name === "return_result");
    if (tool?.parameters?.properties?.["caption"]?.type !== "string" || !tool.parameters.required?.includes("caption")) {
      finish(session, "Missing a return tool with the required caption field.");
      return;
    }
    const { locale } = JSON.parse(session.prompt.split("\n").at(-1)!) as { locale?: string };
    if (locale === "it" && session.prompt.includes("[draft]")) {
      finish(session, '{"caption":"Only narration"}');
      return;
    }
    if (locale === "fr") {
      event(session, "assistant.message", { messageId: crypto.randomUUID(), content: '{"caption":"Not the result"}' });
      requestTool(session, tool.name, {}, (response) => {
        if (!JSON.stringify(response).includes("caption")) {
          finish(session, "Missing field error.");
          return;
        }
        requestTool(session, tool.name, { caption: "Ouverture vendredi." });
      });
      return;
    }
    requestTool(session, tool.name, { caption: locale === "it" ? "Apertura venerdi." : "Doors open Friday." });
    return;
  }
  if (session.prompt.includes("[mcp-check]")) {
    finish(session, `MCP state: ${JSON.stringify({ mcpServerKeys: session.mcpServerKeys })}`);
    return;
  }
  const sshKey = /\[ssh-key-check:([^\]\r\n]+)\]/.exec(session.prompt)?.[1];
  if (sshKey) {
    const signed = Bun.spawnSync(["ssh-add", "-T", sshKey], { cwd: session.directory });
    const listed = Bun.spawnSync(["ssh-add", "-L"], { cwd: session.directory });
    finish(session, signed.exitCode === 0 && listed.exitCode === 0
      ? `SSH signature verified\n${listed.stdout.toString()}`
      : `SSH signing failed\n${signed.stderr.toString()}\n${listed.stderr.toString()}`);
    return;
  }
  if (isListSecretsRequest(session.prompt)) {
    if (session.tools.some((tool) => tool.name === LIST_SECRETS_TOOL)) requestTool(session, LIST_SECRETS_TOOL, {});
    else finish(session, "List secrets tool unavailable.");
    return;
  }
  const secret = secretRequest(session.prompt);
  if (secret) {
    if (session.tools.some((tool) => tool.name === SECRET_TOOL)) requestTool(session, SECRET_TOOL, secret);
    else finish(session, "Secret tool unavailable.");
    return;
  }
  const requests = session.prompt.split("\n")
    .filter((line) => line.startsWith("Control request: "))
    .flatMap((line) => JSON.parse(line.slice("Control request: ".length)));
  if (requests.length) {
    session.control = { requests, results: [] };
    requestTool(session, requests[0]!.name, requests[0]!.input);
    return;
  }
  if (!session.tools.some((tool) => tool.name === "clanky_list_workspaces")) {
    finish(session, `Agent received: ${session.prompt}\nClanky tools unavailable.`);
    return;
  }
  requestTool(session, "clanky_list_workspaces", { cursor: null, limit: null });
}

async function toolResult(params: Record<string, unknown>): Promise<void> {
  const id = String(params["requestId"]);
  const request = pending.get(id);
  if (!request) throw new Error("Unexpected Copilot tool result.");
  pending.delete(id);
  clearTimeout(request.timer);
  const { session, name } = request;
  const raw = params["result"];
  const result = typeof raw === "string" ? JSON.parse(raw) : raw;
  event(session, "tool.execution_complete", { toolCallId: id, result, success: !params["error"] });
  event(session, "external_tool.completed", { requestId: id });
  if (request.resolve) {
    request.resolve(params["error"] ? { ok: false, error: params["error"], result } : result);
    return;
  }
  if (name === "return_result") {
    finish(session, await instructionReport(session.systemMessageContent ?? null, session.skillRoots));
    return;
  }
  if (name === LIST_SECRETS_TOOL) {
    if (params["error"]) {
      idle(session, { aborted: true });
      return;
    }
    finish(session, formatListedSecrets(result));
    return;
  }
  if (name === SECRET_TOOL) {
    if (params["error"]) {
      idle(session, { aborted: true });
      return;
    }
    finish(session, await consumeSecretFile(result));
    return;
  }
  if (session.control) {
    const control = session.control;
    control.results.push(result);
    const next = control.requests[control.results.length];
    if (next) {
      requestTool(session, next.name, next.input);
      return;
    }
    session.control = undefined;
    finish(session, `Control results: ${JSON.stringify(control.results)}`);
    return;
  }
  finish(session, `Agent received: ${session.prompt}\nClanky workspace list: ${JSON.stringify(result)}`);
}

async function sendInput(session: Session | undefined, params: Record<string, unknown>, id: JsonRpcId): Promise<void> {
  if (!session) throw new Error("Copilot session unavailable.");
  if (session.processing) throw new Error("The Copilot native journey sent overlapping turns.");
  const messageId = crypto.randomUUID();
  const prompt = String(params["prompt"]);
  const fileReceipt = await inspectAttachedFiles(prompt, session.directory, [session.prompt]);
  session.prompt = [prompt, ...readCopilotImageReceipts(params["attachments"]), fileReceipt].filter(Boolean).join("\n");
  write({ id, result: { messageId } });
  event(session, "user.message", { messageId, content: prompt });
  session.processing = true;
  event(session, "assistant.turn_start", { turnId: crypto.randomUUID() });
  const viewImagePath = /\[view-image:([^\]\r\n]+)\]/.exec(prompt)?.[1];
  if (viewImagePath) {
    const toolCallId = crypto.randomUUID();
    event(session, "tool.execution_start", {
      toolCallId,
      toolName: "view",
      arguments: { path: viewImagePath },
    });
    event(session, "tool.execution_complete", {
      toolCallId,
      success: true,
      result: {
        content: `Image file: ${viewImagePath}`,
        binaryResultsForLlm: [{ type: "image", mimeType: "image/png", data: E2E_IMAGE_DATA }],
      },
    });
    if (prompt.includes("[generate-image]")) {
      const generatedToolCallId = crypto.randomUUID();
      event(session, "tool.execution_start", {
        toolCallId: generatedToolCallId,
        toolName: "render_chart",
        arguments: { title: "Latency" },
      });
      event(session, "tool.execution_complete", {
        toolCallId: generatedToolCallId,
        success: true,
        result: {
          content: "Generated chart",
          binaryResultsForLlm: [{ type: "image", mimeType: "image/png", data: E2E_IMAGE_DATA }],
        },
      });
    }
    finish(session, "Inspected the screenshot.");
    await save();
    return;
  }
  const delegated = backgroundWork(prompt);
  const releaseFile = /\[wait-for-file:([^\]\r\n]+)\]/.exec(prompt)?.[1];
  if (delegated) {
    finish(session, BACKGROUND_DELEGATED);
    await save();
    startBackground(session, delegated);
  } else if (prompt.includes("[confirm-implementation]")) {
    const requestId = crypto.randomUUID();
    userQuestions.set(requestId, session);
    write({ id: requestId, method: "userInput.request", params: {
      sessionId: session.id, requestId, question: "Proceed with the approved implementation plan?",
      choices: ["Proceed"], allowFreeform: false,
    } });
  } else if (releaseFile) {
    const controller = new AbortController();
    waiting.set(session.id, controller);
    event(session, "assistant.message", { messageId: crypto.randomUUID(), content: "Waiting for the integration input file." });
    void completeAfterInputFile(session, releaseFile, controller).catch((error: unknown) => {
      event(session, "session.error", { errorType: "protocol", message: String(error) });
      idle(session);
    });
  } else if (!await handleProjectInput(session)) execute(session);
  await save();
}

async function handleProjectInput(session: Session): Promise<boolean> {
  if (session.prompt.includes("[agent-instructions-check]")) {
    finish(session, await instructionReport(session.systemMessageContent ?? null, session.skillRoots));
    return true;
  }
  if (session.prompt.includes("[author-skill-example]")) {
    const root = session.skillRoots?.[0];
    if (!root) throw new Error("Missing automation skill directory.");
    const skill = join(root, "clanky-automations");
    const guide = await Bun.file(join(skill, "SKILL.md")).text();
    const references = join(skill, "references");
    const [schema, examples] = await Promise.all([
      Bun.file(join(references, "manifest.schema.json")).json(),
      Bun.file(join(references, "examples.json")).json(),
    ]);
    if (!schema.properties.steps || !guide.includes("planToken")) throw new Error("Incomplete automation skill.");
    const sample = join(session.directory, ".clanky", "automations", "sample");
    await Promise.all(Object.entries(examples.workflow).map(([file, content]) =>
      Bun.write(join(sample, file), typeof content === "string" ? content : JSON.stringify(content))));
    await Bun.write(join(sample, "automation.d.ts"), await Bun.file(join(references, "context.d.ts")).text());
    finish(session, `Prepared ${examples.workflow["automation.json"].id} from the skill.`);
    return true;
  }
  if (session.prompt.includes("[author-exhibition-proof]")) {
    const directory = join(session.directory, ".clanky", "automations", "proof");
    await mkdir(directory, { recursive: true });
    await Bun.write(join(directory, "proof.ts"), `import { writeFile } from "node:fs/promises";
import type { AutomationContext, AutomationSteps } from "./automation.d.ts";
export default async function run(ctx: AutomationContext, input: AutomationSteps["proof"]["input"]) {
  ctx.signal.throwIfAborted();
  await writeFile("proof.txt", input.title + ": " + input.caption);
  return { file: "proof.txt" };
}`);
    await Bun.write(join(directory, "automation.json"), JSON.stringify({
      id: "exhibition-proof", name: "Exhibition proof",
      model: { providerID: "copilot", modelID: session.model, variant: "" },
      input: { type: "object", required: ["title"], properties: { title: { type: "string" } } },
      steps: [
        {
          id: "copy", prompt: "Write a caption announcing the Friday opening. [exhibition-caption]",
          output: { type: "object", required: ["caption"], properties: { caption: { type: "string" } } },
        },
        { id: "proof", module: "./proof.ts", in: { title: "$input.title", caption: "$copy.caption" } },
      ],
    }));
    finish(session, "The proof workflow is ready.");
    return true;
  }
  const planningDirectory = join(session.directory, ".clanky-planning");
  if (session.prompt.includes("[plan-first]") && session.prompt.includes(".clanky-planning/plan.md")) {
    await mkdir(planningDirectory, { recursive: true });
    await Bun.write(join(planningDirectory, "plan.md"), "# E2E plan\n\n1. Create the requested fixture change.\n");
    await Bun.write(join(planningDirectory, "status.md"), "# Status\n\nWaiting for implementation.\n");
    finish(session, "The implementation plan is ready for review.");
    return true;
  }
  if (session.prompt.startsWith("[revise-plan] Include documentation.")) {
    await Bun.write(join(planningDirectory, "plan.md"),
      "# E2E plan\n\n1. Create the requested fixture change.\n2. Include documentation.\n");
    await Bun.write(join(planningDirectory, "status.md"), "# Status\n\nPlan revised; awaiting implementation.\n");
    finish(session, "The revised plan includes documentation.");
    return true;
  }
  if (session.prompt.includes("[provider-write]")) {
    await Bun.write(join(session.directory, "e2e-committed-change.txt"), "committed implementation\n");
    await $`git add e2e-committed-change.txt`.cwd(session.directory).quiet();
    await $`git commit -m "Record initial implementation"`.cwd(session.directory).quiet();
    await Bun.write(join(session.directory, "README.md"), "# E2E fixture\n\nPending documentation.\n");
    await Bun.write(join(session.directory, "e2e-provider-change.txt"), "created by the external Copilot provider\n");
    await Bun.write(join(planningDirectory, "status.md"), "# Status\n\nImplementation complete.\n");
    finish(session, "Implemented the revised plan.");
    return true;
  }
  return false;
}

function startBackground(session: Session, work: BackgroundWork): void {
  const child = {
    id: crypto.randomUUID(), toolCallId: crypto.randomUUID(), description: "Workspace inventory",
    prompt: "Inspect the reusable modules and report the inventory.", status: "running", startedAt: new Date().toISOString(),
  };
  session.children = [child];
  event(session, "subagent.started", {
    agentName: "explore", agentDescription: child.description, agentDisplayName: child.description,
    toolCallId: child.toolCallId,
  }, child.id);
  event(session, "user.message", { messageId: `${child.id}:input`, content: child.prompt }, child.id);
  const controller = new AbortController();
  // This owned native child outlives the admitting principal turn, not its session.
  const operation = continueBackground(session, work, controller.signal)
    .catch((error: unknown) => {
      if (controller.signal.aborted) return;
      event(session, "session.error", { errorType: "protocol", message: String(error) });
      idle(session);
      return save();
    })
    .finally(() => { background.delete(session.id); });
  background.set(session.id, { controller, operation });
}

async function continueBackground(session: Session, work: BackgroundWork, signal: AbortSignal): Promise<void> {
  const report = await readBackgroundFile(work.resultPath, signal);
  if (report === undefined) return;
  const child = session.children?.[0];
  if (child) {
    event(session, "assistant.message", { messageId: `${child.id}:response`, content: `Subagent findings: ${report}` }, child.id);
    event(session, "assistant.idle", {}, child.id);
    child.status = "completed";
    event(session, "subagent.completed", { agentName: "explore", toolCallId: child.toolCallId }, child.id);
  }
  session.processing = true;
  event(session, "assistant.turn_start", { turnId: crypto.randomUUID() });
  const toolCallId = crypto.randomUUID();
  event(session, "tool.execution_start", { toolCallId, toolName: "read_file", arguments: { path: work.resultPath } });
  event(session, "tool.execution_complete", { toolCallId, result: { contents: report }, success: true });
  const requests = backgroundControlRequests(session.prompt);
  const results: unknown[] = [];
  for (const request of requests) {
    if (signal.aborted) return;
    results.push(await requestToolAsync(session, request.name, request.input));
  }
  const controlLine = requests.length ? `\nBackground control results: ${JSON.stringify(results)}` : "";
  if (signal.aborted) return;
  finish(session, `Background report: ${report}${controlLine}`);
  await save();
}

async function stopBackground(sessionId: string): Promise<void> {
  const task = background.get(sessionId);
  task?.controller.abort();
  await task?.operation;
}

async function completeAfterInputFile(session: Session, path: string, controller: AbortController): Promise<void> {
  try {
    // The owning journey bounds each lifecycle and aborts this wait on teardown.
    while (!controller.signal.aborted && !await Bun.file(path).exists()) {
      await Bun.sleep(25);
    }
    if (controller.signal.aborted) return;
    const input = await Bun.file(path).text();
    finish(session, `Integration input: ${input}`);
    await save();
  } finally {
    if (waiting.get(session.id) === controller) waiting.delete(session.id);
  }
}

async function dispatch(frame: JsonRpcMessage): Promise<void> {
  if (frame.id !== undefined && !frame.method && userQuestions.has(frame.id)) {
    const session = userQuestions.get(frame.id)!;
    userQuestions.delete(frame.id);
    if (frame.error) {
      event(session, "session.error", { errorType: "protocol", message: frame.error.message });
      idle(session, { aborted: true });
    } else if (!await handleProjectInput(session)) {
      finish(session, `User answered: ${JSON.stringify(frame.result)}`);
    }
    await save();
    return;
  }
  if (frame.id === undefined || !frame.method) return;
  const params = frame.params && typeof frame.params === "object" ? frame.params as Record<string, unknown> : {};
  const session = typeof params["sessionId"] === "string" ? await loadSession(params["sessionId"]) : undefined;
  let result: unknown;
  switch (frame.method) {
    case "connect":
    case "ping":
      result = { protocolVersion: 4, version: "1.0.113", timestamp: Date.now() };
      break;
    case "status.get":
      result = { version: "1.0.113", protocolVersion: 4 };
      break;
    case "auth.getStatus":
      result = { isAuthenticated: true, authType: "user", login: "e2e" };
      break;
    case "tools.list":
      result = { tools: [{ name: "bash", description: "Run a command" }, { name: "view", description: "Read a file" }] };
      break;
    case "session.tools.initializeAndValidate":
      result = {};
      break;
    case "session.tools.getCurrentMetadata":
      result = { tools: session?.offered ?? null };
      break;
    case "models.list":
      result = { models: [{ id: "e2e-copilot-model", name: "E2E Copilot", capabilities: {
        supports: { vision: true, reasoningEffort: false }, limits: { max_prompt_tokens: 32_000 },
      } }] };
      break;
    case "account.getQuota":
      result = {
        quotaSnapshots: {
          premium_interactions: {
            isUnlimitedEntitlement: false,
            entitlementRequests: 200,
            usedRequests: 70,
            remainingPercentage: 65,
            overage: 0,
            overageAllowedWithExhaustedQuota: false,
            resetDate: new Date(Date.now() + 86_400_000 * 10).toISOString(),
          },
          chat: {
            isUnlimitedEntitlement: true,
            entitlementRequests: -1,
            usedRequests: 0,
            remainingPercentage: 100,
            overage: 0,
            overageAllowedWithExhaustedQuota: false,
          },
          code_review: {
            isUnlimitedEntitlement: false,
            entitlementRequests: 100,
            usedRequests: 20,
            remainingPercentage: 80,
            overage: 0,
            overageAllowedWithExhaustedQuota: false,
            resetDate: new Date(Date.now() + 86_400_000 * 10).toISOString(),
          },
        },
      };
      break;
    case "session.create": {
      const id = String(params["sessionId"] ?? crypto.randomUUID());
      const tools = params["tools"] as { definitions?: Session["tools"]; availableTools?: string[]; excludedTools?: string[] } | undefined;
      const enabled = (id: string) => (!tools?.availableTools || tools.availableTools.includes(id)
        || tools.availableTools.includes(`${id.split(":")[0]}:*`)) && !tools?.excludedTools?.includes(id);
      const servers = (params["mcp"] as { servers?: Record<string, { tools: string[] }> } | undefined)?.servers;
      const offered = [
        ...["bash", "view"].filter(name => enabled(`builtin:${name}`)).map(name => ({ name })),
        ...(tools?.definitions ?? []).filter(tool => enabled(`custom:${tool.name}`)).map(({ name }) => ({ name })),
        ...Object.entries(servers ?? {}).flatMap(([server, config]) => config.tools.map(tool =>
          ({ name: `${server}-${tool}`, mcpServerName: server, mcpToolName: tool })).filter(entry => enabled(`mcp:${entry.name}`))),
      ];
      const systemMessage = params["systemMessage"] as { content?: unknown } | undefined;
      sessions.set(id, {
        id, directory: String(params["workingDirectory"] ?? process.cwd()),
        model: String(params["model"] ?? "e2e-copilot-model"),
        tools: tools?.definitions ?? [], offered,
        mcpServerKeys: extractMcpServerKeys(params),
        skillRoots: (params["skills"] as { directories?: string[] } | undefined)?.directories,
        systemMessageContent: typeof systemMessage?.content === "string" ? systemMessage.content : undefined,
        metadata: {}, processing: false, prompt: "", events: [], usage: {},
      });
      event(sessions.get(id)!, "session.start", {});
      await save();
      result = { sessionId: id, capabilities: {} };
      break;
    }
    case "session.resume": {
      if (!session) throw new Error("Copilot session unavailable.");
      if (session.prompt.includes("[delayed-inventory]") && !recovering.has(session.id)) {
        // Copilot can reject the same page repeatedly while evicting cold history.
        recovering.set(session.id, { remainingReadFailures: 3, inventory: Promise.withResolvers<void>() });
      }
      const tools = params["tools"] as { definitions?: Session["tools"] } | undefined;
      const systemMessage = params["systemMessage"] as { content?: unknown } | undefined;
      session.tools = tools?.definitions ?? session.tools;
      session.mcpServerKeys = extractMcpServerKeys(params);
      session.skillRoots = (params["skills"] as { directories?: string[] } | undefined)?.directories;
      session.systemMessageContent = typeof systemMessage?.content === "string" ? systemMessage.content : undefined;
      await save();
      result = { sessionId: session.id, capabilities: {} };
      break;
    }
    case "sessions.fork": {
      const sourceId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const source = await loadSession(sourceId);
      if (!source) throw new Error("Copilot session unavailable.");
      const forkedId = crypto.randomUUID();
      const forked: Session = {
        ...structuredClone(source),
        id: forkedId,
        processing: false,
        prompt: "",
        metadata: {
          ...source.metadata,
          ...(typeof params["name"] === "string" ? { summary: params["name"] } : {}),
        },
      };
      sessions.set(forkedId, forked);
      await Bun.write(sessionPath(forkedId), JSON.stringify(forked));
      result = { sessionId: forkedId };
      break;
    }
    case "session.list": {
      const all = await loadAllSessions();
      const filter = params["filter"] && typeof params["filter"] === "object"
        ? params["filter"] as Record<string, unknown>
        : undefined;
      const filterCwd = typeof filter?.["cwd"] === "string" ? filter["cwd"] : undefined;
      result = {
        sessions: all
          .filter((entry) => !filterCwd || entry.directory === filterCwd)
          .map(sessionMetadata),
      };
      break;
    }
    case "sessions.getClientMetadata": {
      const ids = Array.isArray(params["sessionIds"]) ? params["sessionIds"] : [];
      const keys = Array.isArray(params["keys"]) ? params["keys"] : [];
      const entries = [];
      for (const rawId of ids) {
        if (typeof rawId !== "string") continue;
        const found = await loadSession(rawId);
        if (!found) {
          entries.push({ sessionId: rawId, status: "not_found", metadata: {} });
          continue;
        }
        const filtered: Record<string, string> = {};
        for (const key of keys) {
          if (typeof key === "string" && typeof found.metadata[key] === "string") {
            filtered[key] = found.metadata[key]!;
          }
        }
        entries.push({ sessionId: rawId, status: "ok", metadata: filtered });
      }
      result = entries;
      break;
    }
    case "sessions.readPersistedEvents": {
      if (!session) throw new Error("Persisted session not found.");
      result = pageEvents(session.events, params);
      break;
    }
    case "session.getMetadata":
      result = { session: session ? sessionMetadata(session) : null };
      break;
    case "session.metadata.getClientMetadata":
      result = session!.metadata;
      break;
    case "session.metadata.updateClientMetadata":
      Object.assign(session!.metadata, params["set"]);
      await save();
      result = {};
      break;
    case "session.model.getCurrent":
      result = { modelId: session!.model };
      break;
    case "session.model.switchTo":
      session!.model = String(params["modelId"]);
      await save();
      result = {};
      break;
    case "session.metadata.isProcessing":
      result = { processing: session!.processing };
      break;
    case "session.usage.getMetrics":
      result = {
        sessionStartTime: session!.events[0]!["timestamp"],
        modelMetrics: Object.fromEntries(Object.entries(session!.usage).map(([model, usage]) => [
          model, { usage, requests: { count: usage.outputTokens / 50, cost: 0 } },
        ])),
        totalApiDurationMs: 0, totalUserRequests: 0, totalPremiumRequestCost: 0,
        lastCallInputTokens: 100, lastCallOutputTokens: 50,
        codeChanges: { filesModified: [], filesModifiedCount: 0, linesAdded: 0, linesRemoved: 0 },
      };
      break;
    case "session.quota.get":
    case "session.quota.refresh":
      result = {
        snapshots: {},
        providerQuotas: [
          {
            acquisitionStatus: "succeeded",
            accessState: "allowed",
            capacityState: "available",
            quotaId: "premium_interactions",
            unit: "ai_credits",
            quantityKind: "authoritative_budget",
            budgetMetadata: {
              consumed: 70,
              entitlement: 200,
              overage: 0,
              remainingPercentage: 65,
              resetAtEpochMs: Date.now() + 86_400_000 * 10,
              tokenBasedBilling: true,
              unlimited: false,
              overageAllowedWhenExhausted: false,
              usageAllowedWhenExhausted: false,
            },
          },
          ...["chat", "completions"].map((quotaId) => ({
            acquisitionStatus: "succeeded",
            accessState: "allowed",
            capacityState: "unlimited",
            quotaId,
            unit: "ai_credits",
            quantityKind: "authoritative_budget",
            budgetMetadata: {
              consumed: 0,
              entitlement: 0,
              overage: 0,
              remainingPercentage: 100,
              resetAtEpochMs: Date.now() + 86_400_000 * 10,
              tokenBasedBilling: true,
              unlimited: true,
              overageAllowedWhenExhausted: false,
              usageAllowedWhenExhausted: true,
            },
          })),
          {
            acquisitionStatus: "succeeded",
            accessState: "allowed",
            capacityState: "available",
            quotaId: "code_review",
            unit: "ai_credits",
            quantityKind: "authoritative_budget",
            budgetMetadata: {
              consumed: 20,
              entitlement: 100,
              overage: 0,
              remainingPercentage: 80,
              resetAtEpochMs: Date.now() + 86_400_000 * 10,
              tokenBasedBilling: true,
              unlimited: false,
              overageAllowedWhenExhausted: false,
              usageAllowedWhenExhausted: false,
            },
          },
        ],
        isFreeUser: false,
        isTbbUser: true,
        planTier: "pro",
        premiumRequestsBillable: true,
        modelCostColumnVisible: false,
        delegateAvailable: false,
        freeSignupEligible: false,
      };
      break;
    case "session.tasks.list":
      result = { tasks: (session!.children ?? []).map((child) => ({
        ...child, type: "agent", agentType: "explore", model: session!.model,
      })) };
      break;
    case "session.tasks.cancel": {
      const child = session!.children?.find((entry) => entry.id === params["id"]);
      if (child) child.status = "cancelled";
      result = {};
      break;
    }
    case "session.tasks.refresh": {
      const recovery = recovering.get(session!.id);
      if (recovery) {
        void recovery.inventory.promise.then(() => write({ id: frame.id, result: {} }));
        return;
      }
      result = {};
      break;
    }
    case "session.eventLog.registerInterest":
    case "session.options.update":
      result = {};
      break;
    case "session.eventLog.read": {
      const agentIds = Array.isArray(params["agentIds"]) ? params["agentIds"] : undefined;
      const recovery = recovering.get(session!.id);
      const recoveringParent = recovery && params["agentScope"] === "primary";
      if (recoveringParent && recovery.remainingReadFailures > 0 && params["cursor"]) {
        recovery.remainingReadFailures--;
        write({ id: frame.id, error: { code: -32603, message: "History read failed" } });
        return;
      }
      const types = Array.isArray(params["types"]) ? params["types"] : undefined;
      const events = session!.events.filter((entry) =>
        (!types || types.includes(entry["type"]))
        && (agentIds ? agentIds.includes(entry["agentId"]) : params["agentScope"] === "primary" ? !entry["agentId"] : true));
      result = pageEvents(events, recoveringParent ? { ...params, max: 2 } : params);
      break;
    }
    case "session.send":
      recovering.get(session!.id)?.inventory.resolve();
      recovering.delete(session!.id);
      await sendInput(session, params, frame.id);
      return;
    case "session.tools.handlePendingToolCall":
      await toolResult(params);
      await save();
      result = { success: true };
      break;
    case "session.abort":
      await stopBackground(session!.id);
      waiting.get(session!.id)?.abort();
      idle(session!, { aborted: true });
      result = {};
      break;
    case "session.detach":
      await stopBackground(session!.id);
      await save();
      result = { success: true };
      break;
    case "session.delete":
      await stopBackground(session!.id);
      waiting.get(session!.id)?.abort();
      for (const [id, request] of pending) {
        if (request.session !== session) continue;
        clearTimeout(request.timer);
        pending.delete(id);
      }
      await Bun.file(sessionPath(session!.id)).delete();
      sessions.delete(session!.id);
      await save();
      result = { success: true };
      break;
    case "runtime.shutdown":
      await Promise.all([...background.keys()].map(stopBackground));
      await save();
      // The SDK closes stdin after it receives the shutdown response.
      write({ id: frame.id, result: {} });
      return;
    default:
      write({ id: frame.id, error: { code: -32601, message: `Unsupported native fixture method ${frame.method}` } });
      return;
  }
  write({ id: frame.id, result });
}

let buffer = Buffer.alloc(0);
let processing = Promise.resolve();
process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const boundary = buffer.indexOf("\r\n\r\n");
    if (boundary < 0) break;
    const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, boundary).toString())?.[1]);
    if (!Number.isInteger(length) || length < 1 || length > MAX_FRAME_BYTES) throw new Error("Invalid Copilot frame length.");
    if (buffer.length < boundary + 4 + length) break;
    const frame = parseJsonRpcMessage(JSON.parse(buffer.subarray(boundary + 4, boundary + 4 + length).toString()));
    buffer = buffer.subarray(boundary + 4 + length);
    processing = processing.then(() => dispatch(frame)).catch((error: unknown) => {
      console.error(String(error));
      if (frame.id !== undefined) write({ id: frame.id, error: { code: -32603, message: String(error) } });
    });
  }
});
process.stdin.on("close", () => {
  for (const task of background.values()) task.controller.abort();
  for (const controller of waiting.values()) controller.abort();
  waiting.clear();
  for (const request of pending.values()) clearTimeout(request.timer);
  pending.clear();
});
