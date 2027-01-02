/**
 * Execution-owned read-only inspection tool (`clanky_inspect_automation_run`) for
 * interactive chats continuing from an automation run (`agentProfile.automationRunId`).
 *
 * Strictly scoped to the chat's own linked `automationRunId` so the agent can explore
 * run inputs, step inputs/outputs/definitions, logs, agent step transcripts, and frozen
 * automation package files on demand without bloating system instructions.
 */

import { z } from "zod";
import type { ControlToolDefinition } from "@/contracts/schemas/control";
import type { AutomationRun } from "@/shared/automation";
import type { AutomationStep, AutomationStepRun } from "@/shared/automation-workflow";
import type { Chat } from "@/shared/chat";
import type { ConversationLogEntry } from "@/shared/conversation";
import { loadAutomationRun, loadAutomationRunFiles } from "../persistence/automations";
import { loadChat, loadChatMetadata } from "../persistence/chats";
import { DomainError, isDomainError } from "../domain/domain-error";
import { formatToolValidationError } from "./control-tool-contracts";

export const AUTOMATION_RUN_INSPECT_TOOL_NAME = "clanky_inspect_automation_run";

const DEFAULT_MAX_CHARS = 24_000;
const HARD_MAX_CHARS = 60_000;
const DEFAULT_ENTRY_LIMIT = 50;

export const AutomationRunInspectInputSchema = z.object({
  view: z.enum(["overview", "inputs", "step", "logs", "step_messages", "step_tool_calls", "files"]).describe(
    "What part of the linked automation run to inspect: "
    + "'overview' (run metadata, input summary, step index), "
    + "'inputs' (full run inputs JSON), "
    + "'step' (specific step's input, output, error, definition, or logs), "
    + "'logs' (run or step stdout/stderr/event logs), "
    + "'step_messages' (conversation messages from an agent step's chat), "
    + "'step_tool_calls' (paginated list of tool calls from an agent step's chat, or one tool call's full input/output via toolCallId), "
    + "or 'files' (list or read files from the run's frozen automation package snapshot, including step prompts and scripts).",
  ),
  step: z.string().trim().min(1).max(500).optional().describe(
    "Step key (e.g. 'assess:analysis' or 'scope') or step ID. Required for 'step', 'step_messages', and 'step_tool_calls'; optional filter for 'logs'.",
  ),
  field: z.enum(["all", "input", "output", "definition", "logs"]).optional().describe(
    "When view is 'step', narrow to 'input', 'output', 'definition' (including full step prompt), 'logs', or 'all' (default). "
    + "When view is 'step_tool_calls' with toolCallId, narrow to 'input', 'output', or 'all' (default).",
  ),
  toolCallId: z.string().trim().min(1).max(500).optional().describe(
    "When view is 'step_tool_calls', omit to list paginated tool calls (with IDs and payload sizes) or pass a tool call ID to read its input/output.",
  ),
  filePath: z.string().trim().min(1).max(2048).optional().describe(
    "When view is 'files', omit to list all snapshot files or supply a relative path (e.g. 'automation.json' or 'analyst.md') to read its content.",
  ),
  offset: z.number().int().min(0).optional().describe(
    "0-based character offset (for 'inputs', 'step' text/JSON slices, 'step_tool_calls' with toolCallId, and 'files') "
    + "or 0-based entry offset (for 'logs', 'step_messages', and 'step_tool_calls' listing). Defaults to 0.",
  ),
  charOffset: z.number().int().min(0).optional().describe(
    "0-based character offset within the entry at 'offset' when continuing an oversized log entry or step message (default 0).",
  ),
  limit: z.number().int().min(1).max(200).optional().describe(
    "Maximum entries to return for 'logs', 'step_messages', or 'step_tool_calls' listing (default 50, max 200).",
  ),
  maxChars: z.number().int().min(256).max(HARD_MAX_CHARS).optional().describe(
    `Maximum characters of text/JSON content to return in one call (default ${DEFAULT_MAX_CHARS}, max ${HARD_MAX_CHARS}).`,
  ),
}).strict();

const { $schema: _schema, ...inspectInputJsonSchema } = z.toJSONSchema(
  AutomationRunInspectInputSchema,
  { io: "input" },
);

export const AUTOMATION_RUN_INSPECT_TOOL_DEFINITION: ControlToolDefinition = {
  name: AUTOMATION_RUN_INSPECT_TOOL_NAME,
  description:
    "Inspect the linked automation run on demand: overview, run inputs, any step's full input/output/definition/prompt/logs, "
    + "agent step conversation transcripts and tool calls (inputs/outputs), or files from the run's frozen automation package snapshot. "
    + "Read-only and scoped strictly to this chat's linked automation run.",
  inputSchema: inspectInputJsonSchema,
};

interface TextSlice {
  content: string;
  totalChars: number;
  offset: number;
  returnedChars: number;
  nextOffset: number | null;
  eof: boolean;
}

function sliceText(text: string, offset = 0, maxChars = DEFAULT_MAX_CHARS): TextSlice {
  const safeOffset = Math.min(Math.max(0, offset), text.length);
  const clampedMax = Math.min(Math.max(256, maxChars), HARD_MAX_CHARS);
  const content = text.slice(safeOffset, safeOffset + clampedMax);
  const end = safeOffset + content.length;
  const eof = end >= text.length;
  return {
    content,
    totalChars: text.length,
    offset: safeOffset,
    returnedChars: content.length,
    nextOffset: eof ? null : end,
    eof,
  };
}

function serializedSize(value: unknown): number {
  if (value === undefined) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function matchesStepLog(entry: ConversationLogEntry, stepKey: string, stepId?: string): boolean {
  const key = entry.details?.["stepKey"];
  if (typeof key !== "string") return false;
  if (key === stepKey || key === `${stepKey}:contextModule`) return true;
  if (stepId && (key === stepId || key === `${stepId}:contextModule` || key.startsWith(`${stepId}:`))) {
    return true;
  }
  return false;
}

function mergeDeduplicatedLogs(
  primary: readonly ConversationLogEntry[],
  secondary: readonly ConversationLogEntry[],
): ConversationLogEntry[] {
  if (secondary.length === 0) return [...primary];
  if (primary.length === 0) {
    const seen = new Set<string>();
    return secondary.filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
  }
  const seen = new Set<string>();
  const combined: Array<{ entry: ConversationLogEntry; order: number }> = [];
  for (const entry of primary) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    combined.push({ entry, order: combined.length });
  }
  for (const entry of secondary) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    combined.push({ entry, order: combined.length });
  }
  combined.sort((a, b) => a.entry.timestamp.localeCompare(b.entry.timestamp) || a.order - b.order);
  return combined.map((item) => item.entry);
}

async function loadStepChatsById(run: AutomationRun): Promise<Map<string, Chat | null>> {
  const chatIds = [...new Set(
    run.trace.steps
      .map((row) => row.chatId)
      .filter((chatId): chatId is string => Boolean(chatId)),
  )];
  const entries = await Promise.all(
    chatIds.map(async (chatId) => [chatId, await loadChat(chatId)] as const),
  );
  return new Map(entries);
}

function collectLogsForStep(
  run: AutomationRun,
  row: AutomationStepRun,
  stepChat: Chat | null | undefined,
): ConversationLogEntry[] {
  const runStepLogs = run.logs.filter((entry) => matchesStepLog(entry, row.key));
  const chatLogs = stepChat?.state.logs ?? [];
  return mergeDeduplicatedLogs(runStepLogs, chatLogs);
}

/**
 * Resolve logs for every step in an automation run, combining step-keyed run logs
 * with logs from each agent step's persisted chat (deduplicated by log ID).
 */
export async function loadRunStepLogsByKey(
  run: AutomationRun,
): Promise<Map<string, ConversationLogEntry[]>> {
  const stepChats = await loadStepChatsById(run);
  const result = new Map<string, ConversationLogEntry[]>();
  for (const row of run.trace.steps) {
    const stepChat = row.chatId ? stepChats.get(row.chatId) : undefined;
    result.set(row.key, collectLogsForStep(run, row, stepChat));
  }
  return result;
}

function resolveStepRow(
  run: AutomationRun,
  selector: string,
): { row: AutomationStepRun; definition?: AutomationStep } | { error: string; matchingKeys?: string[] } {
  const exact = run.trace.steps.find((row) => row.key === selector);
  if (exact) {
    const definition = run.configSnapshot.definition.steps.find((step) => step.id === exact.stepId);
    return { row: exact, definition };
  }
  const byStepId = run.trace.steps.filter((row) => row.stepId === selector);
  if (byStepId.length === 1) {
    const row = byStepId[0]!;
    const definition = run.configSnapshot.definition.steps.find((step) => step.id === row.stepId);
    return { row, definition };
  }
  if (byStepId.length > 1) {
    return {
      error: `Multiple fanned-out step instances match "${selector}". Pass one of the exact step keys.`,
      matchingKeys: byStepId.map((row) => row.key),
    };
  }
  return {
    error: `Unknown step "${selector}" in run ${run.id}.`,
    matchingKeys: run.trace.steps.map((row) => row.key),
  };
}

function formatLogsPage(
  logs: readonly ConversationLogEntry[],
  offset: number,
  charOffset: number,
  limit: number,
  maxChars: number,
) {
  const total = logs.length;
  const start = Math.min(offset, total);
  const clampedMax = Math.min(Math.max(256, maxChars), HARD_MAX_CHARS);
  const items: Array<{
    index: number;
    timestamp: string;
    level: ConversationLogEntry["level"];
    stream?: string;
    stepKey?: string;
    message: string;
    charOffset?: number;
    totalChars?: number;
    nextCharOffset?: number | null;
    truncated?: boolean;
  }> = [];
  let usedChars = 0;
  let index = start;
  let nextCharOffset: number | null = null;
  for (; index < total && items.length < limit; index++) {
    const entry = logs[index]!;
    const msg = entry.message;
    const isFirst = items.length === 0;
    const startChar = isFirst ? Math.min(Math.max(0, charOffset), msg.length) : 0;
    const remaining = clampedMax - usedChars;
    if (remaining <= 0 && !isFirst) break;

    if (isFirst) {
      const slice = msg.slice(startChar, startChar + clampedMax);
      const endChar = startChar + slice.length;
      const hasMoreChars = endChar < msg.length;
      usedChars += slice.length + 64;
      items.push({
        index,
        timestamp: entry.timestamp,
        level: entry.level,
        ...(typeof entry.details?.["stream"] === "string" ? { stream: entry.details["stream"] } : {}),
        ...(typeof entry.details?.["stepKey"] === "string" ? { stepKey: entry.details["stepKey"] } : {}),
        message: slice,
        ...(startChar > 0 || hasMoreChars
          ? {
              charOffset: startChar,
              totalChars: msg.length,
              nextCharOffset: hasMoreChars ? endChar : null,
            }
          : {}),
        ...(hasMoreChars ? { truncated: true } : {}),
      });
      if (hasMoreChars) {
        nextCharOffset = endChar;
        break;
      }
      continue;
    }

    if (msg.length > remaining) break;
    usedChars += msg.length + 64;
    items.push({
      index,
      timestamp: entry.timestamp,
      level: entry.level,
      ...(typeof entry.details?.["stream"] === "string" ? { stream: entry.details["stream"] } : {}),
      ...(typeof entry.details?.["stepKey"] === "string" ? { stepKey: entry.details["stepKey"] } : {}),
      message: msg,
    });
  }
  const eof = nextCharOffset === null && index >= total;
  return {
    totalLogs: total,
    offset: start,
    ...(charOffset > 0 ? { charOffset } : {}),
    returnedCount: items.length,
    nextOffset: eof ? null : index,
    nextCharOffset: eof ? null : (nextCharOffset ?? 0),
    eof,
    logs: items,
  };
}

export async function isAutomationRunFollowUpChatId(chatId: string | undefined): Promise<boolean> {
  if (!chatId) return false;
  const chat = await loadChatMetadata(chatId);
  return Boolean(chat?.config.agentProfile?.automationRunId);
}

export async function executeAutomationRunInspect(
  chatId: string | undefined,
  rawInput: unknown,
): Promise<unknown> {
  if (!chatId) {
    throw new DomainError("control_tool_unavailable", "Chat context is unavailable.");
  }
  const chat = await loadChatMetadata(chatId);
  const runId = chat?.config.agentProfile?.automationRunId;
  if (!runId) {
    throw new DomainError(
      "control_tool_unavailable",
      `${AUTOMATION_RUN_INSPECT_TOOL_NAME} is only available inside an automation run follow-up chat.`,
    );
  }
  let parsed: z.infer<typeof AutomationRunInspectInputSchema>;
  try {
    parsed = AutomationRunInspectInputSchema.parse(rawInput);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return {
        ok: false,
        code: "invalid_arguments",
        message: formatToolValidationError(error, AutomationRunInspectInputSchema),
        completion: "not_executed",
      };
    }
    throw error;
  }

  try {
    const run = await loadAutomationRun(runId);
    if (!run) {
      return {
        ok: false,
        code: "run_not_found",
        message: `Automation run ${runId} is no longer available.`,
      };
    }
    const workspaceId = chat.config.source?.kind === "workspace"
      ? chat.config.source.workspaceId
      : chat.config.workspaceId;
    if (workspaceId && run.configSnapshot.workspaceId !== workspaceId) {
      throw new DomainError("control_tool_unavailable", "The linked automation run belongs to a different workspace.");
    }

    const offset = parsed.offset ?? 0;
    const charOffset = parsed.charOffset ?? 0;
    const limit = parsed.limit ?? DEFAULT_ENTRY_LIMIT;
    const maxChars = parsed.maxChars ?? DEFAULT_MAX_CHARS;
    const defById = new Map(run.configSnapshot.definition.steps.map((step) => [step.id, step]));

    switch (parsed.view) {
      case "overview": {
        const inputsJson = JSON.stringify(run.trace.inputs, null, 2);
        const stepChats = await loadStepChatsById(run);
        const steps = run.trace.steps.map((row) => {
          const def = defById.get(row.stepId);
          const payload = row.output ?? row.submitted;
          const stepChat = row.chatId ? stepChats.get(row.chatId) : undefined;
          const logCount = collectLogsForStep(run, row, stepChat).length;
          return {
            key: row.key,
            stepId: row.stepId,
            name: row.name,
            kind: def?.kind ?? (row.chatId ? "agent" : "code"),
            status: row.status,
            ...(def?.dependsOn.length ? { dependsOn: def.dependsOn } : {}),
            ...(row.startedAt ? { startedAt: row.startedAt } : {}),
            ...(row.completedAt ? { completedAt: row.completedAt } : {}),
            ...(row.error ? { error: row.error } : {}),
            hasInput: row.input !== undefined,
            inputChars: serializedSize(row.input),
            hasOutput: payload !== undefined,
            outputChars: serializedSize(payload),
            hasChat: Boolean(row.chatId),
            ...(stepChat ? { toolCallCount: stepChat.state.toolCalls.length } : {}),
            logCount,
            ...(def?.module ? { module: def.module } : {}),
            ...(def?.prompt ? { promptChars: def.prompt.length } : {}),
          };
        });
        return {
          ok: true,
          view: "overview",
          run: {
            id: run.id,
            automationId: run.automationId,
            name: run.configSnapshot.name,
            ...(run.configSnapshot.definition.description ? { description: run.configSnapshot.definition.description } : {}),
            status: run.status,
            trigger: run.trigger,
            directory: run.configSnapshot.directory,
            ...(run.startedAt ? { startedAt: run.startedAt } : {}),
            ...(run.completedAt ? { completedAt: run.completedAt } : {}),
            ...(run.error ? { error: run.error } : {}),
            ...(run.trace.previousRunId ? { previousRunId: run.trace.previousRunId } : {}),
            ...(chat.config.agentProfile?.automationStep ? { focusedStep: chat.config.agentProfile.automationStep } : {}),
          },
          inputs: {
            keys: Object.keys(run.trace.inputs),
            totalChars: inputsJson.length,
          },
          customTools: Object.keys(run.configSnapshot.definition.customTools ?? {}),
          totalLogs: run.logs.length,
          steps,
        };
      }

      case "inputs": {
        const serialized = JSON.stringify(run.trace.inputs, null, 2);
        return {
          ok: true,
          view: "inputs",
          runId: run.id,
          ...sliceText(serialized, offset, maxChars),
        };
      }

      case "step": {
        if (!parsed.step) {
          return {
            ok: false,
            code: "invalid_arguments",
            message: "The 'step' parameter is required when view is 'step'.",
          };
        }
        const resolved = resolveStepRow(run, parsed.step);
        if ("error" in resolved) {
          return {
            ok: false,
            code: "step_not_found",
            message: resolved.error,
            ...(resolved.matchingKeys ? { availableSteps: resolved.matchingKeys } : {}),
          };
        }
        const { row, definition } = resolved;
        const field = parsed.field ?? "all";
        const baseMeta = {
          key: row.key,
          stepId: row.stepId,
          name: row.name,
          kind: definition?.kind ?? (row.chatId ? "agent" : "code"),
          status: row.status,
          ...(row.startedAt ? { startedAt: row.startedAt } : {}),
          ...(row.completedAt ? { completedAt: row.completedAt } : {}),
          ...(row.error ? { error: row.error } : {}),
          ...(row.reusedFrom ? { reusedFrom: row.reusedFrom } : {}),
          hasChat: Boolean(row.chatId),
        };

        if (field === "input") {
          const serialized = row.input === undefined ? "" : JSON.stringify(row.input, null, 2);
          return {
            ok: true,
            view: "step",
            field: "input",
            step: baseMeta,
            hasInput: row.input !== undefined,
            ...sliceText(serialized, offset, maxChars),
          };
        }

        if (field === "output") {
          const payload = row.output ?? row.submitted;
          const serialized = payload === undefined ? "" : JSON.stringify(payload, null, 2);
          return {
            ok: true,
            view: "step",
            field: "output",
            step: baseMeta,
            hasOutput: payload !== undefined,
            ...(row.output !== undefined && row.submitted !== undefined ? { source: "output" } : {}),
            ...sliceText(serialized, offset, maxChars),
          };
        }

        if (field === "definition") {
          const promptText = definition?.prompt ?? "";
          return {
            ok: true,
            view: "step",
            field: "definition",
            step: baseMeta,
            definition: definition
              ? {
                  id: definition.id,
                  name: definition.name,
                  kind: definition.kind,
                  dependsOn: definition.dependsOn,
                  ...(definition.module ? { module: definition.module } : {}),
                  ...(definition.agent ? { agent: definition.agent } : {}),
                  ...(definition.in ? { in: definition.in } : {}),
                  ...(definition.each ? { each: definition.each } : {}),
                  ...(definition.input ? { inputSchema: definition.input } : {}),
                  ...(definition.output ? { outputSchema: definition.output } : {}),
                  ...(definition.tools ? { tools: definition.tools } : {}),
                  ...(definition.contextFiles?.length ? { contextFiles: definition.contextFiles } : {}),
                  ...(definition.skills?.length ? { skills: definition.skills } : {}),
                }
              : null,
            ...(promptText ? { prompt: sliceText(promptText, offset, maxChars) } : {}),
          };
        }

        if (field === "logs") {
          const stepChat = row.chatId ? await loadChat(row.chatId) : null;
          const stepLogs = collectLogsForStep(run, row, stepChat);
          return {
            ok: true,
            view: "step",
            field: "logs",
            step: baseMeta,
            ...formatLogsPage(stepLogs, offset, charOffset, limit, maxChars),
          };
        }

        // field === "all": concise structured snapshot of input + output + definition metadata
        const halfBudget = Math.max(512, Math.floor(maxChars / 2));
        const inputSerialized = row.input === undefined ? undefined : JSON.stringify(row.input, null, 2);
        const payload = row.output ?? row.submitted;
        const outputSerialized = payload === undefined ? undefined : JSON.stringify(payload, null, 2);
        const stepChat = row.chatId ? await loadChat(row.chatId) : null;
        const logCount = collectLogsForStep(run, row, stepChat).length;
        const inputSlice = inputSerialized !== undefined ? sliceText(inputSerialized, offset, halfBudget) : null;
        const outputBudget = Math.max(256, maxChars - (inputSlice?.returnedChars ?? 0));
        const outputSlice = outputSerialized !== undefined ? sliceText(outputSerialized, offset, outputBudget) : null;
        return {
          ok: true,
          view: "step",
          field: "all",
          step: baseMeta,
          definitionSummary: definition
            ? {
                dependsOn: definition.dependsOn,
                ...(definition.module ? { module: definition.module } : {}),
                ...(definition.agent ? { agent: definition.agent } : {}),
                ...(definition.in ? { in: definition.in } : {}),
                ...(definition.prompt ? { promptChars: definition.prompt.length } : {}),
              }
            : null,
          logCount,
          ...(stepChat ? { toolCallCount: stepChat.state.toolCalls.length } : {}),
          input: inputSlice,
          output: outputSlice,
        };
      }

      case "logs": {
        let filtered: ConversationLogEntry[] = run.logs;
        let resolvedStepKey: string | undefined;
        if (parsed.step) {
          const exactRow = run.trace.steps.find((row) => row.key === parsed.step);
          if (exactRow) {
            resolvedStepKey = exactRow.key;
            const stepChat = exactRow.chatId ? await loadChat(exactRow.chatId) : null;
            filtered = collectLogsForStep(run, exactRow, stepChat);
          } else {
            resolvedStepKey = parsed.step;
            const matchingRows = run.trace.steps.filter((row) => row.stepId === parsed.step);
            const runFiltered = run.logs.filter((entry) => matchesStepLog(entry, parsed.step!, parsed.step!));
            if (matchingRows.length > 0) {
              const chatLogs = (await Promise.all(
                matchingRows
                  .map((row) => row.chatId)
                  .filter((chatId): chatId is string => Boolean(chatId))
                  .map((chatId) => loadChat(chatId)),
              )).flatMap((chatDoc) => chatDoc?.state.logs ?? []);
              filtered = mergeDeduplicatedLogs(runFiltered, chatLogs);
            } else {
              filtered = runFiltered;
            }
          }
        }
        return {
          ok: true,
          view: "logs",
          runId: run.id,
          ...(resolvedStepKey ? { step: resolvedStepKey } : {}),
          ...formatLogsPage(filtered, offset, charOffset, limit, maxChars),
        };
      }

      case "step_messages": {
        if (!parsed.step) {
          return {
            ok: false,
            code: "invalid_arguments",
            message: "The 'step' parameter is required when view is 'step_messages'.",
          };
        }
        const resolved = resolveStepRow(run, parsed.step);
        if ("error" in resolved) {
          return {
            ok: false,
            code: "step_not_found",
            message: resolved.error,
            ...(resolved.matchingKeys ? { availableSteps: resolved.matchingKeys } : {}),
          };
        }
        const { row } = resolved;
        if (!row.chatId) {
          return {
            ok: false,
            code: "no_step_chat",
            message: `Step "${row.key}" does not have an agent conversation (it is a code step or has not started). Use view 'step' or 'logs' instead.`,
          };
        }
        const stepChat = await loadChat(row.chatId);
        if (!stepChat) {
          return {
            ok: false,
            code: "step_chat_not_found",
            message: `The conversation transcript for step "${row.key}" is no longer available.`,
          };
        }
        const allMessages = stepChat.state.messages;
        const start = Math.min(offset, allMessages.length);
        const clampedMax = Math.min(Math.max(256, maxChars), HARD_MAX_CHARS);
        const items: Array<{
          index: number;
          role: string;
          timestamp: string;
          content: string;
          charOffset?: number;
          totalChars?: number;
          nextCharOffset?: number | null;
          truncated?: boolean;
        }> = [];
        let usedChars = 0;
        let idx = start;
        let nextCharOffset: number | null = null;
        for (; idx < allMessages.length && items.length < limit; idx++) {
          const msg = allMessages[idx]!;
          const isFirst = items.length === 0;
          const startChar = isFirst ? Math.min(Math.max(0, charOffset), msg.content.length) : 0;
          const remaining = clampedMax - usedChars;
          if (remaining <= 0 && !isFirst) break;

          if (isFirst) {
            const slice = msg.content.slice(startChar, startChar + clampedMax);
            const endChar = startChar + slice.length;
            const hasMoreChars = endChar < msg.content.length;
            usedChars += slice.length + 64;
            items.push({
              index: idx,
              role: msg.role,
              timestamp: msg.timestamp,
              content: slice,
              ...(startChar > 0 || hasMoreChars
                ? {
                    charOffset: startChar,
                    totalChars: msg.content.length,
                    nextCharOffset: hasMoreChars ? endChar : null,
                  }
                : {}),
              ...(hasMoreChars ? { truncated: true } : {}),
            });
            if (hasMoreChars) {
              nextCharOffset = endChar;
              break;
            }
            continue;
          }

          if (msg.content.length > remaining) break;
          usedChars += msg.content.length + 64;
          items.push({
            index: idx,
            role: msg.role,
            timestamp: msg.timestamp,
            content: msg.content,
          });
        }
        const eof = nextCharOffset === null && idx >= allMessages.length;
        return {
          ok: true,
          view: "step_messages",
          step: { key: row.key, stepId: row.stepId, name: row.name, status: row.status },
          totalMessages: allMessages.length,
          totalToolCalls: stepChat.state.toolCalls.length,
          offset: start,
          ...(charOffset > 0 ? { charOffset } : {}),
          returnedCount: items.length,
          nextOffset: eof ? null : idx,
          nextCharOffset: eof ? null : (nextCharOffset ?? 0),
          eof,
          messages: items,
          ...(start === 0 && charOffset === 0 && stepChat.state.toolCalls.length > 0
            ? {
                toolCallsSummary: stepChat.state.toolCalls.slice(0, 50).map((tc) => ({
                  id: tc.id,
                  name: tc.name,
                  status: tc.status,
                })),
                ...(stepChat.state.toolCalls.length > 50 ? { hasMoreToolCalls: true } : {}),
              }
            : {}),
        };
      }

      case "step_tool_calls": {
        if (!parsed.step) {
          return {
            ok: false,
            code: "invalid_arguments",
            message: "The 'step' parameter is required when view is 'step_tool_calls'.",
          };
        }
        const resolved = resolveStepRow(run, parsed.step);
        if ("error" in resolved) {
          return {
            ok: false,
            code: "step_not_found",
            message: resolved.error,
            ...(resolved.matchingKeys ? { availableSteps: resolved.matchingKeys } : {}),
          };
        }
        const { row } = resolved;
        if (!row.chatId) {
          return {
            ok: false,
            code: "no_step_chat",
            message: `Step "${row.key}" does not have an agent conversation (it is a code step or has not started). Use view 'step' or 'logs' instead.`,
          };
        }
        const stepChat = await loadChat(row.chatId);
        if (!stepChat) {
          return {
            ok: false,
            code: "step_chat_not_found",
            message: `The conversation transcript for step "${row.key}" is no longer available.`,
          };
        }
        const allToolCalls = stepChat.state.toolCalls;
        const stepMeta = { key: row.key, stepId: row.stepId, name: row.name, status: row.status };

        if (parsed.toolCallId) {
          const tc = allToolCalls.find((item) => item.id === parsed.toolCallId);
          if (!tc) {
            return {
              ok: false,
              code: "tool_call_not_found",
              message: `Tool call "${parsed.toolCallId}" was not found in step "${row.key}".`,
            };
          }
          const field = parsed.field ?? "all";
          if (field !== "all" && field !== "input" && field !== "output") {
            return {
              ok: false,
              code: "invalid_arguments",
              message: "When view is 'step_tool_calls' with toolCallId, 'field' must be 'all', 'input', or 'output'.",
            };
          }
          const toolMeta = {
            id: tc.id,
            name: tc.name,
            status: tc.status,
            timestamp: tc.timestamp,
            ...(tc.completedAt ? { completedAt: tc.completedAt } : {}),
          };
          if (field === "input") {
            const serialized = tc.input === undefined ? "" : JSON.stringify(tc.input, null, 2);
            return {
              ok: true,
              view: "step_tool_calls",
              field: "input",
              step: stepMeta,
              toolCall: toolMeta,
              hasInput: tc.input !== undefined,
              ...sliceText(serialized, offset, maxChars),
            };
          }
          if (field === "output") {
            const serialized = tc.output === undefined ? "" : JSON.stringify(tc.output, null, 2);
            return {
              ok: true,
              view: "step_tool_calls",
              field: "output",
              step: stepMeta,
              toolCall: toolMeta,
              hasOutput: tc.output !== undefined,
              ...sliceText(serialized, offset, maxChars),
            };
          }
          const halfBudget = Math.max(512, Math.floor(maxChars / 2));
          const inputSerialized = tc.input === undefined ? undefined : JSON.stringify(tc.input, null, 2);
          const outputSerialized = tc.output === undefined ? undefined : JSON.stringify(tc.output, null, 2);
          const inputSlice = inputSerialized !== undefined ? sliceText(inputSerialized, offset, halfBudget) : null;
          const outputBudget = Math.max(256, maxChars - (inputSlice?.returnedChars ?? 0));
          const outputSlice = outputSerialized !== undefined ? sliceText(outputSerialized, offset, outputBudget) : null;
          return {
            ok: true,
            view: "step_tool_calls",
            field: "all",
            step: stepMeta,
            toolCall: toolMeta,
            input: inputSlice,
            output: outputSlice,
          };
        }

        const start = Math.min(offset, allToolCalls.length);
        const clampedMax = Math.min(Math.max(256, maxChars), HARD_MAX_CHARS);
        const items: Array<{
          index: number;
          id: string;
          name: string;
          status: string;
          timestamp: string;
          completedAt?: string;
          hasInput: boolean;
          inputChars: number;
          hasOutput: boolean;
          outputChars: number;
        }> = [];
        let usedChars = 0;
        let idx = start;
        for (; idx < allToolCalls.length && items.length < limit; idx++) {
          const tc = allToolCalls[idx]!;
          const item = {
            index: idx,
            id: tc.id,
            name: tc.name,
            status: tc.status,
            timestamp: tc.timestamp,
            ...(tc.completedAt ? { completedAt: tc.completedAt } : {}),
            hasInput: tc.input !== undefined,
            inputChars: serializedSize(tc.input),
            hasOutput: tc.output !== undefined,
            outputChars: serializedSize(tc.output),
          };
          const estimatedSize = JSON.stringify(item).length + 4;
          if (items.length > 0 && usedChars + estimatedSize > clampedMax) break;
          usedChars += estimatedSize;
          items.push(item);
        }
        const eof = idx >= allToolCalls.length;
        return {
          ok: true,
          view: "step_tool_calls",
          step: stepMeta,
          totalToolCalls: allToolCalls.length,
          offset: start,
          returnedCount: items.length,
          nextOffset: eof ? null : idx,
          eof,
          toolCalls: items,
        };
      }

      case "files": {
        const files = await loadAutomationRunFiles(run.id);
        const fileEntries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
        if (!parsed.filePath) {
          return {
            ok: true,
            view: "files",
            runId: run.id,
            files: fileEntries.map(([path, content]) => ({ path, chars: content.length })),
          };
        }
        const normalized = parsed.filePath.replace(/^\.\//, "");
        if (!Object.hasOwn(files, normalized)) {
          return {
            ok: false,
            code: "file_not_found",
            message: `File "${normalized}" was not found in this run's automation package snapshot.`,
            availableFiles: fileEntries.map(([path]) => path),
          };
        }
        return {
          ok: true,
          view: "files",
          runId: run.id,
          filePath: normalized,
          ...sliceText(files[normalized]!, offset, maxChars),
        };
      }
    }
  } catch (error) {
    if (isDomainError(error)) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        completion: "not_executed",
      };
    }
    throw error;
  }
}
