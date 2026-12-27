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
  "unknown",
] as const;

export type ToolCallKind = typeof TOOL_CALL_KINDS[number];

export interface ToolCallPresentationContext {
  pathDisplayRoot?: string;
  /** Authoritative harness activity kind linked via spawningToolCallId, when observed. */
  activityKind?: "subagent" | "process" | "external";
  /** Authoritative presence of an image preview extra on a summary or record. */
  hasImagePreview?: boolean;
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
    || normalized.endsWith(`_${target}`);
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
    || isClankyControlToolName(normalized, "clanky_exec_workspace")
    || isClankyControlToolName(normalized, "clanky_exec_server")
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

  if (Array.isArray(input["todos"])) {
    return "todo";
  }

  if (
    getStringField(input, "agent_type") !== undefined
    || getStringField(input, "subagent_type") !== undefined
    || getStringField(rawInput, "type") === "collabAgentToolCall"
    || (isClankyControlToolName(storedName, "clanky_create_chat") && getStringField(input, "parentChat") !== undefined)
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
      const isBackground = isBackgroundCommandTool(tool, context);
      const formatBackground = (text: string): string => (
        !isBackground || /^background\b/i.test(text)
          ? text
          : `Background: ${text}`
      );
      if (description) {
        return formatBackground(truncateSummary(description));
      }
      if (command) {
        const commandUrl = getCommandUrl(command);
        if (commandUrl) {
          return formatBackground(`Fetch ${formatUrlForDisplay(commandUrl)}`);
        }
        const fullCommand = args && args.length > 0 ? `${command} ${args.join(" ")}` : command;
        return formatBackground(truncateSummary(fullCommand));
      }
      return isBackground ? "Run background command" : "Run command";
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
  if (kind === "view" || kind === "view_image" || kind === "glob" || kind === "rg" || kind === "web_search" || kind === "apply_patch") {
    return "Result";
  }
  return "Output";
}
