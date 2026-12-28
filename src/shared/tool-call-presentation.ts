import type { ToolCallRecord } from "./tool-call";
import { isHtmlToolName } from "./html-render";

export const TOOL_CALL_KINDS = [
  "view",
  "view_image",
  "edit",
  "glob",
  "rg",
  "apply_patch",
  "bash",
  "read_bash",
  "write_bash",
  "background_task",
  "sql",
  "github_mcp",
  "web_fetch",
  "web_search",
  "todo",
  "skill",
  "subagent",
  "ask_user",
  "clanky_chat",
  "clanky_workspace",
  "clanky_server",
  "clanky_notification",
  "clanky_html",
  "clanky_operation",
  "clanky_result",
  "clanky_ui",
  "clanky_secret",
  "automation_result",
  "unknown",
] as const;

export type ToolCallKind = typeof TOOL_CALL_KINDS[number];

export const KNOWN_CLANKY_TOOL_NAMES = [
  "clanky_recent_work",
  "clanky_waiting_work",
  "clanky_list_chats",
  "clanky_read_chat",
  "clanky_send_chat_message",
  "clanky_steer_queued_chat_message",
  "clanky_create_chat",
  "clanky_interrupt_chat",
  "clanky_update_chat_lifecycle",
  "clanky_respond_chat_interaction",
  "clanky_list_workspaces",
  "clanky_create_workspace",
  "clanky_list_servers",
  "clanky_exec_workspace",
  "clanky_exec_server",
  "clanky_send_notification",
  "clanky_html_render",
  "clanky_html_preview",
  "clanky_list_operations",
  "clanky_find_operations",
  "clanky_describe_operation",
  "clanky_execute_operation",
  "clanky_read_tool_result",
  "clanky_get_ui_state",
  "clanky_ui_action",
  "clanky_get_client_performance_stats",
  "clanky_request_secret",
  "clanky_list_secrets",
  "return_result",
] as const;

export type KnownClankyToolName = typeof KNOWN_CLANKY_TOOL_NAMES[number];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getDisplayIdentifier(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || UUID_PATTERN.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export interface ToolCallPresentationContext {
  pathDisplayRoot?: string;
  /** Authoritative harness activity kind linked via spawningToolCallId, when observed. */
  activityKind?: "subagent" | "process" | "external";
  /** Authoritative presence of an image preview extra on a summary or record. */
  hasImagePreview?: boolean;
  /** Human-readable target name resolved from tool output and persisted for snapshot summaries. */
  resolvedTargetName?: string;
}

const RG_STYLE_KEYS = [
  "output_mode",
  "glob",
  "head_limit",
  "paths",
  "-n",
  "-i",
  "-A",
  "-B",
  "-C",
] as const;

const PATCH_SCAN_LIMIT = 128 * 1024;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getStringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function getNumberField(input: Record<string, unknown>, key: string): number | undefined {
  const value = input[key];
  return typeof value === "number" ? value : undefined;
}

function getFileTargetField(input: Record<string, unknown>): string | undefined {
  return getStringField(input, "path")
    ?? getStringField(input, "filePath")
    ?? getStringField(input, "file_path");
}

export function isViewRange(value: unknown): value is [number, number] {
  return Array.isArray(value)
    && value.length === 2
    && typeof value[0] === "number"
    && typeof value[1] === "number";
}

function getStringArrayField(input: Record<string, unknown> | undefined, key: string): string[] | undefined {
  const value = input?.[key];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  return value;
}

function getActionField(input: Record<string, unknown>): Record<string, unknown> | undefined {
  return isRecord(input["action"]) ? input["action"] : undefined;
}

function getFirstNonEmptyString(value: string[] | undefined): string | undefined {
  const entry = value?.find((candidate) => candidate.trim().length > 0);
  return entry?.trim();
}

function isWebSearchInput(input: Record<string, unknown>): boolean {
  const normalizedType = getStringField(input, "type")?.toLowerCase().replace(/[-_]/g, "");
  if (normalizedType === "websearch") {
    return true;
  }

  const action = getActionField(input);
  const normalizedActionType = getStringField(action ?? {}, "type")?.toLowerCase();
  if (normalizedActionType !== "search") {
    return false;
  }

  return Boolean(getWebSearchQuery(input));
}

function getWebSearchQuery(input: Record<string, unknown>): string | undefined {
  const action = getActionField(input);
  return getStringField(input, "query")
    ?? getStringField(action ?? {}, "query")
    ?? getFirstNonEmptyString(getStringArrayField(input, "queries"))
    ?? getFirstNonEmptyString(getStringArrayField(action, "queries"));
}

function hasOnlyKeys(input: Record<string, unknown>, allowedKeys: string[]): boolean {
  return Object.keys(input).every((key) => allowedKeys.includes(key));
}

function getParsedCommandRecords(input: Record<string, unknown> | undefined): Record<string, unknown>[] {
  const value = input?.["parsed_cmd"];
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord);
}

function getParsedCommandPath(input: Record<string, unknown> | undefined): string | undefined {
  const command = getParsedCommandRecords(input).find((entry) => {
    const type = getStringField(entry, "type");
    return type === "read" || type === "list_files";
  });
  return command ? getStringField(command, "path") ?? getStringField(command, "name") : undefined;
}

function getStoredName(tool: ToolCallRecord): string | undefined {
  const name = tool.name.trim().replace(/^general tool:\s*/i, "");
  return name.length > 0 ? name : undefined;
}

export function normalizeToolName(name: string | undefined): string | undefined {
  const normalized = name?.trim().toLowerCase().replace(/^general tool:\s*/i, "");
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function isClankyControlToolName(name: string | undefined, toolName: string): boolean {
  const normalized = normalizeToolName(name);
  if (!normalized) {
    return false;
  }
  const target = toolName.toLowerCase();
  return normalized === target
    || normalized.endsWith(`__${target}`)
    || normalized.endsWith(`/${target}`)
    || normalized.endsWith(`.${target}`)
    || normalized.endsWith(`:${target}`)
    || normalized.endsWith(`-${target}`)
    || normalized.endsWith(`_${target}`);
}

function isAutomationResultToolName(name: string | undefined): boolean {
  const normalized = normalizeToolName(name);
  if (!normalized) {
    return false;
  }
  return normalized === "return_result"
    || normalized === "mcp__clanky__return_result"
    || normalized === "clanky/return_result"
    || normalized === "clanky.return_result"
    || normalized === "clanky:return_result"
    || normalized === "clanky-return_result"
    || normalized === "clanky_return_result";
}

function matchKnownClankyToolName(name: string | undefined): KnownClankyToolName | undefined {
  if (!name) {
    return undefined;
  }
  if (isAutomationResultToolName(name)) {
    return "return_result";
  }
  for (const candidate of KNOWN_CLANKY_TOOL_NAMES) {
    if (candidate !== "return_result" && isClankyControlToolName(name, candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function resolveClankyToolName(
  name: string | undefined,
  rawInput?: Record<string, unknown>,
): KnownClankyToolName | undefined {
  const direct = matchKnownClankyToolName(name);
  if (direct) {
    return direct;
  }
  if (rawInput) {
    const itemType = getStringField(rawInput, "type");
    if (itemType === "dynamicToolCall" || itemType === "mcpToolCall") {
      return matchKnownClankyToolName(getStringField(rawInput, "tool"));
    }
  }
  return undefined;
}

export function getClankyToolKind(
  toolName: KnownClankyToolName,
  input?: Record<string, unknown>,
): ToolCallKind {
  switch (toolName) {
    case "clanky_exec_workspace":
    case "clanky_exec_server":
      return "bash";
    case "clanky_create_chat":
    case "clanky_list_chats":
      return input && getStringField(input, "parentChat") !== undefined ? "subagent" : "clanky_chat";
    case "clanky_recent_work":
    case "clanky_waiting_work":
    case "clanky_read_chat":
    case "clanky_send_chat_message":
    case "clanky_steer_queued_chat_message":
    case "clanky_interrupt_chat":
    case "clanky_update_chat_lifecycle":
    case "clanky_respond_chat_interaction":
      return "clanky_chat";
    case "clanky_list_workspaces":
    case "clanky_create_workspace":
      return "clanky_workspace";
    case "clanky_list_servers":
      return "clanky_server";
    case "clanky_send_notification":
      return "clanky_notification";
    case "clanky_html_render":
    case "clanky_html_preview":
      return "clanky_html";
    case "clanky_list_operations":
    case "clanky_find_operations":
    case "clanky_describe_operation":
    case "clanky_execute_operation":
      return "clanky_operation";
    case "clanky_read_tool_result":
      return "clanky_result";
    case "clanky_get_ui_state":
    case "clanky_ui_action":
    case "clanky_get_client_performance_stats":
      return "clanky_ui";
    case "clanky_request_secret":
    case "clanky_list_secrets":
      return "clanky_secret";
    case "return_result":
      return "automation_result";
  }
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractBlockTexts(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const texts: string[] = [];
  for (const entry of value) {
    if (isRecord(entry) && typeof entry["text"] === "string" && entry["text"].length > 0) {
      texts.push(entry["text"]);
    }
  }
  return texts.length > 0 ? texts.join("\n") : undefined;
}

export function parseToolOutputRecord(output: unknown, depth = 0): Record<string, unknown> | undefined {
  if (output == null || depth > 4) {
    return undefined;
  }
  if (typeof output === "string") {
    return parseJsonRecord(output);
  }
  if (Array.isArray(output)) {
    const text = extractBlockTexts(output);
    return text ? parseJsonRecord(text) : undefined;
  }
  if (!isRecord(output)) {
    return undefined;
  }
  // Application receipts carry an explicit boolean `ok` alongside fields like
  // `content` or `result`; preserve the receipt instead of unwrapping a chunk.
  if (typeof output["ok"] === "boolean") {
    return output;
  }
  if (typeof output["content"] === "string" || Array.isArray(output["content"])) {
    const nested = parseToolOutputRecord(output["content"], depth + 1);
    if (nested) {
      return nested;
    }
  }
  if (typeof output["contentItems"] === "string" || Array.isArray(output["contentItems"])) {
    const nested = parseToolOutputRecord(output["contentItems"], depth + 1);
    if (nested) {
      return nested;
    }
  }
  if (
    isRecord(output["result"])
    && output["target"] === undefined
    && output["data"] === undefined
  ) {
    const nested = parseToolOutputRecord(output["result"], depth + 1);
    if (nested) {
      return nested;
    }
  }
  if (typeof output["textResultForLlm"] === "string") {
    const nested = parseJsonRecord(output["textResultForLlm"]);
    if (nested) {
      return nested;
    }
  }
  if (typeof output["detailedContent"] === "string") {
    const nested = parseJsonRecord(output["detailedContent"]);
    if (nested) {
      return nested;
    }
  }
  if (typeof output["output"] === "string") {
    const nested = parseJsonRecord(output["output"]);
    if (nested) {
      return nested;
    }
  }
  return output;
}

export function formatClankySidebarSection(sectionId: string | undefined): string {
  switch (sectionId) {
    case "workspaces":
      return "Workspaces";
    case "archived-workspaces":
      return "Archived workspaces";
    case "execution-hosts":
      return "Hosts";
    case "automations":
      return "Automations";
    case "terminals":
      return "Terminals";
    case "done":
      return "Done";
    case "stats":
      return "Stats";
    case "trash":
      return "Trash";
    default:
      return "Active work";
  }
}

function getOutputDataRecord(outputRecord: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!outputRecord) {
    return undefined;
  }
  return isRecord(outputRecord["data"]) ? outputRecord["data"] : outputRecord;
}

export function getResolvedChatNameFromOutput(outputRecord: Record<string, unknown> | undefined): string | undefined {
  const data = getOutputDataRecord(outputRecord);
  if (!data) {
    return undefined;
  }
  const target = isRecord(data["target"]) ? data["target"] : undefined;
  const creation = isRecord(data["creation"]) ? data["creation"] : undefined;
  return getDisplayIdentifier(
    getStringField(target ?? {}, "name")
      ?? getStringField(data, "chatName")
      ?? getStringField(creation ?? {}, "name")
      ?? getStringField(data, "name"),
  );
}

export function extractToolResolvedTargetName(
  tool: Pick<ToolCallRecord, "name" | "input" | "output">,
): string | undefined {
  if (tool.output === undefined) {
    return undefined;
  }
  const rawInput = isRecord(tool.input) ? tool.input : undefined;
  const clankyTool = resolveClankyToolName(tool.name, rawInput);
  if (
    clankyTool !== "clanky_read_chat"
    && clankyTool !== "clanky_send_chat_message"
    && clankyTool !== "clanky_steer_queued_chat_message"
    && clankyTool !== "clanky_create_chat"
    && clankyTool !== "clanky_interrupt_chat"
    && clankyTool !== "clanky_update_chat_lifecycle"
    && clankyTool !== "clanky_respond_chat_interaction"
  ) {
    return undefined;
  }
  return getResolvedChatNameFromOutput(parseToolOutputRecord(tool.output));
}

export function getChatTargetLabel(
  input: Record<string, unknown> | undefined,
  outputRecord: Record<string, unknown> | undefined,
  context: ToolCallPresentationContext = {},
): { label?: string; isCurrent: boolean } {
  const resolved = getResolvedChatNameFromOutput(outputRecord) ?? getDisplayIdentifier(context.resolvedTargetName);
  const rawTarget = input ? getStringField(input, "target") : undefined;
  const isCurrent = rawTarget?.toLowerCase() === "current";
  if (resolved) {
    return { label: resolved, isCurrent };
  }
  if (isCurrent) {
    return { isCurrent: true };
  }
  return { label: getDisplayIdentifier(rawTarget), isCurrent: false };
}

export function unwrapToolInput(input: Record<string, unknown>): Record<string, unknown> {
  const itemType = getStringField(input, "type");
  if ((itemType === "dynamicToolCall" || itemType === "mcpToolCall") && isRecord(input["arguments"])) {
    return input["arguments"];
  }
  return input;
}

function isSubagentManagementToolName(normalized: string | undefined): boolean {
  return normalized === "read_agent"
    || normalized === "write_agent"
    || normalized === "list_agents";
}

function isBackgroundTaskToolName(normalized: string | undefined): boolean {
  return normalized === "stop_bash"
    || normalized === "list_bash"
    || normalized === "taskoutput"
    || normalized === "task_output"
    || normalized === "taskstop"
    || normalized === "task_stop"
    || normalized === "bashoutput"
    || normalized === "bash_output"
    || normalized === "killshell"
    || normalized === "kill_shell"
    || normalized === "run_dynamic_workflow";
}

function isCollabAgentToolName(normalized: string | undefined): boolean {
  return normalized === "spawnagent"
    || normalized === "sendinput"
    || normalized === "resumeagent"
    || normalized === "closeagent"
    || normalized === "sendmessage"
    || normalized === "followuptask"
    || normalized === "interruptagent"
    || normalized === "listagents";
}

function isAskUserToolName(normalized: string | undefined): boolean {
  return normalized === "ask_user"
    || normalized === "askuser"
    || normalized === "askuserquestion"
    || normalized === "ask_user_question"
    || normalized === "request_user_input"
    || normalized === "request_user_input_async"
    || normalized === "question";
}

export interface AskUserQuestionOption {
  label: string;
  description?: string;
}

export interface AskUserQuestionItem {
  id?: string;
  header?: string;
  question: string;
  options: AskUserQuestionOption[];
  multiple?: boolean;
  allowFreeform?: boolean;
}

const SINGLE_ASK_USER_KEYS = [
  "question",
  "choices",
  "options",
  "allowFreeform",
  "allow_freeform",
  "header",
  "title",
  "multiple",
  "multiSelect",
  "custom",
  "isOther",
];

function getBooleanField(input: Record<string, unknown>, key: string): boolean | undefined {
  const value = input[key];
  return typeof value === "boolean" ? value : undefined;
}

function parseAskUserOptions(value: unknown): AskUserQuestionOption[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const options: AskUserQuestionOption[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const label = entry.trim();
      if (label.length > 0) {
        options.push({ label });
      }
      continue;
    }
    if (!isRecord(entry)) {
      continue;
    }
    const label = getStringField(entry, "label") ?? getStringField(entry, "value");
    if (!label) {
      continue;
    }
    const description = getStringField(entry, "description");
    options.push(description && description !== label ? { label, description } : { label });
  }
  return options;
}

function parseAskUserQuestionRecord(entry: Record<string, unknown>): AskUserQuestionItem | undefined {
  const key = getStringField(entry, "key");
  const id = getStringField(entry, "id") ?? key;
  const header = getStringField(entry, "header") ?? getStringField(entry, "title");
  const question = getStringField(entry, "question") ?? getStringField(entry, "description") ?? header ?? key;
  if (!question) {
    return undefined;
  }
  const multiple = getBooleanField(entry, "multiSelect")
    ?? getBooleanField(entry, "multiple")
    ?? (getStringField(entry, "type") === "multiselect" ? true : undefined);
  const allowFreeform = getBooleanField(entry, "allowFreeform")
    ?? getBooleanField(entry, "allow_freeform")
    ?? getBooleanField(entry, "custom")
    ?? getBooleanField(entry, "isOther");
  return {
    ...(id ? { id } : {}),
    ...(header ? { header } : {}),
    question,
    options: parseAskUserOptions(entry["options"] ?? entry["choices"]),
    ...(multiple !== undefined ? { multiple } : {}),
    ...(allowFreeform !== undefined ? { allowFreeform } : {}),
  };
}

export function extractAskUserQuestions(input: Record<string, unknown> | undefined): AskUserQuestionItem[] {
  if (!input) {
    return [];
  }
  if (Array.isArray(input["questions"])) {
    return input["questions"]
      .filter(isRecord)
      .map(parseAskUserQuestionRecord)
      .filter((item): item is AskUserQuestionItem => item !== undefined);
  }
  if (Array.isArray(input["fields"])) {
    return input["fields"]
      .filter(isRecord)
      .map(parseAskUserQuestionRecord)
      .filter((item): item is AskUserQuestionItem => item !== undefined);
  }
  const single = getStringField(input, "question") ? parseAskUserQuestionRecord(input) : undefined;
  return single ? [single] : [];
}

function isAskUserInput(input: Record<string, unknown>): boolean {
  if (Array.isArray(input["questions"]) && input["questions"].length > 0) {
    return input["questions"].every((entry) => isRecord(entry) && getStringField(entry, "question") !== undefined);
  }
  return getStringField(input, "question") !== undefined && hasOnlyKeys(input, SINGLE_ASK_USER_KEYS);
}

export function isBackgroundCommandTool(
  tool: ToolCallRecord,
  context: ToolCallPresentationContext = {},
): boolean {
  if (context.activityKind === "process") {
    return true;
  }
  if (!isRecord(tool.input)) {
    return false;
  }
  const input = unwrapToolInput(tool.input);
  const mode = getStringField(input, "mode")?.toLowerCase();
  return mode === "async"
    || mode === "background"
    || input["detach"] === true
    || input["run_in_background"] === true;
}

export function isBackgroundSubagentTool(tool: ToolCallRecord): boolean {
  if (!isRecord(tool.input)) {
    return false;
  }
  const input = unwrapToolInput(tool.input);
  const mode = getStringField(input, "mode")?.toLowerCase();
  return mode === "background"
    || mode === "async"
    || input["run_in_background"] === true;
}

export function getToolCallExecutionTypeLabel(
  tool: ToolCallRecord,
  kind: ToolCallKind = inferToolCallKind(tool),
  context: ToolCallPresentationContext = {},
): string | undefined {
  if (kind === "subagent") {
    return isBackgroundSubagentTool(tool) ? "Background subagent" : "Subagent";
  }
  if (kind === "bash") {
    return isBackgroundCommandTool(tool, context) ? "Background command" : "Command";
  }
  if (kind === "read_bash" || kind === "write_bash" || kind === "background_task") {
    return "Background task";
  }
  if (context.activityKind === "subagent") {
    return "Subagent";
  }
  if (context.activityKind === "process") {
    return "Background command";
  }
  if (context.activityKind === "external") {
    return "Background task";
  }
  return undefined;
}

export function getNamedToolKind(name: string | undefined, input?: Record<string, unknown>): ToolCallKind | undefined {
  const clankyTool = resolveClankyToolName(name);
  if (clankyTool) {
    return getClankyToolKind(clankyTool, input);
  }

  const normalized = normalizeToolName(name);
  if (!normalized) {
    return undefined;
  }

  if (normalized === "view_image" || normalized === "image_view" || normalized === "imageview") {
    return "view_image";
  }
  if (normalized === "read" || normalized === "view" || normalized === "read_file" || normalized === "read_file_range") {
    return "view";
  }
  if (normalized === "edit" || normalized === "write" || normalized === "multiedit" || normalized === "create") {
    return "edit";
  }
  if (
    normalized === "execute"
    || normalized === "bash"
    || normalized === "shell"
    || normalized === "terminal"
  ) {
    return "bash";
  }
  if (normalized === "read_bash") {
    return "read_bash";
  }
  if (normalized === "write_bash") {
    return "write_bash";
  }
  if (isBackgroundTaskToolName(normalized)) {
    return "background_task";
  }
  if (
    normalized === "task"
    || normalized === "agent"
    || isSubagentManagementToolName(normalized)
    || isCollabAgentToolName(normalized)
  ) {
    return "subagent";
  }
  if (normalized === "grep" || normalized === "rg") {
    return "rg";
  }
  if (normalized === "glob" || normalized === "ls" || normalized === "list_files") {
    return "glob";
  }
  if (normalized === "fetch" || normalized === "webfetch" || normalized === "web_fetch") {
    return "web_fetch";
  }
  if (normalized === "websearch" || normalized === "web_search" || normalized === "web-search") {
    return "web_search";
  }
  if (normalized === "todowrite") {
    return "todo";
  }
  if (isAskUserToolName(normalized)) {
    return "ask_user";
  }
  if (normalized === "context7_resolve_library_id" || normalized === "context7_get_library_docs") {
    return "rg";
  }
  if (normalized === "sql" || normalized === "query") {
    return "sql";
  }

  if (normalized === "search") {
    const pattern = input ? getStringField(input, "pattern") : undefined;
    if (pattern && input && RG_STYLE_KEYS.some((key) => key in input)) {
      return "rg";
    }
    return "glob";
  }

  return undefined;
}

function getInputNamedKind(input: Record<string, unknown>): ToolCallKind | undefined {
  for (const key of ["tool", "tool_name", "toolName", "operation", "action", "type", "name"]) {
    const candidate = getStringField(input, key);
    const normalized = normalizeToolName(candidate);
    if (key === "name" && (normalized === "task" || normalized === "agent")) {
      continue;
    }
    if (
      (key === "name" || key === "type" || key === "action" || key === "operation")
      && normalized === "question"
    ) {
      continue;
    }
    const kind = getNamedToolKind(candidate, input);
    if (kind) {
      return kind;
    }
  }
  return undefined;
}

function truncateSummary(value: string, maxLength = 160): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength - 1)}…`
    : normalized;
}

function normalizeDisplayPath(path: string): string {
  const collapsed = path.replace(/\/{2,}/g, "/");
  if (collapsed.length > 1 && collapsed.endsWith("/")) {
    return collapsed.slice(0, -1);
  }
  return collapsed;
}

function isAbsoluteDisplayPath(path: string): boolean {
  return path.startsWith("/");
}

export function formatToolPathForDisplay(path: string, displayRoot?: string): string {
  const normalizedPath = normalizeDisplayPath(path);
  if (!displayRoot || !isAbsoluteDisplayPath(normalizedPath)) {
    return normalizedPath;
  }

  const normalizedRoot = normalizeDisplayPath(displayRoot);
  if (!isAbsoluteDisplayPath(normalizedRoot)) {
    return normalizedPath;
  }

  if (normalizedPath === normalizedRoot) {
    return ".";
  }

  const rootedPrefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`;
  if (!normalizedPath.startsWith(rootedPrefix)) {
    return normalizedPath;
  }

  const relativePath = normalizedPath.slice(rootedPrefix.length);
  return relativePath.length > 0 ? relativePath : normalizedPath;
}

function formatUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const host = parsed.host.replace(/^www\./i, "");
      const pathname = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
      return truncateSummary(`${host}${pathname}`, 96);
    }
  } catch {
    // Fall back to truncated raw value when the input is not a full URL.
  }
  return truncateSummary(rawUrl, 96);
}

function getCommandUrl(command: string): string | undefined {
  if (!/\bcurl\b/i.test(command)) {
    return undefined;
  }
  const match = command.match(/https?:\/\/[^\s"'<>]+/i);
  return match?.[0];
}

interface PatchFileLabel {
  path: string;
  movedTo?: string;
}

function parsePatchFileLabels(input: string): PatchFileLabel[] {
  const files: PatchFileLabel[] = [];
  const labels = new Set<string>();
  let currentPath: string | undefined;
  let moveTo: string | undefined;

  function flush(): void {
    if (!currentPath) {
      return;
    }
    const label = moveTo ? `${currentPath} → ${moveTo}` : currentPath;
    if (!labels.has(label)) {
      labels.add(label);
      files.push({
        path: currentPath,
        ...(moveTo ? { movedTo: moveTo } : {}),
      });
    }
    currentPath = undefined;
    moveTo = undefined;
  }

  for (const line of input.slice(0, PATCH_SCAN_LIMIT).split(/\r?\n/)) {
    const fileMatch = line.match(/^\*\*\* (Update|Add|Delete) File: (.+)$/);
    if (fileMatch) {
      flush();
      currentPath = fileMatch[2]?.trim();
      continue;
    }

    if (currentPath) {
      const moveMatch = line.match(/^\*\*\* Move to: (.+)$/);
      if (moveMatch) {
        moveTo = moveMatch[1]?.trim();
      }
    }
  }

  flush();
  return files;
}

export function getPatchInput(tool: ToolCallRecord): string | undefined {
  if (typeof tool.input === "string" && tool.input.startsWith("*** Begin Patch")) {
    return tool.input;
  }
  if (isRecord(tool.input)) {
    const patchText = tool.input["patchText"];
    if (typeof patchText === "string" && patchText.startsWith("*** Begin Patch")) {
      return patchText;
    }
  }
  return undefined;
}

function hasInlineImagePreviewExtra(tool: ToolCallRecord): boolean {
  if (isHtmlToolName(tool.name) && tool.name.endsWith("_preview")) {
    return false;
  }
  return tool.extras?.some(
    (extra) => extra.type === "image_preview" && extra.image.data.length > 0,
  ) === true;
}

export function inferToolCallKind(
  tool: ToolCallRecord,
  context: ToolCallPresentationContext = {},
): ToolCallKind {
  if (
    !(isHtmlToolName(tool.name) && tool.name.endsWith("_preview"))
    && (context.hasImagePreview === true || hasInlineImagePreviewExtra(tool))
  ) {
    return "view_image";
  }

  const rawInput = tool.input;
  const patchInput = getPatchInput(tool);
  if (patchInput) {
    return "apply_patch";
  }

  const storedName = getStoredName(tool);

  if (!isRecord(rawInput) || Object.keys(rawInput).length === 0) {
    const namedKind = getNamedToolKind(storedName);
    if (namedKind) {
      return namedKind;
    }
    if (context.activityKind === "subagent") {
      return "subagent";
    }
    if (context.activityKind === "process" || context.activityKind === "external") {
      return "background_task";
    }
    return "unknown";
  }

  const input = unwrapToolInput(rawInput);

  const clankyTool = resolveClankyToolName(storedName, rawInput);
  if (clankyTool) {
    return getClankyToolKind(clankyTool, input);
  }

  if (Array.isArray(input["todos"])) {
    return "todo";
  }

  if (
    getStringField(input, "agent_type") !== undefined
    || getStringField(input, "subagent_type") !== undefined
    || getStringField(rawInput, "type") === "collabAgentToolCall"
  ) {
    return "subagent";
  }

  if (isWebSearchInput(input)) {
    return "web_search";
  }

  const inputNamedKind = getInputNamedKind(rawInput);
  if (inputNamedKind) {
    return inputNamedKind;
  }

  const storedNamedKind = getNamedToolKind(storedName, input);
  if (storedNamedKind === "ask_user") {
    return "ask_user";
  }

  if (isRecord(input["changes"])) {
    return "edit";
  }

  const shellId = getStringField(input, "shellId");
  const delay = getNumberField(input, "delay");
  if (shellId && delay !== undefined && typeof input["input"] === "string") {
    return "write_bash";
  }
  if (shellId && delay !== undefined && hasOnlyKeys(input, ["shellId", "delay"])) {
    return "read_bash";
  }

  if (typeof input["command"] === "string") {
    return "bash";
  }

  const parsedCommands = getParsedCommandRecords(input);
  if (parsedCommands.some((entry) => getStringField(entry, "type") === "read")) {
    return "view";
  }
  if (parsedCommands.some((entry) => getStringField(entry, "type") === "list_files")) {
    return "glob";
  }

  if (typeof input["url"] === "string") {
    return "web_fetch";
  }

  if (typeof input["skill"] === "string") {
    return "skill";
  }

  if (typeof input["description"] === "string" && typeof input["query"] === "string") {
    return "sql";
  }

  if (typeof input["method"] === "string" && typeof input["owner"] === "string" && typeof input["repo"] === "string") {
    return "github_mcp";
  }

  if (storedNamedKind) {
    return storedNamedKind;
  }

  if (isAskUserInput(input)) {
    return "ask_user";
  }

  const fileTarget = getFileTargetField(input);
  if (fileTarget && isViewRange(input["view_range"])) {
    return "view";
  }
  if (fileTarget && typeof input["pattern"] !== "string") {
    return "view";
  }

  if (typeof input["pattern"] === "string") {
    const path = getStringField(input, "path");
    const hasRgStyleKeys = RG_STYLE_KEYS.some((key) => key in input);
    if (hasRgStyleKeys) {
      return "rg";
    }
    if (hasOnlyKeys(input, ["pattern"]) || (path && hasOnlyKeys(input, ["pattern", "path"]))) {
      return "glob";
    }
  }

  if (context.activityKind === "subagent") {
    return "subagent";
  }
  if (context.activityKind === "process" || context.activityKind === "external") {
    return "background_task";
  }

  return "unknown";
}

export function getOptionalPath(path: string | undefined, context: ToolCallPresentationContext): string | undefined {
  return path ? formatToolPathForDisplay(path, context.pathDisplayRoot) : undefined;
}

function formatPatchFileLabel(file: PatchFileLabel, context: ToolCallPresentationContext): string {
  const path = getOptionalPath(file.path, context) ?? file.path;
  if (!file.movedTo) {
    return path;
  }
  const movedTo = getOptionalPath(file.movedTo, context) ?? file.movedTo;
  return `${path} → ${movedTo}`;
}

function getGenericInputSummary(
  input: Record<string, unknown>,
  context: ToolCallPresentationContext,
): string | undefined {
  for (const key of ["description", "operation", "action", "target", "path", "filePath", "file_path", "url", "command", "query", "name"]) {
    const value = getStringField(input, key);
    if (value) {
      const isPathField = key === "path" || key === "filePath" || key === "file_path";
      const isAbsoluteTargetPath = key === "target" && isAbsoluteDisplayPath(normalizeDisplayPath(value));
      const summaryValue = isPathField || isAbsoluteTargetPath
        ? getOptionalPath(value, context) ?? value
        : value;
      return truncateSummary(summaryValue);
    }
  }
  return undefined;
}

export function getToolCallSummary(
  tool: ToolCallRecord,
  kind: ToolCallKind = inferToolCallKind(tool),
  context: ToolCallPresentationContext = {},
): string {
  const rawInput = isRecord(tool.input) ? tool.input : undefined;
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;

  switch (kind) {
    case "view_image": {
      const path = input ? getFileTargetField(input) ?? getParsedCommandPath(input) : undefined;
      const previewExtra = tool.extras?.find((extra) => extra.type === "image_preview");
      const displayPath = getOptionalPath(path ?? previewExtra?.sourcePath, context)
        ?? previewExtra?.image.filename;
      return displayPath ? `View image ${displayPath}` : "View image";
    }
    case "view": {
      const path = input ? getFileTargetField(input) ?? getParsedCommandPath(input) : undefined;
      const displayPath = getOptionalPath(path, context);
      const range = input?.["view_range"];
      if (displayPath && isViewRange(range)) {
        return `Read ${displayPath}:${range[0]}-${range[1]}`;
      }
      return `Read ${displayPath ?? "file"}`;
    }
    case "edit": {
      const changes = input && isRecord(input["changes"]) ? input["changes"] : undefined;
      const changedPaths = changes ? Object.keys(changes) : [];
      const target = input ? getFileTargetField(input) : undefined;
      if (changedPaths.length === 1) {
        return `Edit ${getOptionalPath(changedPaths[0], context)}`;
      }
      if (changedPaths.length > 1) {
        return `Edit ${changedPaths.length} files`;
      }
      if (target) {
        return `Edit ${getOptionalPath(target, context)}`;
      }
      return "Edit files";
    }
    case "glob": {
      const pattern = input ? getStringField(input, "pattern") : undefined;
      const path = input ? getStringField(input, "path") ?? getParsedCommandPath(input) : undefined;
      const displayPath = getOptionalPath(path, context);
      if (!pattern) {
        return displayPath ? `List ${displayPath}` : "List files";
      }
      if (path && pattern) {
        return `Find ${truncateSummary(pattern, 80)} in ${displayPath ?? path}`;
      }
      return `Find ${truncateSummary(pattern, 100)}`;
    }
    case "rg": {
      const pattern = input ? getStringField(input, "pattern") : undefined;
      const path = input ? getStringField(input, "path") : undefined;
      const paths = getStringArrayField(input, "paths");
      const displayPath = getOptionalPath(path, context);
      if (path && pattern) {
        return `Search "${truncateSummary(pattern, 80)}" in ${displayPath ?? path}`;
      }
      if (paths && pattern) {
        return `Search "${truncateSummary(pattern, 80)}" in ${paths.length} paths`;
      }
      return `Search "${truncateSummary(pattern ?? "text", 100)}"`;
    }
    case "apply_patch": {
      const patchInput = getPatchInput(tool);
      const files = patchInput ? parsePatchFileLabels(patchInput) : [];
      const [file] = files;
      if (files.length === 1 && file) {
        return `Patch ${formatPatchFileLabel(file, context)}`;
      }
      if (files.length > 1) {
        return `Patch ${files.length} files`;
      }
      return "Apply patch";
    }
    case "bash": {
      const description = input ? getStringField(input, "description") : undefined;
      const command = input ? getStringField(input, "command") : undefined;
      const args = getStringArrayField(input, "args");
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      const execTarget = input
        ? clankyTool === "clanky_exec_workspace"
          ? getDisplayIdentifier(getStringField(input, "workspace"))
          : clankyTool === "clanky_exec_server"
            ? getDisplayIdentifier(getStringField(input, "host"))
            : undefined
        : undefined;
      const targetSuffix = execTarget && execTarget.toLowerCase() !== "current"
        ? ` (${truncateSummary(execTarget, 40)})`
        : "";
      const isBackground = isBackgroundCommandTool(tool, context);
      const formatBackground = (text: string): string => (
        !isBackground || /^background\b/i.test(text)
          ? text
          : `Background: ${text}`
      );
      if (description) {
        return formatBackground(`${truncateSummary(description)}${targetSuffix}`);
      }
      if (command) {
        const commandUrl = getCommandUrl(command);
        if (commandUrl) {
          return formatBackground(`Fetch ${formatUrlForDisplay(commandUrl)}${targetSuffix}`);
        }
        const fullCommand = args && args.length > 0 ? `${command} ${args.join(" ")}` : command;
        return formatBackground(`${truncateSummary(fullCommand)}${targetSuffix}`);
      }
      return isBackground ? `Run background command${targetSuffix}` : `Run command${targetSuffix}`;
    }
    case "read_bash":
      return `Read shell ${input ? getStringField(input, "shellId") ?? "output" : "output"}`;
    case "write_bash": {
      const shellId = input ? getStringField(input, "shellId") ?? "input" : "input";
      const rawInput = input ? getStringField(input, "input") : undefined;
      const preview = rawInput ? rawInput.trim() : "";
      if (preview.length > 0 && preview.length <= 20 && !/[\r\n\t]/.test(preview)) {
        return `Write shell ${shellId}: ${JSON.stringify(preview)}`;
      }
      return `Write shell ${shellId}`;
    }
    case "background_task": {
      const normalized = normalizeToolName(getStoredName(tool));
      const shellId = input ? getStringField(input, "shellId") : undefined;
      if (normalized === "stop_bash") {
        return shellId ? `Stop shell ${shellId}` : "Stop shell";
      }
      if (normalized === "list_bash") {
        return "List shells";
      }
      if (normalized === "taskoutput" || normalized === "task_output" || normalized === "bashoutput" || normalized === "bash_output") {
        return "Read background task";
      }
      if (normalized === "taskstop" || normalized === "task_stop" || normalized === "killshell" || normalized === "kill_shell") {
        return "Stop background task";
      }
      if (normalized === "run_dynamic_workflow") {
        const workflowName = input ? getStringField(input, "name") : undefined;
        if (workflowName) {
          return `Workflow: ${truncateSummary(workflowName, 120)}`;
        }
        return input && getStringField(input, "resumeFromRunId") ? "Resume workflow" : "Run workflow";
      }
      const description = input ? getStringField(input, "description") : undefined;
      if (description) {
        return `Background: ${truncateSummary(description, 120)}`;
      }
      return "Background task";
    }
    case "sql": {
      const description = input ? getStringField(input, "description") : undefined;
      return description ? truncateSummary(description) : "SQL query";
    }
    case "github_mcp": {
      const repo = input ? getStringField(input, "repo") : undefined;
      const owner = input ? getStringField(input, "owner") : undefined;
      const method = input ? getStringField(input, "method") : undefined;
      const pullNumber = input?.["pullNumber"];
      if (repo && typeof pullNumber === "number" && method) {
        return `GitHub ${repo}#${pullNumber} ${method}`;
      }
      if (owner && repo && method) {
        return `GitHub ${owner}/${repo} ${method}`;
      }
      return "GitHub call";
    }
    case "web_fetch": {
      const url = input ? getStringField(input, "url") : undefined;
      return url ? `Fetch ${formatUrlForDisplay(url)}` : "Fetch URL";
    }
    case "web_search": {
      const query = input ? getWebSearchQuery(input) : undefined;
      return query ? `Search "${truncateSummary(query, 100)}"` : "Web search";
    }
    case "todo": {
      const todos = input?.["todos"];
      return Array.isArray(todos) ? `Update todos (${todos.length})` : "Update todos";
    }
    case "skill": {
      const skill = input ? getStringField(input, "skill") : undefined;
      return `Load skill ${skill ?? "unknown"}`;
    }
    case "subagent": {
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      if (clankyTool === "clanky_list_chats") {
        const parentLabel = getDisplayIdentifier(input ? getStringField(input, "parentChat") : undefined);
        if (parentLabel && parentLabel.toLowerCase() !== "current") {
          return `List subagent chats for "${truncateSummary(parentLabel, 80)}"`;
        }
        return "List subagent chats";
      }
      if (clankyTool === "clanky_create_chat") {
        const outputRecord = parseToolOutputRecord(tool.output);
        const name = (input ? getStringField(input, "name") : undefined)
          ?? getResolvedChatNameFromOutput(outputRecord)
          ?? getDisplayIdentifier(context.resolvedTargetName);
        const initialMessage = input ? getStringField(input, "initialMessage") : undefined;
        const label = name ?? initialMessage;
        if (label) {
          return /^subagent\b/i.test(label)
            ? truncateSummary(label)
            : `Subagent: ${truncateSummary(label, 140)}`;
        }
        return "Create subagent chat";
      }

      const normalized = normalizeToolName(getStoredName(tool));
      if (normalized === "read_agent") {
        return input?.["wait"] === true ? "Wait for subagent" : "Read subagent";
      }
      if (normalized === "write_agent") {
        return "Message subagent";
      }
      if (normalized === "list_agents") {
        return "List subagents";
      }
      const collabTool = rawInput && getStringField(rawInput, "type") === "collabAgentToolCall"
        ? normalizeToolName(getStringField(rawInput, "tool"))
        : normalized;
      if (collabTool === "sendinput" || collabTool === "sendmessage" || collabTool === "followuptask") {
        return "Message subagent";
      }
      if (collabTool === "wait") {
        return "Wait for subagent";
      }
      if (collabTool === "resumeagent") {
        return "Resume subagent";
      }
      if (collabTool === "interruptagent") {
        return "Interrupt subagent";
      }
      if (collabTool === "closeagent") {
        return "Close subagent";
      }
      if (collabTool === "listagents") {
        return "List subagents";
      }

      const isBackground = isBackgroundSubagentTool(tool);
      const prefix = isBackground ? "Background subagent" : "Subagent";
      const description = input ? getStringField(input, "description") : undefined;
      const name = input ? getStringField(input, "name") : undefined;
      const prompt = input ? getStringField(input, "prompt") : undefined;
      const label = description ?? name ?? (collabTool === "spawnagent" ? prompt : undefined);
      if (label) {
        const alreadyPrefixed = isBackground
          ? /^background subagent\b/i.test(label)
          : /^subagent\b/i.test(label);
        return alreadyPrefixed
          ? truncateSummary(label)
          : `${prefix}: ${truncateSummary(label, 140)}`;
      }
      return prefix;
    }
    case "ask_user": {
      const questions = extractAskUserQuestions(input);
      const first = questions[0]?.question;
      if (questions.length === 1 && first) {
        return `Ask user: ${truncateSummary(first, 140)}`;
      }
      if (questions.length > 1) {
        return first
          ? `Ask user (${questions.length} questions): ${truncateSummary(first, 110)}`
          : `Ask user (${questions.length} questions)`;
      }
      return "Ask user";
    }
    case "clanky_chat": {
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      const outputRecord = parseToolOutputRecord(tool.output);
      const workspace = getDisplayIdentifier(input ? getStringField(input, "workspace") : undefined);
      const workspaceSuffix = workspace && workspace.toLowerCase() !== "current"
        ? ` in ${truncateSummary(workspace, 60)}`
        : "";

      switch (clankyTool) {
        case "clanky_recent_work": {
          const status = input ? getStringField(input, "status") : undefined;
          return status
            ? `Recent ${status} work${workspaceSuffix}`
            : `Recent work${workspaceSuffix}`;
        }
        case "clanky_waiting_work":
          return `Waiting work${workspaceSuffix}`;
        case "clanky_list_chats": {
          const name = input ? getStringField(input, "name") : undefined;
          const status = input ? getStringField(input, "status") : undefined;
          if (name) {
            return `Find chat "${truncateSummary(name, 80)}"${workspaceSuffix}`;
          }
          if (status) {
            return `List ${status} chats${workspaceSuffix}`;
          }
          return `List chats${workspaceSuffix}`;
        }
        case "clanky_read_chat": {
          const { label, isCurrent } = getChatTargetLabel(input, outputRecord, context);
          if (label) {
            return `Read chat "${truncateSummary(label, 90)}"`;
          }
          return isCurrent ? "Read current chat" : "Read chat";
        }
        case "clanky_send_chat_message": {
          const { label, isCurrent } = getChatTargetLabel(input, outputRecord, context);
          if (label) {
            return `Send message to "${truncateSummary(label, 80)}"`;
          }
          return isCurrent ? "Send message to current chat" : "Send chat message";
        }
        case "clanky_steer_queued_chat_message": {
          const { label, isCurrent } = getChatTargetLabel(input, outputRecord, context);
          if (label) {
            return `Steer queued message in "${truncateSummary(label, 80)}"`;
          }
          return isCurrent ? "Steer queued message in current chat" : "Steer queued chat message";
        }
        case "clanky_create_chat": {
          const name = (input ? getStringField(input, "name") : undefined)
            ?? getResolvedChatNameFromOutput(outputRecord)
            ?? getDisplayIdentifier(context.resolvedTargetName);
          if (name) {
            return `Create chat "${truncateSummary(name, 90)}"`;
          }
          const host = getDisplayIdentifier(input ? getStringField(input, "host") : undefined);
          const container = workspace ?? host;
          if (container && container.toLowerCase() !== "current") {
            return `Create chat in ${truncateSummary(container, 70)}`;
          }
          return "Create chat";
        }
        case "clanky_interrupt_chat": {
          const { label, isCurrent } = getChatTargetLabel(input, outputRecord, context);
          if (label) {
            return `Interrupt chat "${truncateSummary(label, 80)}"`;
          }
          return isCurrent ? "Interrupt current chat" : "Interrupt chat";
        }
        case "clanky_update_chat_lifecycle": {
          const action = input ? getStringField(input, "action") : undefined;
          const { label, isCurrent } = getChatTargetLabel(input, outputRecord, context);
          if (action === "mark_done") {
            if (label) {
              return `Mark "${truncateSummary(label, 80)}" done`;
            }
            return isCurrent ? "Mark current chat done" : "Mark chat done";
          }
          if (action === "move_to_trash") {
            if (label) {
              return `Move "${truncateSummary(label, 80)}" to trash`;
            }
            return isCurrent ? "Move current chat to trash" : "Move chat to trash";
          }
          return "Update chat lifecycle";
        }
        case "clanky_respond_chat_interaction": {
          const interactionKind = input ? getStringField(input, "kind") : undefined;
          const decision = input ? getStringField(input, "decision") : undefined;
          const { label, isCurrent } = getChatTargetLabel(input, outputRecord, context);
          const inTarget = label
            ? ` in "${truncateSummary(label, 80)}"`
            : isCurrent
              ? " in current chat"
              : "";
          if (interactionKind === "permission") {
            if (decision === "allow") {
              return inTarget ? `Allow permission${inTarget}` : "Allow chat permission";
            }
            if (decision === "deny") {
              return inTarget ? `Deny permission${inTarget}` : "Deny chat permission";
            }
            return inTarget ? `Decide permission${inTarget}` : "Decide chat permission";
          }
          if (interactionKind === "question") {
            return inTarget ? `Answer question${inTarget}` : "Answer chat question";
          }
          return "Respond to chat interaction";
        }
        default:
          return "Chat action";
      }
    }
    case "clanky_workspace": {
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      if (clankyTool === "clanky_list_workspaces") {
        return "List workspaces";
      }
      if (clankyTool === "clanky_create_workspace") {
        const name = input ? getStringField(input, "name") : undefined;
        const host = getDisplayIdentifier(input ? getStringField(input, "host") : undefined);
        const hostSuffix = host && host.toLowerCase() !== "current"
          ? ` on ${truncateSummary(host, 50)}`
          : "";
        return name
          ? `Create workspace "${truncateSummary(name, 80)}"${hostSuffix}`
          : "Create workspace";
      }
      return "Workspace action";
    }
    case "clanky_server":
      return "List hosts";
    case "clanky_notification": {
      const title = input ? getStringField(input, "title") : undefined;
      return title ? `Notify: ${truncateSummary(title, 120)}` : "Send notification";
    }
    case "clanky_html": {
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      const verb = clankyTool === "clanky_html_preview" ? "Preview visual" : "Render visual";
      const title = input ? getStringField(input, "title") : undefined;
      if (title) {
        return `${verb}: ${truncateSummary(title, 120)}`;
      }
      const path = input ? getFileTargetField(input) : undefined;
      const displayPath = getOptionalPath(path, context);
      return displayPath ? `${verb} ${displayPath}` : verb;
    }
    case "clanky_operation": {
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      switch (clankyTool) {
        case "clanky_list_operations":
          return "List Clanky operations";
        case "clanky_find_operations": {
          const text = input ? getStringField(input, "text") : undefined;
          const domain = input ? getStringField(input, "domain") : undefined;
          const method = input ? getStringField(input, "method") : undefined;
          if (text) {
            return domain
              ? `Find operations "${truncateSummary(text, 80)}" (${domain})`
              : `Find operations "${truncateSummary(text, 90)}"`;
          }
          if (method && domain) {
            return `Find ${method} ${domain} operations`;
          }
          if (domain) {
            return `Find ${domain} operations`;
          }
          if (method) {
            return `Find ${method} operations`;
          }
          return "Find Clanky operations";
        }
        case "clanky_describe_operation": {
          const operationId = input ? getStringField(input, "operationId") : undefined;
          const section = input ? getStringField(input, "section") : undefined;
          if (operationId) {
            return section
              ? `Describe ${truncateSummary(operationId, 110)} (${section})`
              : `Describe ${truncateSummary(operationId, 120)}`;
          }
          return "Describe Clanky operation";
        }
        case "clanky_execute_operation": {
          const operationId = input ? getStringField(input, "operationId") : undefined;
          return operationId
            ? `Run ${truncateSummary(operationId, 120)}`
            : "Run Clanky operation";
        }
        default:
          return "Clanky operation";
      }
    }
    case "clanky_result": {
      const lineStart = input ? getNumberField(input, "lineStart") : undefined;
      if (lineStart !== undefined) {
        return `Read stored result (from line ${lineStart})`;
      }
      const byteOffset = input ? getNumberField(input, "byteOffset") : undefined;
      if (byteOffset !== undefined && byteOffset > 0) {
        return `Read stored result (offset ${byteOffset})`;
      }
      return "Read stored tool result";
    }
    case "clanky_ui": {
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      if (clankyTool === "clanky_get_ui_state") {
        const section = input ? getStringField(input, "section") : undefined;
        return section ? `Read UI state (${section})` : "Read UI state";
      }
      if (clankyTool === "clanky_get_client_performance_stats") {
        const detail = input ? getStringField(input, "detail") : undefined;
        return detail === "recent" ? "Read recent performance stats" : "Read performance stats";
      }
      if (clankyTool === "clanky_ui_action") {
        const action = input && isRecord(input["action"]) ? input["action"] : undefined;
        const actionType = action ? getStringField(action, "type") : undefined;
        switch (actionType) {
          case "open_named": {
            const targetKind = action ? getStringField(action, "kind") : undefined;
            const target = getDisplayIdentifier(action ? getStringField(action, "target") : undefined);
            const noun = targetKind ?? "item";
            return target
              ? `Open ${noun} "${truncateSummary(target, 80)}"`
              : `Open ${noun}`;
          }
          case "open_workspace":
            return "Open workspace";
          case "open_workspace_file": {
            const filePath = action ? getStringField(action, "filePath") : undefined;
            const displayPath = getOptionalPath(filePath, context);
            return displayPath ? `Open file ${displayPath}` : "Open workspace file";
          }
          case "open_chat":
            return "Open chat";
          case "open_automation":
            return "Open automation";
          case "open_terminal":
            return "Open terminal";
          case "open_execution_host": {
            const hostKind = action ? getStringField(action, "kind") : undefined;
            return hostKind === "local" ? "Open local host" : "Open host";
          }
          case "open_home":
            return "Open Home";
          case "open_settings":
            return "Open Settings";
          case "sidebar": {
            const command = action ? getStringField(action, "command") : undefined;
            if (command === "open") {
              return "Open sidebar";
            }
            if (command === "search") {
              return "Focus sidebar search";
            }
            if (command === "show_section") {
              const sectionId = action ? getStringField(action, "sectionId") : undefined;
              return `Show sidebar: ${formatClankySidebarSection(sectionId)}`;
            }
            return "Control sidebar";
          }
          default:
            return "UI action";
        }
      }
      return "UI action";
    }
    case "clanky_secret": {
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      if (clankyTool === "clanky_list_secrets") {
        return "List workspace secrets";
      }
      const label = input ? getStringField(input, "label") ?? getStringField(input, "identifier") : undefined;
      return label ? `Request secret "${truncateSummary(label, 90)}"` : "Request secret";
    }
    case "automation_result":
      return "Submit automation result";
    case "unknown": {
      const storedName = getStoredName(tool);
      const inputSummary = input ? getGenericInputSummary(input, context) : undefined;
      if (inputSummary && storedName && storedName.toLowerCase() !== "other") {
        return `${storedName}: ${inputSummary}`;
      }
      return storedName ?? "Tool call";
    }
  }
}

function compactBackgroundInputFlags(input: Record<string, unknown>): Record<string, unknown> {
  const flags: Record<string, unknown> = {};
  const mode = getStringField(input, "mode");
  if (mode) {
    const normalized = mode.toLowerCase();
    if (normalized === "async" || normalized === "background") {
      flags["mode"] = mode;
    }
  }
  if (input["detach"] === true) {
    flags["detach"] = true;
  }
  if (input["run_in_background"] === true) {
    flags["run_in_background"] = true;
  }
  return flags;
}

/**
 * Strips heavy payloads (file bodies, diffs, patches, prompts, queries, long commands)
 * from a tool call's input while keeping only the minimal fields needed to format
 * collapsed summaries with client-side pathDisplayRoot or harness activityKind.
 */
export function compactToolSummaryInput(
  tool: ToolCallRecord,
  kind: ToolCallKind = inferToolCallKind(tool),
): unknown {
  const rawInput = isRecord(tool.input) ? tool.input : undefined;
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;

  switch (kind) {
    case "view_image": {
      const path = input ? getFileTargetField(input) ?? getParsedCommandPath(input) : undefined;
      return path ? { path } : undefined;
    }
    case "view": {
      const path = input ? getFileTargetField(input) ?? getParsedCommandPath(input) : undefined;
      const range = input?.["view_range"];
      if (!path && !isViewRange(range)) {
        return undefined;
      }
      return {
        ...(path ? { path } : {}),
        ...(isViewRange(range) ? { view_range: range } : {}),
      };
    }
    case "edit": {
      const changes = input && isRecord(input["changes"]) ? input["changes"] : undefined;
      const changedPaths = changes ? Object.keys(changes) : [];
      if (changedPaths.length === 1 && changedPaths[0]) {
        return { changes: { [changedPaths[0]]: true } };
      }
      if (changedPaths.length > 1) {
        return undefined;
      }
      const target = input ? getFileTargetField(input) : undefined;
      return target ? { path: target } : undefined;
    }
    case "apply_patch": {
      const patchInput = getPatchInput(tool);
      const files = patchInput ? parsePatchFileLabels(patchInput) : [];
      const [file] = files;
      if (files.length === 1 && file) {
        return file.movedTo
          ? `*** Begin Patch\n*** Update File: ${file.path}\n*** Move to: ${file.movedTo}\n*** End Patch`
          : `*** Begin Patch\n*** Update File: ${file.path}\n*** End Patch`;
      }
      return undefined;
    }
    case "glob": {
      const path = input ? getStringField(input, "path") ?? getParsedCommandPath(input) : undefined;
      if (!path) {
        return undefined;
      }
      const pattern = input ? getStringField(input, "pattern") : undefined;
      return {
        path,
        ...(pattern ? { pattern: truncateSummary(pattern, 120) } : {}),
      };
    }
    case "rg": {
      const path = input ? getStringField(input, "path") : undefined;
      if (!path) {
        return undefined;
      }
      const pattern = input ? getStringField(input, "pattern") : undefined;
      return {
        path,
        ...(pattern ? { pattern: truncateSummary(pattern, 120) } : {}),
      };
    }
    case "bash": {
      if (!input) {
        return undefined;
      }
      const compact: Record<string, unknown> = compactBackgroundInputFlags(input);
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      if (clankyTool === "clanky_exec_workspace") {
        const workspace = getDisplayIdentifier(getStringField(input, "workspace"));
        if (workspace && workspace.toLowerCase() !== "current") {
          compact["workspace"] = truncateSummary(workspace, 80);
        }
      } else if (clankyTool === "clanky_exec_server") {
        const host = getDisplayIdentifier(getStringField(input, "host"));
        if (host && host.toLowerCase() !== "current") {
          compact["host"] = truncateSummary(host, 80);
        }
      }
      const description = getStringField(input, "description");
      if (description) {
        compact["description"] = truncateSummary(description, 160);
        return compact;
      }
      const command = getStringField(input, "command");
      if (command) {
        const commandUrl = getCommandUrl(command);
        if (commandUrl) {
          compact["command"] = `curl ${commandUrl}`;
        } else {
          const args = getStringArrayField(input, "args");
          const fullCommand = args && args.length > 0 ? `${command} ${args.join(" ")}` : command;
          compact["command"] = truncateSummary(fullCommand, 160);
        }
        return compact;
      }
      return Object.keys(compact).length > 0 ? compact : undefined;
    }
    case "subagent": {
      if (!input) {
        return undefined;
      }
      const clankyTool = resolveClankyToolName(getStoredName(tool), rawInput);
      if (clankyTool === "clanky_list_chats" || clankyTool === "clanky_create_chat") {
        return undefined;
      }
      const compact: Record<string, unknown> = compactBackgroundInputFlags(input);
      const normalized = normalizeToolName(getStoredName(tool));
      if (normalized === "read_agent" || normalized === "write_agent" || normalized === "list_agents") {
        return undefined;
      }
      const collabTool = rawInput && getStringField(rawInput, "type") === "collabAgentToolCall"
        ? normalizeToolName(getStringField(rawInput, "tool"))
        : normalized;
      if (
        collabTool === "sendinput"
        || collabTool === "sendmessage"
        || collabTool === "followuptask"
        || collabTool === "wait"
        || collabTool === "resumeagent"
        || collabTool === "interruptagent"
        || collabTool === "closeagent"
        || collabTool === "listagents"
      ) {
        return undefined;
      }
      const description = getStringField(input, "description");
      const name = getStringField(input, "name");
      const prompt = getStringField(input, "prompt");
      const label = description ?? name ?? (collabTool === "spawnagent" ? prompt : undefined);
      if (label) {
        compact["description"] = truncateSummary(label, 160);
      }
      return Object.keys(compact).length > 0 ? compact : undefined;
    }
    case "clanky_html": {
      if (!input) {
        return undefined;
      }
      const title = getStringField(input, "title");
      const path = getFileTargetField(input);
      if (!title && !path) {
        return undefined;
      }
      return {
        ...(title ? { title: truncateSummary(title, 160) } : {}),
        ...(path ? { path } : {}),
      };
    }
    case "clanky_ui": {
      const action = input && isRecord(input["action"]) ? input["action"] : undefined;
      if (action && getStringField(action, "type") === "open_workspace_file") {
        const filePath = getStringField(action, "filePath");
        if (filePath) {
          return { action: { type: "open_workspace_file", filePath } };
        }
      }
      return undefined;
    }
    case "read_bash":
    case "write_bash":
    case "background_task":
    case "sql":
    case "github_mcp":
    case "web_fetch":
    case "web_search":
    case "todo":
    case "skill":
    case "ask_user":
    case "clanky_chat":
    case "clanky_workspace":
    case "clanky_server":
    case "clanky_notification":
    case "clanky_operation":
    case "clanky_result":
    case "clanky_secret":
    case "automation_result":
      return undefined;
    case "unknown": {
      if (!input) {
        return undefined;
      }
      const compact: Record<string, unknown> = compactBackgroundInputFlags(input);
      for (const key of ["description", "operation", "action", "target", "path", "filePath", "file_path", "url", "command", "query", "name"]) {
        const value = getStringField(input, key);
        if (value) {
          const isPathField = key === "path" || key === "filePath" || key === "file_path";
          const isAbsoluteTargetPath = key === "target" && isAbsoluteDisplayPath(normalizeDisplayPath(value));
          compact[key] = isPathField || isAbsoluteTargetPath ? value : truncateSummary(value, 160);
          break;
        }
      }
      return Object.keys(compact).length > 0 ? compact : undefined;
    }
  }
}

export function getToolCallOutputLabel(kind: ToolCallKind, status: ToolCallRecord["status"]): string {
  if (status === "failed") {
    return "Error";
  }
  if (kind === "ask_user") {
    return "Answer";
  }
  if (kind === "sql") {
    return "Done";
  }
  if (
    kind === "view"
    || kind === "view_image"
    || kind === "glob"
    || kind === "rg"
    || kind === "web_search"
    || kind === "apply_patch"
    || kind === "clanky_chat"
    || kind === "clanky_workspace"
    || kind === "clanky_server"
    || kind === "clanky_notification"
    || kind === "clanky_html"
    || kind === "clanky_operation"
    || kind === "clanky_result"
    || kind === "clanky_ui"
    || kind === "clanky_secret"
    || kind === "automation_result"
  ) {
    return "Result";
  }
  return "Output";
}
