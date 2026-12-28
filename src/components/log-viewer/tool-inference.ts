import type { ToolCallData, ToolCallSummary } from "@/shared";
import { isReadRecord as isRecord } from "@/shared/record";
import { hasToolCallImagePreview, isToolCallSummary } from "@/shared/tool-call";
import {
  TOOL_CALL_KINDS,
  extractAskUserQuestions,
  formatClankySidebarSection,
  formatToolPathForDisplay,
  getChatTargetLabel,
  getDisplayIdentifier,
  getOptionalPath as formatOptionalPath,
  getPatchInput,
  getResolvedChatNameFromOutput,
  getToolCallExecutionTypeLabel,
  getToolCallOutputLabel,
  getToolCallSummary as getToolSummary,
  inferToolCallKind as inferToolKind,
  isViewRange,
  normalizeToolName,
  parseToolOutputRecord,
  resolveClankyToolName,
  unwrapToolInput,
  type AskUserQuestionItem,
  type ToolCallKind,
  type ToolCallPresentationContext,
} from "@/shared/tool-call-presentation";
import type { FileDiff } from "@/contracts";

export interface ToolMetaContext extends ToolCallPresentationContext {
  /** Authoritative model reported by the linked harness activity, when observed. */
  activityModel?: string;
}

export interface ToolMeta {
  /** Inferred tool kind derived from the raw persisted payload shape. */
  kind: ToolCallKind;
  /** Human-readable one-line summary of what the tool is doing. */
  summary: string;
  /** Explicit execution classification for subagents, commands, and background tasks. */
  executionTypeLabel?: string;
  /** Label for the output section (e.g. "Output", "Result", "Done"). */
  outputLabel: string;
  /** Preferred output rendering mode. */
  outputType: "text" | "json";
}

export interface ToolDetailRow {
  label: string;
  value: string;
}

export interface ApplyPatchFileSection {
  path: string;
  oldPath?: string;
  status: FileDiff["status"];
  additions: number;
  deletions: number;
  patch?: string;
}

export type ToolDetailBlock =
  | { type: "rows"; title?: string; rows: ToolDetailRow[] }
  | { type: "text"; title?: string; content: string }
  | { type: "code"; title?: string; content: string }
  | { type: "patch"; title?: string; files: ApplyPatchFileSection[] }
  | { type: "list"; title?: string; items: string[] }
  | { type: "json"; title?: string; value: unknown };

export interface StructuredToolDetails {
  inputBlocks: ToolDetailBlock[];
  outputBlocks: ToolDetailBlock[];
}

function getStringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

function getBooleanField(input: Record<string, unknown>, key: string): boolean | undefined {
  const value = input[key];
  return typeof value === "boolean" ? value : undefined;
}

function getPathField(input: Record<string, unknown>): string | undefined {
  return getStringField(input, "path");
}

function getFileTargetField(input: Record<string, unknown>): string | undefined {
  return getStringField(input, "path")
    ?? getStringField(input, "filePath")
    ?? getStringField(input, "file_path");
}

function formatScalarValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function formatOptionalPaths(paths: string[] | undefined, context: ToolMetaContext): string | undefined {
  if (!paths || paths.length === 0) {
    return undefined;
  }
  return paths.map((path) => formatToolPathForDisplay(path, context.pathDisplayRoot)).join(", ");
}

function appendRow(rows: ToolDetailRow[], label: string, value: string | undefined): void {
  if (!value) {
    return;
  }
  rows.push({ label, value });
}

function splitNonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function extractTaggedBlock(text: string, tag: string): string | undefined {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)<\/${tag}>`, "m"));
  const value = match?.[1];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizePatchLines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

function getStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  return value;
}

function countPatchLines(lines: string[]): Pick<ApplyPatchFileSection, "additions" | "deletions"> {
  return lines.reduce(
    (counts, line) => {
      if (line.startsWith("+")) {
        counts.additions += 1;
      } else if (line.startsWith("-")) {
        counts.deletions += 1;
      }
      return counts;
    },
    { additions: 0, deletions: 0 }
  );
}

function formatApplyPatchPathLabel(path: string, oldPath?: string): string {
  return oldPath ? `${oldPath} → ${path}` : path;
}

function dedupeApplyPatchFileLabels(labels: string[]): string[] {
  return Array.from(new Set(labels));
}

interface ParsedApplyPatchDetails {
  sections: ApplyPatchFileSection[];
  fileLabels: string[];
}

function parseApplyPatchDetails(input: string): ParsedApplyPatchDetails {
  const lines = normalizePatchLines(input);
  const sections: ApplyPatchFileSection[] = [];
  const fileLabels: string[] = [];
  let current:
    | {
        sourcePath: string;
        moveTo?: string;
        status: Exclude<FileDiff["status"], "renamed">;
        lines: string[];
      }
    | undefined;

  function flushCurrent(): void {
    if (!current) {
      return;
    }

    const path = current.moveTo ?? current.sourcePath;
    const oldPath = current.moveTo ? current.sourcePath : undefined;
    fileLabels.push(formatApplyPatchPathLabel(path, oldPath));

    const counts = countPatchLines(current.lines);
    sections.push({
      path,
      oldPath,
      status: current.moveTo ? "renamed" : current.status,
      additions: counts.additions,
      deletions: counts.deletions,
      patch: current.lines.length > 0 ? current.lines.join("\n") : undefined,
    });
    current = undefined;
  }

  for (const line of lines) {
    if (line === "*** Begin Patch" || line === "*** End Patch") {
      continue;
    }

    const fileMatch = line.match(/^\*\*\* (Update|Add|Delete) File: (.+)$/);
    if (fileMatch) {
      flushCurrent();
      const operation = fileMatch[1];
      const sourcePath = fileMatch[2]?.trim();
      if (!sourcePath) {
        continue;
      }
      current = {
        sourcePath,
        status: operation === "Add" ? "added" : operation === "Delete" ? "deleted" : "modified",
        lines: [],
      };
      continue;
    }

    if (!current) {
      continue;
    }

    const moveMatch = line.match(/^\*\*\* Move to: (.+)$/);
    if (moveMatch) {
      const moveTo = moveMatch[1]?.trim();
      if (moveTo) {
        current.moveTo = moveTo;
      }
      continue;
    }

    current.lines.push(line);
  }

  flushCurrent();
  return {
    sections,
    fileLabels: dedupeApplyPatchFileLabels(fileLabels),
  };
}

function extractTextContentBlocks(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const texts: string[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || entry["type"] !== "text" || typeof entry["text"] !== "string") {
      return undefined;
    }
    texts.push(entry["text"]);
  }
  return texts.join("\n");
}

export function getTextFromOutput(output: unknown): string | undefined {
  if (typeof output === "string") {
    return output;
  }
  const blockText = extractTextContentBlocks(output);
  if (blockText !== undefined) {
    return blockText;
  }
  if (!isRecord(output)) {
    return undefined;
  }

  const content = output["content"];
  if (typeof content === "string") {
    return content;
  }
  const contentBlockText = extractTextContentBlocks(content);
  if (contentBlockText !== undefined) {
    return contentBlockText;
  }

  const textResultForLlm = output["textResultForLlm"];
  if (typeof textResultForLlm === "string") {
    return textResultForLlm;
  }

  const detailedContent = output["detailedContent"];
  if (typeof detailedContent === "string") {
    return detailedContent;
  }

  const rawOutput = output["output"] ?? output["aggregatedOutput"];
  return typeof rawOutput === "string" ? rawOutput : undefined;
}

function isStructuredJsonToolKind(kind: ToolCallKind): boolean {
  switch (kind) {
    case "unknown":
    case "clanky_chat":
    case "clanky_workspace":
    case "clanky_server":
    case "clanky_notification":
    case "clanky_html":
    case "clanky_operation":
    case "clanky_result":
    case "clanky_ui":
    case "clanky_secret":
    case "automation_result":
      return true;
    default:
      return false;
  }
}

export function getToolOutputType(tool: ToolCallData, kind: ToolCallKind): "text" | "json" {
  const textOutput = getTextFromOutput(tool.output);
  if (textOutput !== undefined) {
    if (isStructuredJsonToolKind(kind) && isValidJsonString(textOutput)) {
      return "json";
    }
    return "text";
  }

  switch (kind) {
    case "view":
    case "view_image":
    case "edit":
    case "glob":
    case "rg":
    case "apply_patch":
    case "bash":
    case "read_bash":
    case "write_bash":
    case "background_task":
    case "web_fetch":
    case "web_search":
    case "todo":
    case "skill":
    case "subagent":
    case "ask_user":
      return "text";
    case "sql":
    case "github_mcp":
    case "clanky_chat":
    case "clanky_workspace":
    case "clanky_server":
    case "clanky_notification":
    case "clanky_html":
    case "clanky_operation":
    case "clanky_result":
    case "clanky_ui":
    case "clanky_secret":
    case "automation_result":
    case "unknown":
      return "json";
  }
}

export function getToolMeta(
  tool: ToolCallData | ToolCallSummary,
  context: ToolMetaContext = {},
): ToolMeta {
  const hasImagePreview = hasToolCallImagePreview(tool);
  const metaContext = hasImagePreview ? { ...context, hasImagePreview: true } : context;
  if (isToolCallSummary(tool)) {
    const baseKind = TOOL_CALL_KINDS.includes(tool.kind) ? tool.kind : "unknown";
    const kind = hasImagePreview
      ? "view_image"
      : baseKind === "unknown" && context.activityKind
        ? inferToolKind(tool, metaContext)
        : baseKind;
    const needsRecompute = tool.input !== undefined
      || kind !== baseKind
      || hasImagePreview
      || (kind === "bash" && context.activityKind === "process");
    return {
      kind,
      summary: needsRecompute
        ? getToolSummary(tool, kind, metaContext)
        : tool.summary,
      executionTypeLabel: getToolCallExecutionTypeLabel(tool, kind, metaContext),
      outputLabel: kind !== baseKind ? getToolCallOutputLabel(kind, tool.status) : tool.outputLabel,
      outputType: tool.outputType,
    };
  }

  const kind = inferToolKind(tool, metaContext);
  const outputLabel = getToolCallOutputLabel(kind, tool.status);

  return {
    kind,
    summary: getToolSummary(tool, kind, metaContext),
    executionTypeLabel: getToolCallExecutionTypeLabel(tool, kind, metaContext),
    outputLabel,
    outputType: getToolOutputType(tool, kind),
  };
}

export function formatToolValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  const rendered = JSON.stringify(value, null, 2);
  return rendered ?? "undefined";
}

function isValidJsonString(value: string): boolean {
  const trimmedValue = value.trim();
  if (trimmedValue.length === 0) {
    return false;
  }

  try {
    JSON.parse(trimmedValue);
    return true;
  } catch {
    return false;
  }
}

export function formatJsonString(value: string): string | null {
  const trimmedValue = value.trim();
  if (trimmedValue.length === 0) {
    return null;
  }

  try {
    return JSON.stringify(JSON.parse(trimmedValue), null, 2);
  } catch {
    return null;
  }
}

function buildViewDetails(input: Record<string, unknown> | undefined, tool: ToolCallData, context: ToolMetaContext): StructuredToolDetails {
  const rows: ToolDetailRow[] = [];
  const textOutput = getTextFromOutput(tool.output);
  const path = input ? getFileTargetField(input) : textOutput ? extractTaggedBlock(textOutput, "path") : undefined;
  const range = input?.["view_range"];
  appendRow(rows, "Path", formatOptionalPath(path, context));
  if (isViewRange(range)) {
    appendRow(rows, "Lines", `${range[0]}-${range[1]}`);
  }
  if (input && getBooleanField(input, "forceReadLargeFiles")) {
    appendRow(rows, "Large file mode", "Enabled");
  }

  const contentOutput = textOutput ? extractTaggedBlock(textOutput, "content") ?? textOutput : undefined;
  const outputBlocks = textOutput
    ? [{ type: "text", title: "Contents", content: contentOutput! } satisfies ToolDetailBlock]
    : [];

  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks,
  };
}

function buildGlobDetails(input: Record<string, unknown>, tool: ToolCallData, context: ToolMetaContext): StructuredToolDetails {
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Pattern", getStringField(input, "pattern"));
  appendRow(rows, "Path", formatOptionalPath(getPathField(input), context));
  appendRow(rows, "Paths", formatOptionalPaths(getStringArray(input["paths"]), context));

  const arrayOutput = getStringArray(tool.output);
  if (arrayOutput && arrayOutput.length > 0) {
    return {
      inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
      outputBlocks: [{ type: "list", title: "Matches", items: arrayOutput.map((entry) => formatToolPathForDisplay(entry, context.pathDisplayRoot)) }],
    };
  }

  const textOutput = getTextFromOutput(tool.output);
  const outputLines = textOutput ? splitNonEmptyLines(textOutput) : [];
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: outputLines.length > 1
      ? [{ type: "list", title: "Matches", items: outputLines.map((entry) => formatToolPathForDisplay(entry, context.pathDisplayRoot)) }]
      : textOutput
        ? [{ type: "text", title: "Result", content: textOutput }]
        : [],
  };
}

function buildRgDetails(input: Record<string, unknown>, tool: ToolCallData, context: ToolMetaContext): StructuredToolDetails {
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Pattern", getStringField(input, "pattern"));
  appendRow(rows, "Path", formatOptionalPath(getPathField(input), context));
  appendRow(rows, "Paths", formatOptionalPaths(getStringArray(input["paths"]), context));
  appendRow(rows, "Output mode", getStringField(input, "output_mode"));
  appendRow(rows, "Glob", getStringField(input, "glob"));
  appendRow(rows, "File type", getStringField(input, "type"));
  appendRow(rows, "Head limit", formatScalarValue(input["head_limit"]));
  appendRow(rows, "Line numbers", getBooleanField(input, "-n") ? "On" : undefined);
  appendRow(rows, "Case insensitive", getBooleanField(input, "-i") ? "On" : undefined);
  appendRow(rows, "Multiline", getBooleanField(input, "multiline") ? "On" : undefined);

  const textOutput = getTextFromOutput(tool.output);
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: textOutput ? [{ type: "text", title: "Matches", content: textOutput }] : [],
  };
}

function buildFallbackSearchDetails(tool: ToolCallData, context: ToolMetaContext): StructuredToolDetails {
  const outputText = getTextFromOutput(tool.output);
  const outputRecord = isRecord(tool.output) ? tool.output : undefined;
  const metadata = outputRecord && isRecord(outputRecord["metadata"]) ? outputRecord["metadata"] : undefined;
  const matches = Array.isArray(metadata?.["matches"]) ? metadata["matches"] : undefined;

  if (matches && matches.every((match) => isRecord(match))) {
    const items = matches
      .map((match) => {
        const file = typeof match["file"] === "string" ? formatToolPathForDisplay(match["file"], context.pathDisplayRoot) : undefined;
        const line = typeof match["line"] === "number" ? String(match["line"]) : undefined;
        const text = typeof match["text"] === "string" ? match["text"].trim() : undefined;
        return [file, line ? `:${line}` : undefined, text ? ` ${text}` : undefined].filter(Boolean).join("");
      })
      .filter((item) => item.length > 0);

    return {
      inputBlocks: [],
      outputBlocks: items.length > 0 ? [{ type: "list", title: "Matches", items }] : outputText ? [{ type: "text", title: "Matches", content: outputText }] : [],
    };
  }

  return {
    inputBlocks: [],
    outputBlocks: outputText ? [{ type: "text", title: "Matches", content: outputText }] : [],
  };
}

function buildApplyPatchDetails(patchText: string, tool: ToolCallData): StructuredToolDetails {
  const { sections, fileLabels } = parseApplyPatchDetails(patchText);
  const rows: ToolDetailRow[] = [];
  if (fileLabels.length === 1) {
    appendRow(rows, "File", fileLabels[0]);
  } else if (fileLabels.length > 1) {
    appendRow(rows, "Files", fileLabels.join(", "));
  }

  return {
    inputBlocks: [
      ...(rows.length > 0 ? [{ type: "rows", rows } satisfies ToolDetailBlock] : []),
      sections.length > 0
        ? { type: "patch", title: "Patch", files: sections }
        : { type: "code", title: "Patch", content: patchText },
    ],
    outputBlocks: getTextFromOutput(tool.output)
      ? [{ type: "text", title: "Result", content: getTextFromOutput(tool.output)! }]
      : [],
  };
}

function formatModelInput(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const modelId = getStringField(value, "modelID") ?? getStringField(value, "modelId");
  const variant = getStringField(value, "variant");
  const providerId = getStringField(value, "providerID") ?? getStringField(value, "providerId");
  const parts = [modelId, variant].filter(Boolean);
  if (parts.length > 0) {
    return parts.join(" ");
  }
  return providerId;
}

function buildBashDetails(rawInput: Record<string, unknown>, tool: ToolCallData, context: ToolMetaContext): StructuredToolDetails {
  const input = unwrapToolInput(rawInput);
  const clankyTool = resolveClankyToolName(tool.name, rawInput);
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Type", getToolCallExecutionTypeLabel(tool, "bash", context));
  appendRow(rows, "Description", getStringField(input, "description"));
  appendRow(rows, "Workspace", getDisplayIdentifier(getStringField(input, "workspace")));
  appendRow(rows, "Host", getDisplayIdentifier(getStringField(input, "host")));
  appendRow(rows, "Working directory", formatOptionalPath(getStringField(input, "cwd"), context));
  appendRow(rows, "Shell", getStringField(input, "shellId"));
  const mode = getStringField(input, "mode") ?? (getBooleanField(input, "run_in_background") ? "background" : undefined);
  appendRow(rows, "Mode", mode);
  appendRow(rows, "Initial wait", formatScalarValue(input["initial_wait"]));
  appendRow(rows, "Detached", getBooleanField(input, "detach") ? "Yes" : undefined);

  const command = getStringField(input, "command");
  const rawArgs = Array.isArray(input["args"]) ? input["args"] : undefined;
  const hasSeparateArgs = rawArgs !== undefined
    || clankyTool === "clanky_exec_workspace"
    || clankyTool === "clanky_exec_server";
  const outputText = getTextFromOutput(tool.output);
  return {
    inputBlocks: [
      ...(rows.length > 0 ? [{ type: "rows", rows } satisfies ToolDetailBlock] : []),
      ...(command
        ? [{ type: "code", title: hasSeparateArgs ? "Executable" : "Command", content: command } satisfies ToolDetailBlock]
        : []),
      ...(rawArgs && rawArgs.length > 0
        ? [{ type: "json", title: "Arguments", value: rawArgs } satisfies ToolDetailBlock]
        : []),
    ],
    outputBlocks: outputText ? [{ type: "text", title: "Output", content: outputText }] : [],
  };
}

function buildShellIoDetails(input: Record<string, unknown>, tool: ToolCallData): StructuredToolDetails {
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Type", "Background task");
  appendRow(rows, "Shell", getStringField(input, "shellId"));
  appendRow(rows, "Delay", formatScalarValue(input["delay"]));
  const shellInput = getStringField(input, "input");
  return {
    inputBlocks: [
      ...(rows.length > 0 ? [{ type: "rows", rows } satisfies ToolDetailBlock] : []),
      ...(shellInput ? [{ type: "code", title: "Sent input", content: shellInput } satisfies ToolDetailBlock] : []),
    ],
    outputBlocks: getTextFromOutput(tool.output) ? [{ type: "text", title: "Output", content: getTextFromOutput(tool.output)! }] : [],
  };
}

function getBackgroundTaskActionLabel(normalizedName: string | undefined, input: Record<string, unknown> | undefined): string | undefined {
  switch (normalizedName) {
    case "stop_bash":
      return "Stop shell";
    case "list_bash":
      return "List shells";
    case "taskoutput":
    case "task_output":
    case "bashoutput":
    case "bash_output":
      return "Read task output";
    case "taskstop":
    case "task_stop":
    case "killshell":
    case "kill_shell":
      return "Stop task";
    case "run_dynamic_workflow":
      return input && getStringField(input, "resumeFromRunId") ? "Resume workflow" : "Run workflow";
    default:
      return undefined;
  }
}

function buildBackgroundTaskDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
  context: ToolMetaContext,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const normalized = normalizeToolName(tool.name);
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Type", getToolCallExecutionTypeLabel(tool, "background_task", context));
  appendRow(rows, "Action", getBackgroundTaskActionLabel(normalized, input));
  if (input) {
    appendRow(rows, "Description", getStringField(input, "description"));
    if (normalized === "run_dynamic_workflow") {
      appendRow(rows, "Workflow", getStringField(input, "name"));
    }
    appendRow(rows, "Shell", getStringField(input, "shellId"));
    const block = getBooleanField(input, "block");
    if (block !== undefined) {
      appendRow(rows, "Blocking", block ? "Yes" : "No");
    }
    appendRow(rows, "Timeout", formatScalarValue(input["timeout"]));
  }

  const workflowArgs = normalized === "run_dynamic_workflow" && input && input["args"] !== undefined && input["args"] !== null
    ? input["args"]
    : undefined;
  const outputText = getTextFromOutput(tool.output);
  const outputBlocks: ToolDetailBlock[] = outputText
    ? [{ type: "text", title: "Output", content: outputText }]
    : tool.output !== undefined
      ? [{ type: "json", title: "Output", value: tool.output }]
      : [];

  return {
    inputBlocks: [
      ...(rows.length > 0 ? [{ type: "rows", rows } satisfies ToolDetailBlock] : []),
      ...(workflowArgs !== undefined ? [{ type: "json", title: "Arguments", value: workflowArgs } satisfies ToolDetailBlock] : []),
    ],
    outputBlocks,
  };
}

function buildSqlDetails(input: Record<string, unknown>, tool: ToolCallData): StructuredToolDetails {
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Description", getStringField(input, "description"));
  const query = getStringField(input, "query");
  const outputText = getTextFromOutput(tool.output);
  return {
    inputBlocks: [
      ...(rows.length > 0 ? [{ type: "rows", rows } satisfies ToolDetailBlock] : []),
      ...(query ? [{ type: "code", title: "Query", content: query } satisfies ToolDetailBlock] : []),
    ],
    outputBlocks: outputText ? [{ type: "text", title: "Result", content: outputText }] : [],
  };
}

function buildGitHubMcpDetails(input: Record<string, unknown>, tool: ToolCallData): StructuredToolDetails {
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Owner", getStringField(input, "owner"));
  appendRow(rows, "Repo", getStringField(input, "repo"));
  appendRow(rows, "Method", getStringField(input, "method"));
  appendRow(rows, "Pull request", formatScalarValue(input["pullNumber"]));
  appendRow(rows, "Resource", formatScalarValue(input["resource_id"]));
  appendRow(rows, "Page", formatScalarValue(input["page"]));
  appendRow(rows, "Per page", formatScalarValue(input["perPage"] ?? input["per_page"]));

  const outputText = getTextFromOutput(tool.output);
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: outputText ? [{ type: "text", title: "Result", content: outputText }] : [],
  };
}

function buildWebFetchDetails(input: Record<string, unknown>, tool: ToolCallData): StructuredToolDetails {
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "URL", getStringField(input, "url"));
  appendRow(rows, "Max length", formatScalarValue(input["max_length"]));
  appendRow(rows, "Start index", formatScalarValue(input["start_index"]));
  appendRow(rows, "Raw HTML", getBooleanField(input, "raw") ? "Yes" : undefined);
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: getTextFromOutput(tool.output) ? [{ type: "text", title: "Content", content: getTextFromOutput(tool.output)! }] : [],
  };
}

function buildSkillDetails(input: Record<string, unknown>, tool: ToolCallData): StructuredToolDetails {
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Skill", getStringField(input, "skill"));
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: getTextFromOutput(tool.output) ? [{ type: "text", title: "Output", content: getTextFromOutput(tool.output)! }] : [],
  };
}

function getSubagentActionLabel(
  normalizedName: string | undefined,
  rawInput: Record<string, unknown> | undefined,
  input: Record<string, unknown> | undefined,
): string | undefined {
  if (normalizedName === "read_agent") {
    return input?.["wait"] === true ? "Wait" : "Read";
  }
  if (normalizedName === "write_agent") {
    return "Message";
  }
  if (normalizedName === "list_agents") {
    return "List";
  }
  const collabTool = rawInput && getStringField(rawInput, "type") === "collabAgentToolCall"
    ? normalizeToolName(getStringField(rawInput, "tool"))
    : normalizedName;
  switch (collabTool) {
    case "sendinput":
    case "sendmessage":
    case "followuptask":
      return "Message";
    case "wait":
      return "Wait";
    case "resumeagent":
      return "Resume";
    case "interruptagent":
      return "Interrupt";
    case "closeagent":
      return "Close";
    case "listagents":
      return "List";
    default:
      return undefined;
  }
}

function buildSubagentDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
  context: ToolMetaContext,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const clankyTool = resolveClankyToolName(tool.name, rawInput);
  const normalized = normalizeToolName(tool.name);
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Type", getToolCallExecutionTypeLabel(tool, "subagent", context));
  const actionLabel = clankyTool === "clanky_list_chats"
    ? "List subagent chats"
    : clankyTool === "clanky_create_chat"
      ? "Create subagent chat"
      : getSubagentActionLabel(normalized, rawInput, input);
  appendRow(rows, "Action", actionLabel);
  if (input) {
    appendRow(rows, "Description", getStringField(input, "description"));
    appendRow(rows, "Agent type", getStringField(input, "agent_type") ?? getStringField(input, "subagent_type"));
    appendRow(rows, "Name", getStringField(input, "name"));
    if (clankyTool === "clanky_create_chat" || clankyTool === "clanky_list_chats") {
      const parentChat = getDisplayIdentifier(getStringField(input, "parentChat"));
      appendRow(rows, "Parent chat", parentChat === "current" ? "Current chat" : parentChat);
      appendRow(rows, "Workspace", getDisplayIdentifier(getStringField(input, "workspace")));
      appendRow(rows, "Host", getDisplayIdentifier(getStringField(input, "host")));
      appendRow(rows, "Directory", getStringField(input, "directory"));
      appendRow(rows, "Adapter", getStringField(input, "adapter"));
      appendRow(rows, "Status", getStringField(input, "status"));
    }
    appendRow(rows, "Model", formatModelInput(input["model"]) ?? context.activityModel);
    appendRow(rows, "Reasoning effort", getStringField(input, "reasoning_effort") ?? getStringField(input, "reasoningEffort"));
    appendRow(rows, "Scope", getStringField(input, "scope"));
    if (normalized === "read_agent" && getBooleanField(input, "wait")) {
      appendRow(rows, "Wait", "Yes");
    }
  } else if (context.activityModel) {
    appendRow(rows, "Model", context.activityModel);
  }

  const prompt = input ? getStringField(input, "prompt") : undefined;
  const message = input ? getStringField(input, "message") ?? getStringField(input, "initialMessage") : undefined;
  const parsedOutput = clankyTool ? parseToolOutputRecord(tool.output) : undefined;
  const outputText = getTextFromOutput(tool.output);
  const outputBlocks: ToolDetailBlock[] = parsedOutput
    ? [{ type: "json", title: tool.status === "failed" ? "Error" : "Result", value: parsedOutput }]
    : outputText
      ? [{ type: "text", title: "Output", content: outputText }]
      : tool.output !== undefined
        ? [{ type: "json", title: "Output", value: tool.output }]
        : [];

  return {
    inputBlocks: [
      ...(rows.length > 0 ? [{ type: "rows", rows } satisfies ToolDetailBlock] : []),
      ...(prompt ? [{ type: "text", title: "Prompt", content: prompt } satisfies ToolDetailBlock] : []),
      ...(message ? [{ type: "text", title: "Message", content: message } satisfies ToolDetailBlock] : []),
    ],
    outputBlocks,
  };
}

function extractDynamicToolContentText(output: unknown): string | undefined {
  if (!isRecord(output) || !Array.isArray(output["contentItems"])) {
    return undefined;
  }
  const texts: string[] = [];
  for (const item of output["contentItems"]) {
    if (isRecord(item) && typeof item["text"] === "string" && item["text"].length > 0) {
      texts.push(item["text"]);
    }
  }
  return texts.length > 0 ? texts.join("\n") : undefined;
}

function parseAskUserStructuredOutput(output: unknown, textOutput: string | undefined): Record<string, unknown> | undefined {
  if (isRecord(output) && (typeof output["answer"] === "string" || isRecord(output["answers"]))) {
    return output;
  }
  if (!textOutput) {
    return undefined;
  }
  const trimmed = textOutput.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) && (typeof parsed["answer"] === "string" || isRecord(parsed["answers"]))) {
      return parsed;
    }
  } catch {
    // Plain text output is not JSON.
  }
  return undefined;
}

function formatAskUserAnswerValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : undefined;
  }
  if (Array.isArray(value)) {
    const entries = value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
    return entries.length > 0 ? entries.join(", ") : undefined;
  }
  if (isRecord(value) && Array.isArray(value["answers"])) {
    const entries = value["answers"].filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
    return entries.length > 0 ? entries.join(", ") : undefined;
  }
  return formatScalarValue(value);
}

function buildAskUserOutputBlocks(
  output: unknown,
  questions: AskUserQuestionItem[],
  status: ToolCallData["status"],
): ToolDetailBlock[] {
  const title = status === "failed" ? "Error" : "Answer";
  const textOutput = getTextFromOutput(output) ?? extractDynamicToolContentText(output);
  const structured = parseAskUserStructuredOutput(output, textOutput);

  if (structured) {
    if (typeof structured["answer"] === "string") {
      const answer = structured["answer"];
      const wasFreeform = getBooleanField(structured, "wasFreeform");
      if (wasFreeform !== undefined) {
        const rows: ToolDetailRow[] = [];
        appendRow(rows, "Answer", answer);
        appendRow(rows, "Freeform", wasFreeform ? "Yes" : "No");
        return rows.length > 0 ? [{ type: "rows", title, rows }] : [];
      }
      return answer.length > 0 ? [{ type: "text", title, content: answer }] : [];
    }

    if (isRecord(structured["answers"])) {
      const labelByKey = new Map<string, string>();
      for (const item of questions) {
        const label = item.header ?? item.question;
        if (item.id) {
          labelByKey.set(item.id, label);
        }
        labelByKey.set(item.question, label);
      }

      const rows: ToolDetailRow[] = [];
      for (const [key, rawValue] of Object.entries(structured["answers"])) {
        const formatted = formatAskUserAnswerValue(rawValue);
        const label = labelByKey.get(key) ?? getDisplayIdentifier(key) ?? "Answer";
        appendRow(rows, label, formatted);
      }
      if (rows.length > 0) {
        return [{ type: "rows", title, rows }];
      }
    }
  }

  if (textOutput !== undefined && textOutput.length > 0) {
    return [{ type: "text", title, content: textOutput }];
  }
  if (output !== undefined && output !== null) {
    return [{ type: "json", title, value: output }];
  }
  return [];
}

function buildAskUserDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const questions = extractAskUserQuestions(input);
  const inputBlocks: ToolDetailBlock[] = [];

  if (questions.length === 1 && questions[0]) {
    const question = questions[0];
    const rows: ToolDetailRow[] = [];
    if (question.header && question.header !== question.question) {
      appendRow(rows, "Header", question.header);
    }
    appendRow(rows, "Question", question.question);
    appendRow(rows, "Selection", question.multiple ? "Multiple" : undefined);
    if (question.allowFreeform === false) {
      appendRow(rows, "Freeform", "Not allowed");
    }
    if (rows.length > 0) {
      inputBlocks.push({ type: "rows", rows });
    }
    if (question.options.length > 0) {
      inputBlocks.push({
        type: "list",
        title: "Options",
        items: question.options.map((option) => (
          option.description ? `${option.label} — ${option.description}` : option.label
        )),
      });
    }
  } else if (questions.length > 1) {
    for (const [index, question] of questions.entries()) {
      const label = question.header && question.header !== question.question
        ? `${index + 1}. ${question.header}`
        : `Question ${index + 1}`;
      const rows: ToolDetailRow[] = [];
      appendRow(rows, label, question.question);
      appendRow(rows, "Selection", question.multiple ? "Multiple" : undefined);
      if (question.allowFreeform === false) {
        appendRow(rows, "Freeform", "Not allowed");
      }
      if (rows.length > 0) {
        inputBlocks.push({ type: "rows", rows });
      }
      if (question.options.length > 0) {
        inputBlocks.push({
          type: "list",
          title: "Options",
          items: question.options.map((option) => (
            option.description ? `${option.label} — ${option.description}` : option.label
          )),
        });
      }
    }
  }

  return {
    inputBlocks,
    outputBlocks: buildAskUserOutputBlocks(tool.output, questions, tool.status),
  };
}

function buildTodoDetails(input: Record<string, unknown>, tool: ToolCallData): StructuredToolDetails {
  const todos = Array.isArray(input["todos"]) ? input["todos"] : [];
  const todoItems = todos
    .filter((todo) => isRecord(todo))
    .map((todo) => {
      const content = typeof todo["content"] === "string" ? todo["content"] : "";
      const status = typeof todo["status"] === "string" ? todo["status"] : undefined;
      const priority = typeof todo["priority"] === "string" ? todo["priority"] : undefined;
      const suffix = [status, priority].filter(Boolean).join(" / ");
      return suffix ? `${content} (${suffix})` : content;
    })
    .filter((item) => item.length > 0);

  const outputText = getTextFromOutput(tool.output);
  return {
    inputBlocks: todoItems.length > 0 ? [{ type: "list", title: "Todos", items: todoItems }] : [],
    outputBlocks: outputText ? [{ type: "text", title: "Output", content: outputText }] : [],
  };
}

function buildClankyOutputBlocks(output: unknown, status: ToolCallData["status"]): ToolDetailBlock[] {
  const title = status === "failed" ? "Error" : "Result";
  const parsedRecord = parseToolOutputRecord(output);
  if (parsedRecord) {
    return [{ type: "json", title, value: parsedRecord }];
  }
  const textOutput = getTextFromOutput(output) ?? extractDynamicToolContentText(output);
  if (textOutput !== undefined && textOutput.length > 0) {
    if (isValidJsonString(textOutput)) {
      try {
        return [{ type: "json", title, value: JSON.parse(textOutput) }];
      } catch {
        // Fall back to plain text below.
      }
    }
    return [{ type: "text", title, content: textOutput }];
  }
  if (output !== undefined && output !== null) {
    return [{ type: "json", title, value: output }];
  }
  return [];
}

function formatNameValueEntries(entries: unknown): Record<string, string> | undefined {
  if (!Array.isArray(entries) || entries.length === 0) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const entry of entries) {
    if (!isRecord(entry)) {
      continue;
    }
    const name = getStringField(entry, "name");
    const value = getStringField(entry, "value");
    if (name && value !== undefined) {
      result[name] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function getClankyChatActionLabel(
  clankyTool: ReturnType<typeof resolveClankyToolName>,
  input: Record<string, unknown> | undefined,
): string | undefined {
  switch (clankyTool) {
    case "clanky_recent_work":
      return "Recent work";
    case "clanky_waiting_work":
      return "Waiting work";
    case "clanky_list_chats":
      return "List chats";
    case "clanky_read_chat":
      return "Read chat";
    case "clanky_send_chat_message":
      return "Send message";
    case "clanky_steer_queued_chat_message":
      return "Steer queued message";
    case "clanky_create_chat":
      return "Create chat";
    case "clanky_interrupt_chat":
      return "Interrupt chat";
    case "clanky_update_chat_lifecycle": {
      const action = input ? getStringField(input, "action") : undefined;
      if (action === "mark_done") {
        return "Mark done";
      }
      if (action === "move_to_trash") {
        return "Move to trash";
      }
      return "Update lifecycle";
    }
    case "clanky_respond_chat_interaction": {
      const interactionKind = input ? getStringField(input, "kind") : undefined;
      if (interactionKind === "permission") {
        return "Decide permission";
      }
      if (interactionKind === "question") {
        return "Answer question";
      }
      return "Respond to interaction";
    }
    default:
      return undefined;
  }
}

function buildClankyChatDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const clankyTool = resolveClankyToolName(tool.name, rawInput);
  const parsedOutput = parseToolOutputRecord(tool.output);
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Action", getClankyChatActionLabel(clankyTool, input));

  const targetInfo = getChatTargetLabel(input, parsedOutput);
  if (targetInfo.label) {
    appendRow(rows, "Chat", targetInfo.label);
  } else if (targetInfo.isCurrent) {
    appendRow(rows, "Chat", "Current chat");
  }

  if (input) {
    const name = getStringField(input, "name") ?? (clankyTool === "clanky_create_chat" ? getResolvedChatNameFromOutput(parsedOutput) : undefined);
    if (name && name !== targetInfo.label) {
      appendRow(rows, "Name", name);
    }
    const workspace = getDisplayIdentifier(getStringField(input, "workspace"));
    appendRow(rows, "Workspace", workspace === "current" ? "Current workspace" : workspace);
    const host = getDisplayIdentifier(getStringField(input, "host"));
    appendRow(rows, "Host", host === "current" ? "Current host" : host);
    appendRow(rows, "Directory", getStringField(input, "directory"));
    appendRow(rows, "Status", getStringField(input, "status"));
    appendRow(rows, "Range", getStringField(input, "range"));
    appendRow(rows, "Limit", formatScalarValue(input["limit"]));
    appendRow(rows, "Adapter", getStringField(input, "adapter"));
    appendRow(rows, "Model", formatModelInput(input["model"]));
    appendRow(rows, "Base branch", getStringField(input, "baseBranch"));
    const useWorktree = getBooleanField(input, "useWorktree");
    if (useWorktree !== undefined) {
      appendRow(rows, "Worktree", useWorktree ? "Yes" : "No");
    }
    const decision = getStringField(input, "decision");
    if (decision) {
      appendRow(rows, "Decision", decision === "allow" ? "Allow" : decision === "deny" ? "Deny" : decision);
    }
  }

  const inputBlocks: ToolDetailBlock[] = [];
  if (rows.length > 0) {
    inputBlocks.push({ type: "rows", rows });
  }
  const message = input ? getStringField(input, "message") ?? getStringField(input, "initialMessage") : undefined;
  if (message) {
    inputBlocks.push({ type: "text", title: "Message", content: message });
  }
  if (input && Array.isArray(input["answers"])) {
    const formattedAnswers = input["answers"]
      .map((entry) => formatAskUserAnswerValue(entry))
      .filter((entry): entry is string => Boolean(entry));
    if (formattedAnswers.length > 0) {
      inputBlocks.push({ type: "list", title: "Answers", items: formattedAnswers });
    }
  }

  return {
    inputBlocks,
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

function buildClankyWorkspaceDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const clankyTool = resolveClankyToolName(tool.name, rawInput);
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Action", clankyTool === "clanky_create_workspace" ? "Create workspace" : "List workspaces");
  if (input) {
    appendRow(rows, "Name", getStringField(input, "name"));
    const host = getDisplayIdentifier(getStringField(input, "host"));
    appendRow(rows, "Host", host === "current" ? "Current host" : host);
    appendRow(rows, "Directory", getStringField(input, "directory"));
    appendRow(rows, "Type", getStringField(input, "workspaceType"));
    const agent = isRecord(input["agent"]) ? input["agent"] : undefined;
    if (agent) {
      appendRow(rows, "Adapter", getStringField(agent, "adapter"));
      appendRow(rows, "Provider", getStringField(agent, "provider"));
    }
    const allowWorktrees = getBooleanField(input, "allowWorktrees");
    if (allowWorktrees !== undefined) {
      appendRow(rows, "Worktrees", allowWorktrees ? "Allowed" : "Disabled");
    }
    appendRow(rows, "Limit", formatScalarValue(input["limit"]));
  }
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

function buildClankyServerDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const rows: ToolDetailRow[] = [{ label: "Action", value: "List hosts" }];
  if (input) {
    appendRow(rows, "Limit", formatScalarValue(input["limit"]));
  }
  return {
    inputBlocks: [{ type: "rows", rows }],
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

function buildClankyNotificationDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const rows: ToolDetailRow[] = [];
  if (input) {
    appendRow(rows, "Title", getStringField(input, "title"));
    appendRow(rows, "Summary", getStringField(input, "shortDescription"));
  }
  const body = input ? getStringField(input, "markdownContent") : undefined;
  return {
    inputBlocks: [
      ...(rows.length > 0 ? [{ type: "rows", rows } satisfies ToolDetailBlock] : []),
      ...(body ? [{ type: "text", title: "Message", content: body } satisfies ToolDetailBlock] : []),
    ],
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

function buildClankyHtmlDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
  context: ToolMetaContext,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const clankyTool = resolveClankyToolName(tool.name, rawInput);
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Action", clankyTool === "clanky_html_preview" ? "Preview visual" : "Render visual");
  if (input) {
    appendRow(rows, "Title", getStringField(input, "title"));
    const filePath = getFileTargetField(input);
    appendRow(rows, "Source file", formatOptionalPath(filePath, context));
    if (!filePath && getStringField(input, "html")) {
      appendRow(rows, "Source", "Inline HTML");
    }
    const height = typeof input["height"] === "number" ? `${input["height"]}px` : undefined;
    appendRow(rows, "Initial height", height);
  }
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

function buildClankyOperationDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const clankyTool = resolveClankyToolName(tool.name, rawInput);
  const rows: ToolDetailRow[] = [];
  const actionLabel = clankyTool === "clanky_list_operations"
    ? "List operations"
    : clankyTool === "clanky_find_operations"
      ? "Find operations"
      : clankyTool === "clanky_describe_operation"
        ? "Describe operation"
        : clankyTool === "clanky_execute_operation"
          ? "Execute operation"
          : undefined;
  appendRow(rows, "Action", actionLabel);
  if (input) {
    appendRow(rows, "Operation", getStringField(input, "operationId"));
    appendRow(rows, "Query", getStringField(input, "text"));
    appendRow(rows, "Domain", getStringField(input, "domain"));
    appendRow(rows, "Method", getStringField(input, "method"));
    appendRow(rows, "Section", getStringField(input, "section"));
    const bodyFile = isRecord(input["bodyFile"]) ? input["bodyFile"] : undefined;
    if (bodyFile) {
      appendRow(rows, "Body file", getStringField(bodyFile, "path"));
      appendRow(rows, "Body content type", getStringField(bodyFile, "contentType"));
    }
    const headersFile = isRecord(input["headersFile"]) ? input["headersFile"] : undefined;
    if (headersFile) {
      appendRow(rows, "Headers file", getStringField(headersFile, "path"));
    }
    const responseFile = isRecord(input["responseFile"]) ? input["responseFile"] : undefined;
    if (responseFile) {
      appendRow(rows, "Response file", getStringField(responseFile, "path"));
      const overwrite = getBooleanField(responseFile, "overwrite");
      if (overwrite !== undefined) {
        appendRow(rows, "Overwrite response", overwrite ? "Yes" : "No");
      }
    }
  }

  const inputBlocks: ToolDetailBlock[] = [];
  if (rows.length > 0) {
    inputBlocks.push({ type: "rows", rows });
  }
  if (input) {
    const parameters = formatNameValueEntries(input["parameters"]);
    if (parameters) {
      inputBlocks.push({ type: "json", title: "Parameters", value: parameters });
    }
    const query = formatNameValueEntries(input["query"]);
    if (query) {
      inputBlocks.push({ type: "json", title: "Query", value: query });
    }
    const bodyJson = getStringField(input, "bodyJson");
    if (bodyJson) {
      if (isValidJsonString(bodyJson)) {
        try {
          inputBlocks.push({ type: "json", title: "Body", value: JSON.parse(bodyJson) });
        } catch {
          inputBlocks.push({ type: "code", title: "Body", content: bodyJson });
        }
      } else {
        inputBlocks.push({ type: "code", title: "Body", content: bodyJson });
      }
    }
  }

  return {
    inputBlocks,
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

function buildClankyResultDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const rows: ToolDetailRow[] = [];
  if (input) {
    appendRow(rows, "Start line", formatScalarValue(input["lineStart"]));
    appendRow(rows, "Max lines", formatScalarValue(input["maxLines"]));
    appendRow(rows, "Byte offset", formatScalarValue(input["byteOffset"]));
    appendRow(rows, "Max bytes", formatScalarValue(input["maxBytes"]));
  }
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

function buildClankyUiDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
  context: ToolMetaContext,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const clankyTool = resolveClankyToolName(tool.name, rawInput);
  const rows: ToolDetailRow[] = [];
  if (clankyTool === "clanky_get_ui_state") {
    appendRow(rows, "Action", "Read UI state");
    appendRow(rows, "Section", input ? getStringField(input, "section") : undefined);
  } else if (clankyTool === "clanky_get_client_performance_stats") {
    appendRow(rows, "Action", "Read performance stats");
    appendRow(rows, "Detail", input ? getStringField(input, "detail") : undefined);
  } else if (clankyTool === "clanky_ui_action") {
    const action = input && isRecord(input["action"]) ? input["action"] : undefined;
    const actionType = action ? getStringField(action, "type") : undefined;
    appendRow(rows, "Action", actionType ? actionType.replaceAll("_", " ") : "UI action");
    if (action) {
      appendRow(rows, "Kind", getStringField(action, "kind"));
      appendRow(rows, "Target", getDisplayIdentifier(getStringField(action, "target")));
      appendRow(rows, "Workspace", getDisplayIdentifier(getStringField(action, "workspace")));
      appendRow(rows, "File", formatOptionalPath(getStringField(action, "filePath"), context));
      appendRow(rows, "Command", getStringField(action, "command"));
      const sectionId = getStringField(action, "sectionId");
      if (sectionId) {
        appendRow(rows, "Section", formatClankySidebarSection(sectionId));
      }
    }
  }
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

function buildClankySecretDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const clankyTool = resolveClankyToolName(tool.name, rawInput);
  const rows: ToolDetailRow[] = [];
  appendRow(rows, "Action", clankyTool === "clanky_list_secrets" ? "List workspace secrets" : "Request secret");
  if (input) {
    appendRow(rows, "Label", getStringField(input, "label"));
    appendRow(rows, "Identifier", getDisplayIdentifier(getStringField(input, "identifier")));
    appendRow(rows, "Reason", getStringField(input, "reason"));
  }
  return {
    inputBlocks: rows.length > 0 ? [{ type: "rows", rows }] : [],
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

function buildAutomationResultDetails(
  rawInput: Record<string, unknown> | undefined,
  tool: ToolCallData,
): StructuredToolDetails {
  const input = rawInput ? unwrapToolInput(rawInput) : undefined;
  const inputBlocks: ToolDetailBlock[] = input && Object.keys(input).length > 0
    ? [{ type: "json", title: "Payload", value: input }]
    : [];
  return {
    inputBlocks,
    outputBlocks: buildClankyOutputBlocks(tool.output, tool.status),
  };
}

export function getStructuredToolDetails(tool: ToolCallData, context: ToolMetaContext = {}): StructuredToolDetails | null {
  const kind = inferToolKind(tool, context);

  if (kind === "apply_patch") {
    const patchText = getPatchInput(tool);
    return patchText ? buildApplyPatchDetails(patchText, tool) : null;
  }

  if (!isRecord(tool.input) || Object.keys(tool.input).length === 0) {
    switch (kind) {
      case "view":
      case "view_image":
        return buildViewDetails(undefined, tool, context);
      case "glob":
      case "rg":
        return buildFallbackSearchDetails(tool, context);
      case "subagent":
        return buildSubagentDetails(undefined, tool, context);
      case "background_task":
        return buildBackgroundTaskDetails(undefined, tool, context);
      case "ask_user":
        return buildAskUserDetails(undefined, tool);
      case "clanky_chat":
        return buildClankyChatDetails(undefined, tool);
      case "clanky_workspace":
        return buildClankyWorkspaceDetails(undefined, tool);
      case "clanky_server":
        return buildClankyServerDetails(undefined, tool);
      case "clanky_notification":
        return buildClankyNotificationDetails(undefined, tool);
      case "clanky_html":
        return buildClankyHtmlDetails(undefined, tool, context);
      case "clanky_operation":
        return buildClankyOperationDetails(undefined, tool);
      case "clanky_result":
        return buildClankyResultDetails(undefined, tool);
      case "clanky_ui":
        return buildClankyUiDetails(undefined, tool, context);
      case "clanky_secret":
        return buildClankySecretDetails(undefined, tool);
      case "automation_result":
        return buildAutomationResultDetails(undefined, tool);
      default:
        return null;
    }
  }

  switch (kind) {
    case "view":
    case "view_image":
      return buildViewDetails(tool.input, tool, context);
    case "edit":
      return null;
    case "glob":
      return buildGlobDetails(tool.input, tool, context);
    case "rg":
      return buildRgDetails(tool.input, tool, context);
    case "bash":
      return buildBashDetails(tool.input, tool, context);
    case "read_bash":
    case "write_bash":
      return buildShellIoDetails(tool.input, tool);
    case "background_task":
      return buildBackgroundTaskDetails(tool.input, tool, context);
    case "sql":
      return buildSqlDetails(tool.input, tool);
    case "github_mcp":
      return buildGitHubMcpDetails(tool.input, tool);
    case "web_fetch":
      return buildWebFetchDetails(tool.input, tool);
    case "web_search":
      return null;
    case "todo":
      return buildTodoDetails(tool.input, tool);
    case "skill":
      return buildSkillDetails(tool.input, tool);
    case "subagent":
      return buildSubagentDetails(tool.input, tool, context);
    case "ask_user":
      return buildAskUserDetails(tool.input, tool);
    case "clanky_chat":
      return buildClankyChatDetails(tool.input, tool);
    case "clanky_workspace":
      return buildClankyWorkspaceDetails(tool.input, tool);
    case "clanky_server":
      return buildClankyServerDetails(tool.input, tool);
    case "clanky_notification":
      return buildClankyNotificationDetails(tool.input, tool);
    case "clanky_html":
      return buildClankyHtmlDetails(tool.input, tool, context);
    case "clanky_operation":
      return buildClankyOperationDetails(tool.input, tool);
    case "clanky_result":
      return buildClankyResultDetails(tool.input, tool);
    case "clanky_ui":
      return buildClankyUiDetails(tool.input, tool, context);
    case "clanky_secret":
      return buildClankySecretDetails(tool.input, tool);
    case "automation_result":
      return buildAutomationResultDetails(tool.input, tool);
    case "unknown":
      return null;
  }
}
