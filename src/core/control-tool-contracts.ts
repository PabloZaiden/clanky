/**
 * Canonical application-control intents shared by all client adapters.
 */
import { z } from "zod";
import { CommandExecRequestSchema, CommandExecResultSchema } from "@/contracts/schemas/command-execution";
import { AgentProviderSchema, WorkspaceDescriptionSchema, WorkspaceTypeSchema } from "@/contracts/schemas/workspace";
import { BaseRefSchema, RepositoryNameSchema } from "@/contracts/schemas/repository-group";
import { CollaborationResourceIdSchema } from "@/contracts/schemas/collaboration";
import { ControlConfirmationDescriptionSchema } from "@/shared/control-interactions";
import { OmittedReceiptSchema, type ControlToolDefinition } from "@/contracts/schemas/control";
import { CompactChatSchema, CompactItemSchema, ConversationMessageSchema, ResourcePageSchema } from "@/contracts/schemas/resource-read";
import { AgentNotificationSchema, AgentNotificationResultSchema } from "@/contracts/schemas/agent-notifications";
import { AGENT_NOTIFICATION_INSTRUCTIONS } from "@/shared/agent-notifications";
import { HARNESS_ADAPTER_IDS } from "@/shared/harness-events";
import { isAgentSettings } from "@/shared";
import { HtmlRenderInputSchema } from "@/contracts/schemas/html-render";
import { HTML_LAYOUT_GUIDE, HTML_THEME_GUIDE, HtmlRenderReferenceSchema } from "@/shared/html-render";
import {
  CONTROL_RESULT_MAX_READ_BYTES,
  CONTROL_RESULT_MAX_READ_LINES,
} from "./control-tool-result-store";

const results = new WeakMap<z.ZodType, { schema: z.ZodType; envelope?: "operation" }>();
function withResult<T extends z.ZodType>(input: T, schema: z.ZodType, envelope?: "operation"): T {
  results.set(input, { schema, envelope });
  return input;
}
function operation<T extends z.ZodType>(input: T, data: z.ZodType = z.unknown()): T {
  return withResult(input, data, "operation");
}
export function controlResult(input: z.ZodType) {
  return results.get(input);
}

const knownSchemaKeysCache = new WeakMap<z.ZodType, ReadonlySet<string>>();

function collectJsonSchemaKeys(node: unknown, keys: Set<string>): void {
  if (!node || typeof node !== "object") return;
  const schema = node as Record<string, unknown>;
  if (schema["properties"] && typeof schema["properties"] === "object") {
    for (const [key, propSchema] of Object.entries(schema["properties"] as Record<string, unknown>)) {
      keys.add(key);
      collectJsonSchemaKeys(propSchema, keys);
    }
  }
  if (schema["items"]) collectJsonSchemaKeys(schema["items"], keys);
  for (const branchKey of ["anyOf", "oneOf", "allOf", "prefixItems"] as const) {
    const branches = schema[branchKey];
    if (Array.isArray(branches)) {
      for (const branch of branches) collectJsonSchemaKeys(branch, keys);
    }
  }
}

function getKnownSchemaKeys(schema?: z.ZodType): ReadonlySet<string> | null {
  if (!schema) return null;
  const cached = knownSchemaKeysCache.get(schema);
  if (cached) return cached;
  const keys = new Set<string>();
  collectJsonSchemaKeys(z.toJSONSchema(schema), keys);
  knownSchemaKeysCache.set(schema, keys);
  return keys;
}

function formatSafeIssuePath(path: PropertyKey[], knownKeys: ReadonlySet<string> | null): string {
  if (path.length === 0 || !knownKeys) return "";
  const segments: string[] = [];
  for (const segment of path) {
    if (typeof segment === "number") {
      segments.push(String(segment));
    } else if (typeof segment === "string" && knownKeys.has(segment)) {
      segments.push(segment);
    } else {
      segments.push("<field>");
    }
  }
  return segments.length > 0 ? `${segments.join(".")}: ` : "";
}

function formatZodIssueCodeMessage(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      return `expected ${issue.expected}`;
    case "unrecognized_keys":
      return "contains unrecognized parameter(s)";
    case "invalid_value": {
      const allowed = issue.values;
      if (
        Array.isArray(allowed)
        && allowed.length > 0
        && allowed.length <= 8
        && allowed.every((value) => (
          value === null
          || typeof value === "string"
          || typeof value === "number"
          || typeof value === "boolean"
        ))
      ) {
        return `expected one of ${allowed.map((value) => JSON.stringify(value)).join(", ")}`;
      }
      return "invalid value";
    }
    case "invalid_union":
      return "does not match an allowed type or shape";
    case "too_small":
      return typeof issue.minimum === "number" ? `must be at least ${issue.minimum}` : "value is too small";
    case "too_big":
      return typeof issue.maximum === "number" ? `must be at most ${issue.maximum}` : "value is too large";
    case "invalid_format":
      return "invalid format";
    case "not_multiple_of":
      return "must be a valid multiple";
    default:
      return "failed validation constraint";
  }
}

/**
 * Format safe, field-level validation feedback from issue codes and schema-known
 * paths without echoing raw submitted values or unrecognized key names.
 */
export function formatToolValidationError(error: z.ZodError | SyntaxError, schema?: z.ZodType): string {
  if (error instanceof SyntaxError) {
    return "Invalid JSON arguments. Pass a valid JSON object containing every required parameter explicitly.";
  }
  const knownKeys = getKnownSchemaKeys(schema);
  const issues = error.issues.slice(0, 5).map((issue) => (
    `${formatSafeIssuePath(issue.path, knownKeys)}${formatZodIssueCodeMessage(issue)}`
  ));
  const suffix = error.issues.length > 5 ? ` (+${error.issues.length - 5} more)` : "";
  const summary = `Invalid arguments: ${issues.join("; ")}${suffix}. Pass every required parameter explicitly (use null for unset nullable fields).`;
  return summary.length > 500 ? `${summary.slice(0, 497)}...` : summary;
}

const chatItem = CompactChatSchema.extend({
  voiceStatus: z.enum(["active", "idle", "done", "error"]).optional(),
});
export const ControlChatPageSchema = ResourcePageSchema.extend({
  items: z.array(chatItem),
  complete: z.boolean(),
});
export const ControlCompactPageSchema = ResourcePageSchema.extend({
  items: z.array(CompactItemSchema),
  complete: z.boolean(),
});
const overview = z.object({
  entries: z.array(chatItem.extend({ kind: z.literal("chat"), preview: z.unknown().optional() })),
  nextCursor: z.string().nullable(), complete: z.boolean(), limitPerKind: z.number(),
  coverage: z.array(z.object({ kind: z.string(), selectionComplete: z.boolean() })),
});
const commandResult = z.union([CommandExecResultSchema, OmittedReceiptSchema]);

const nullableText = z.string().trim().min(1).max(500).nullable();
const workspace = nullableText.describe("Workspace ID or exact name to filter or disambiguate by. Pass null when not filtering by workspace.");
const target = z.string().trim().min(1).max(500).describe("ID, exact name, or 'current' for the originating client's selected entity. Never guess an ambiguous name.");
const ToolModelConfigSchema = z.object({
  providerID: z.string().min(1, "providerID is required and must be a non-empty string").describe("Connected model provider ID (for example 'copilot', 'anthropic', or 'openai')."),
  modelID: z.string().min(1, "modelID is required and must be a non-empty string").describe("Model identifier within providerID."),
  variant: z.string().describe("Model variant name (for example 'thinking' or 'high'), or empty string '' for the default variant."),
}).strict();
const model = ToolModelConfigSchema.nullable().describe("Explicit model override ({ providerID, modelID, variant }). Pass null to use the target's most recently created chat model or default connected model.");
const confirmation = ControlConfirmationDescriptionSchema.nullable().describe(
  "One or two short plain-text sentences in the user's language describing the action for human confirmation when approval is enabled (no API paths, technical IDs, JSON, or credentials). Pass null when approval is disabled or not required.",
);
const message = z.string().trim().min(1).max(30_000).describe("Non-empty instruction text to send to the chat (1 to 30000 characters).");
const page = {
  cursor: z.string().min(1).max(4096).nullable().describe("Pagination cursor returned as nextCursor from a previous call. Pass null for the first page. Keep following non-null nextCursor values before treating a listing as complete."),
  limit: z.number().int().min(1).max(20).nullable().describe("Maximum number of items to return (integer from 1 to 20). Pass null for the default page size."),
};
const exactStatus = nullableText.describe(
  "Exact underlying raw chat status filter (for example 'streaming', 'waiting', 'idle', 'blocked', 'done', 'failed'). Pass null to include all statuses or when filtering by voiceStatus categories.",
);
const selection = { target, workspace };
const listing = { workspace, status: exactStatus, ...page };
const commandExecFields = {
  command: CommandExecRequestSchema.shape.command.describe("Executable name or path to run directly without a shell wrapper."),
  args: CommandExecRequestSchema.shape.args.unwrap().describe("Argument array passed directly to the executable. Pass [] when no arguments are needed."),
  cwd: CommandExecRequestSchema.shape.cwd.unwrap().nullable().describe("Working directory on the target execution host. Pass null to use the default directory."),
  timeoutMs: CommandExecRequestSchema.shape.timeoutMs.unwrap().nullable().describe("Execution timeout in milliseconds (positive integer). Pass null to run without a timeout."),
  confirmationDescription: confirmation,
};

const ToolRepositoryBasesSchema = z.array(z.object({
  repository: RepositoryNameSchema.describe("Direct child repository directory name inside the multi-git workspace."),
  ref: BaseRefSchema.describe("Full Git ref for the base branch, matching refs/heads/... or refs/remotes/...."),
  identity: z.string().min(1).max(256).nullable().describe("Repository identity string to match. Pass null unless disambiguating by identity."),
  useSelectedBranch: z.boolean().nullable().describe("Pass true to reuse the branch named by ref directly, false to create a new branch from ref, or null for the default behavior."),
}).strict()).max(512).refine(
  (values) => new Set(values.map(({ repository }) => repository)).size === values.length,
  "A repository can have only one base branch.",
).nullable().describe("Per-repository base branch overrides for multi-git workspaces. Pass null unless overriding repositories in a multi-git workspace.");

const ToolAgentConfigSchema = z.object({
  path: z.string().trim().min(1).max(16_384)
    .refine((value) => !value.includes("\0"), "Path cannot contain null bytes.")
    .nullable()
    .describe("Workspace-relative path to an agent.json, automation.json, or its folder. Pass null when using automationRunId."),
  automationRunId: CollaborationResourceIdSchema.nullable().describe("Automation run ID to load run context from. Pass null when using path."),
  automationStep: z.string().trim().min(1).max(500).nullable().describe("Step ID within automationRunId to scope context to. Pass null when using path or targeting the whole run."),
}).strict().superRefine((value, ctx) => {
  if (!value.path && !value.automationRunId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Provide either path or automationRunId in agentConfig.",
      path: ["path"],
    });
  }
  if (value.automationStep && !value.automationRunId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "automationStep requires automationRunId.",
      path: ["automationStep"],
    });
  }
}).nullable().describe(
  "Reusable agent config ({ path, automationRunId, automationStep }) to run this chat with scoped tools, skills, prompt, and preloaded context. Pass null for a standard chat.",
);

const ToolAgentSettingsSchema = z.object({
  adapter: z.enum(HARNESS_ADAPTER_IDS).describe("Native harness adapter: 'copilot', 'claude', 'codex', 'opencode2', or 'grok'."),
  provider: AgentProviderSchema.describe("Provider matching adapter: 'copilot' for copilot, 'claude' for claude, 'codex' for codex, 'opencode' for opencode2, or 'grok' for grok."),
}).strict().refine(isAgentSettings, {
  message: "The provider does not match the native adapter",
  path: ["provider"],
}).describe("Native agent adapter and matching provider for chats in this workspace.");

const ToolExecuteOperationSchema = z.object({
  operationId: z.string().min(1).max(500).describe("Exact operationId previously described via clanky_describe_operation."),
  parameters: z.array(z.object({
    name: z.string().min(1).max(100).describe("Path parameter name without leading colon (for example 'id')."),
    value: z.string().max(16_384).describe("String value for the path parameter."),
  }).strict()).max(16).describe("Path parameter substitutions as { name, value } entries. Pass [] when the operation has no path parameters."),
  query: z.array(z.object({
    name: z.string().min(1).max(100).describe("Query parameter name."),
    value: z.string().max(16_384).describe("String value for the query parameter."),
  }).strict()).max(32).describe("Query string parameters as { name, value } entries. Pass [] when no query parameters are needed."),
  bodyJson: z.string().max(40_000).nullable().describe("JSON-encoded request body string. Pass null when the operation has no body or when using bodyFile."),
  bodyFile: z.object({
    path: z.string().min(1).max(16_384).describe("Absolute file path on the admitted execution host."),
    contentType: z.string().min(1).max(500).describe("MIME content type for the file body (for example 'application/json' or 'application/octet-stream')."),
  }).strict().nullable().describe("Host file to send as the request body (JSON up to 1 MiB or streamed binary). Pass null when not using a body file."),
  headersFile: z.object({
    path: z.string().min(1).max(16_384).describe("Absolute path to the JSON headers file on the admitted execution host."),
  }).strict().nullable().describe("Host file containing a JSON string record of declared request headers (up to 40,000 bytes). Pass null when not using a headers file."),
  responseFile: z.object({
    path: z.string().min(1).max(16_384).describe("Absolute destination file path on the admitted execution host."),
    overwrite: z.boolean().describe("Pass true to overwrite an existing file at path, or false to fail if the file already exists."),
  }).strict().nullable().describe("Host file destination for saving binary or file output (mode 600). Pass null for ordinary inline JSON responses."),
  confirmationDescription: ControlConfirmationDescriptionSchema.nullable().describe(
    "For policy 'confirm', one or two short plain-text sentences in the user's language describing the exact action, named target, and consequences (no API paths, technical IDs, JSON, or credentials). Pass null for non-confirm operations.",
  ),
}).strict();

export const controlDirectSchemas = {
  clanky_recent_work: withResult(z.object({
    ...listing,
  }).strict(), overview),
  clanky_waiting_work: withResult(z.object({
    workspace, ...page,
  }).strict(), overview),
  clanky_list_chats: withResult(z.object({
    ...listing,
    name: nullableText.describe("Exact chat name filter. Pass null to list chats with any name."),
    parentChat: nullableText.describe("Parent chat ID, exact name, or 'current' to list that parent's dependent subagent chats instead of standalone chats. Pass null for standalone chats."),
  }).strict(), ControlChatPageSchema),
  clanky_read_chat: withResult(z.object({
    ...selection,
    range: z.enum(["latest", "earliest"]).describe("Which end of the conversation to read: 'latest' for the most recent messages, or 'earliest' for the start of history."),
    ...page,
  }).strict(), z.object({
    target: chatItem, section: z.literal("conversation"),
    content: ResourcePageSchema.extend({ items: z.array(ConversationMessageSchema) }),
    interactions: z.array(z.record(z.string(), z.unknown())),
  })),
  clanky_send_chat_message: operation(z.object({ ...selection, message }).strict()),
  clanky_steer_queued_chat_message: operation(z.object({
    ...selection,
    messageId: nullableText.describe("Exact ID of an already queued message to steer. Pass null only when exactly one message is queued."),
  }).strict(), z.object({
    chatId: z.string(), chatName: z.string().optional(), messageId: z.string(),
    admission: z.object({ status: z.string(), inputId: z.string(), code: z.string().optional() }).optional(),
    dataAvailable: z.literal(false).optional(),
  })),
  clanky_create_chat: operation(z.object({
    name: nullableText.describe("Display name for the new chat. Pass null to use an automatic name."),
    workspace: nullableText.describe("Workspace ID or exact name for a workspace chat. Pass null when creating a direct-host chat, or pass null for both workspace and host to use the current chat's workspace."),
    host: nullableText.describe("Execution host ID, exact name, or 'local' for a direct-host chat. Pass null when creating a workspace chat."),
    parentChat: nullableText.describe("Parent chat ID, exact name, or 'current' to attach this chat as a dependent subagent chat. Pass 'current' when delegating subtask work from this conversation so it appears in the parent's Activity view and stays out of Active Work and workspace chat lists. Pass null only when creating a standalone user chat. Cannot be combined with open: true."),
    adapter: z.enum(HARNESS_ADAPTER_IDS).nullable().describe("Harness adapter selection ('copilot', 'claude', 'codex', 'opencode2', or 'grok'). For workspace chats, pass an enabled adapter or null for the workspace default. For direct-host chats, pass an adapter or null to use the host's preferred harness."),
    directory: z.string().trim().min(1).max(16_384).nullable().describe("Working directory path. Required for direct-host chats; pass null for workspace chats to use the workspace directory."),
    model,
    useWorktree: z.boolean().nullable().describe("For Git workspaces, pass true to create an isolated worktree, false to use the main checkout, or null for the workspace default. Pass null for direct-host chats."),
    baseBranch: nullableText.describe("Base Git branch name when useWorktree is true on a single-repo Git workspace. Pass null to use the current branch or when not using a worktree."),
    repositoryBases: ToolRepositoryBasesSchema,
    agentConfig: ToolAgentConfigSchema,
    startWithPlan: z.boolean().describe("Pass true to start the chat in plan mode, or false for normal execution."),
    initialMessage: z.string().trim().min(1).max(30_000).nullable().describe("First message to send immediately after chat creation. Pass null to create the chat without sending an initial message."),
    open: z.boolean().describe("Pass true to open the new standalone chat in the originating browser tab after creation, or false to leave navigation unchanged. Must be false when parentChat is set."),
    confirmationDescription: confirmation,
    afterCreationDescription: ControlConfirmationDescriptionSchema.nullable().describe(
      "Required for initialMessage/open when approval is enabled: short plain-text description in the user's language of these exact follow-on actions, shown together with creation for approval. Pass null when approval is disabled or when both initialMessage is null and open is false.",
    ),
  }).strict(), z.union([CompactItemSchema, z.object({ creation: CompactItemSchema, message: z.unknown(), open: z.unknown() })])),
  clanky_interrupt_chat: operation(z.object({ ...selection }).strict()),
  clanky_update_chat_lifecycle: operation(z.object({
    ...selection,
    action: z.enum(["mark_done", "move_to_trash"]).describe(
      "Lifecycle action: 'mark_done' marks the standalone chat done (stopping active dependent subagent chats), or 'move_to_trash' stops work and moves the chat and its dependent subagent chats to 30-day recoverable Trash.",
    ),
    confirmationDescription: ControlConfirmationDescriptionSchema.nullable().describe(
      "For move_to_trash, describe the named chat, stopped active work, and 30-day recoverable Trash behavior. Required when approval is enabled; pass null for mark_done or when approval is disabled.",
    ),
  }).strict()),
  clanky_respond_chat_interaction: operation(z.object({
    ...selection,
    kind: z.enum(["question", "permission"]).describe("Interaction type to respond to: 'question' (supply answers, set decision: null) or 'permission' (supply decision, set answers: null)."),
    requestId: nullableText.describe("Exact pending interaction requestId. Pass null only when there is a single unambiguous pending interaction of that kind."),
    answers: z.array(z.array(z.string().min(1).max(10_000)).max(100)).min(1).max(100).nullable().describe("Answers to each prompt when kind is 'question' (array of string arrays, one inner array per question). Pass null when kind is 'permission'."),
    decision: z.enum(["allow", "deny"]).nullable().describe("Permission decision ('allow' or 'deny') when kind is 'permission'. Pass null when kind is 'question'."),
    confirmationDescription: confirmation,
  }).strict()),
  clanky_list_workspaces: withResult(z.object({ ...page }).strict(), ControlCompactPageSchema),
  clanky_list_servers: withResult(z.object({ ...page }).strict(), ControlCompactPageSchema),
  clanky_create_workspace: operation(z.object({
    name: z.string().trim().min(1).max(100).describe("Display name for the new workspace (1 to 100 characters)."),
    description: WorkspaceDescriptionSchema.nullable().describe("Short description of the workspace's purpose and scope (up to 1000 characters). Pass null if none."),
    host: target.describe("Execution host ID, exact name, 'local', or 'current' where the workspace directory lives."),
    directory: z.string().trim().min(1).max(16_384).describe("Absolute directory path on the selected execution host."),
    agent: ToolAgentSettingsSchema,
    workspaceType: WorkspaceTypeSchema.describe("Workspace repository layout: 'git' for a single Git repository, 'directory' for a plain folder, or 'multi-git' for a folder containing multiple Git repositories."),
    allowWorktrees: z.boolean().nullable().describe("Pass true to allow Git worktrees, false to disable them, or null for the default."),
    allowClankyContext: z.boolean().nullable().describe("Pass true to allow Clanky control context in chats, false to disable it, or null for the default."),
    confirmationDescription: confirmation,
  }).strict(), CompactItemSchema),
  clanky_exec_workspace: operation(z.object({
    workspace: target.describe("Workspace ID, exact name, or 'current' selecting the target execution host."),
    ...commandExecFields,
  }).strict(), commandResult),
  clanky_exec_server: operation(z.object({
    host: target.describe("Execution host ID, exact name, 'local', or 'current'."),
    ...commandExecFields,
  }).strict(), commandResult),
};

export type DirectToolName = keyof typeof controlDirectSchemas;
export type DirectToolInput<T extends DirectToolName> = z.infer<typeof controlDirectSchemas[T]>;

export const controlDirectDescriptions: Record<DirectToolName, string> = {
  clanky_recent_work: "Recent authorized chats ordered by real activity, with raw status, Voice status category and literal last-exchange previews. For chats, voiceStatus is active for streaming/waiting, idle for idle/blocked, done for done, and error for all other chat statuses. Check complete and follow non-null nextCursor before presenting results as complete. Direct: no discovery.",
  clanky_waiting_work: "Chats needing the user: pending questions and permissions. Includes actionable pending interactions, raw status and voiceStatus using the same chat categories as clanky_recent_work. Unavailable state is explicit. Check complete and follow non-null nextCursor before presenting results as complete. Direct, no discovery.",
  clanky_list_chats: "List compact standalone chats by workspace, exact name and raw status, activity ordered — or pass parentChat (ID, exact name, or 'current') to list a parent chat's dependent subagent chats. Each item retains status and includes voiceStatus: active for streaming/waiting, idle for idle/blocked, done for done, error for starting/interrupting/reconnecting/stopped/failed. Pass status: null for Voice-category queries; do not filter active chats using a made-up raw status such as working. Returns complete: false with a non-null nextCursor when more items remain; never treat or report a listing as complete while nextCursor is non-null. Direct, no discovery.",
  clanky_read_chat: "Read a named/ID/current chat's raw status, Voice status category, pending interactions and literal conversation together. For current, also returns the linked automation folder or run and step when present. range: 'latest' selects the final messages directly; range: 'earliest' starts history. Follow non-null nextCursor for the selected range before treating history as complete. Direct, no discovery.",
  clanky_send_chat_message: "Send one instruction to an existing named/ID/current chat. Resolves the target internally. Reports admission, not completed work. Never replay an uncertain mutation. Direct, no discovery.",
  clanky_steer_queued_chat_message: "Steer one existing queued chat message into a streaming native execution; this does not send new content. If messageId is null, proceeds only when exactly one message is queued. When several are queued, choose one of the returned candidates and pass its messageId. Reports native admission, not delivery or completion. Direct, no discovery.",
  clanky_create_chat: "Create a workspace or direct-host chat with real models/defaults. Choose workspace OR host (set the other to null). Pass parentChat: 'current' (or a parent chat ID/exact name) when spawning a delegated subagent chat so it stays under the parent chat's Activity view and inherits its lifecycle instead of appearing in Active Work or workspace chat lists; pass parentChat: null only for standalone user chats (open: true is not allowed with parentChat). adapter selects the harness independently of model.providerID (an enabled workspace adapter or direct-host adapter; pass null for the workspace default or host's preferred harness). initialMessage and open run after successful creation and are included in its confirmation when the user's approval setting is enabled. Direct, no discovery.",
  clanky_interrupt_chat: "Interrupt an active named/ID/current chat. Stopping voice is different. Direct, no discovery.",
  clanky_update_chat_lifecycle: "Change a standalone chat's lifecycle only: mark_done uses the supported done action (does not interrupt the parent's own busy work, but stops active dependent subagent chats); move_to_trash stops work and moves the chat and its dependent subagent chats to Trash recoverable for 30 days. Trash confirmation follows the user's approval setting. Never set runtime statuses or permanently purge. Automation and subagent chats are not supported directly. Direct, no discovery.",
  clanky_respond_chat_interaction: "Answer a pending chat question (answers) or decide permission (decision). requestId: null selects only an unambiguous pending interaction. Permission decisions follow the user's approval setting. Direct, no discovery.",
  clanky_list_workspaces: "List owned workspace metadata, descriptions, and execution context. Returns complete: false with a non-null nextCursor when more workspaces remain; follow nextCursor until null before treating the list as complete. Direct, no discovery.",
  clanky_list_servers: "List available local and Mesh execution hosts, known capabilities and availability without probing. Returns complete: false with a non-null nextCursor when more hosts remain; follow nextCursor until null before treating the list as complete. Direct, no discovery.",
  clanky_create_workspace: "Create a workspace at an explicit directory on an exact host ID/name. Explicit adapter/provider and supported repository type. Uses the selected host, never server-local path guesses. Confirmation follows the user's approval setting. Direct, no discovery.",
  clanky_exec_workspace: "Execute one bounded, non-interactive command on the host selected by a workspace (by workspace ID, exact name, or 'current'). Invokes the executable with separate args without a shell wrapper. Confirmation follows the user's approval setting. Direct, no discovery.",
  clanky_exec_server: "Execute one bounded, non-interactive command on a registered local or Mesh execution host (by host ID, exact name, 'local', or 'current'). Invokes the executable with separate args without a shell wrapper. Confirmation follows the user's approval setting. Direct, no discovery.",
};

export const controlToolSchemas = {
  ...controlDirectSchemas,
  clanky_send_notification: withResult(AgentNotificationSchema, AgentNotificationResultSchema),
  clanky_html_render: withResult(HtmlRenderInputSchema, z.object({ ok: z.literal(true), htmlRender: HtmlRenderReferenceSchema })),
  clanky_list_operations: withResult(z.object({}).strict(), z.object({
    columns: z.array(z.string()), operations: z.array(z.array(z.string())), total: z.number(),
  })),
  clanky_find_operations: withResult(z.object({
    text: z.string().max(500).describe("Space-separated literal words to match against operations. Pass empty string '' to list a page without keyword filtering."),
    domain: z.string().max(100).nullable().describe("Exact API domain filter (for example 'chats' or 'workspaces'). Pass null for all domains."),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).nullable().describe("HTTP method filter. Pass null for all methods."),
    cursor: z.number().int().nonnegative().max(10_000).nullable().describe("Numeric pagination cursor from a previous nextCursor response. Pass null for the first page."),
  }).strict(), z.object({
    operations: z.array(z.object({ operationId: z.string(), description: z.string(), policy: z.string() })),
    nextCursor: z.number().nullable(),
  })),
  clanky_describe_operation: withResult(z.object({
    operationId: z.string().min(1).max(500).describe("Exact operationId from clanky_list_operations or clanky_find_operations (for example 'GET /api/chats')."),
    section: z.enum(["overview", "query", "body", "response"]).nullable().describe("Contract section to read ('overview', 'query', 'body', or 'response'). Pass null to read the default overview."),
    cursor: z.string().max(4096).nullable().describe("Pagination cursor from a previous nextCursor response for large schemas. Pass null for the first chunk."),
  }).strict(), z.record(z.string(), z.unknown()).nullable()),
  clanky_execute_operation: operation(ToolExecuteOperationSchema),
  clanky_read_tool_result: withResult(z.object({
    artifactId: z.string().trim().min(1).max(200).describe("Artifact ID returned in a storedAsArtifact tool result envelope."),
    byteOffset: z.number().int().min(0).nullable().describe("0-based UTF-8 byte offset to read from. Pass null to start at 0 or when using lineStart; do not combine with lineStart."),
    maxBytes: z.number().int().min(1).max(CONTROL_RESULT_MAX_READ_BYTES).nullable().describe("Maximum UTF-8 bytes to return in this chunk. Pass null for the default chunk size."),
    lineStart: z.number().int().min(1).nullable().describe("1-based starting line number to read from. Pass null to read by byteOffset instead."),
    maxLines: z.number().int().min(1).max(CONTROL_RESULT_MAX_READ_LINES).nullable().describe("Maximum lines to return when lineStart is provided (bounded by maxBytes). Pass null for the default."),
  }).strict(), z.object({
    ok: z.literal(true),
    artifactId: z.string(),
    toolName: z.string(),
    contentType: z.literal("application/json"),
    totalBytes: z.number().int(),
    totalLines: z.number().int(),
    byteOffset: z.number().int(),
    returnedBytes: z.number().int(),
    nextByteOffset: z.number().int().nullable(),
    eof: z.boolean(),
    content: z.string(),
    lineStart: z.number().int().optional(),
    returnedLines: z.number().int().optional(),
    nextLine: z.number().int().nullable().optional(),
    lineTruncated: z.boolean().optional(),
  })),
};

export type ControlToolName = keyof typeof controlToolSchemas;
export type ControlToolInput<T extends ControlToolName> = z.input<typeof controlToolSchemas[T]>;

export function toolMethod(name: string) {
  return name.replace(/^clanky_/, "").replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

export const controlToolDescriptions: Record<ControlToolName, string> = {
  ...controlDirectDescriptions,
  clanky_html_render: "Publish one persistent inline HTML artifact in this conversation. Supply exactly one of html or path on this chat's execution host, a short accessible title, and an estimated initial height in CSS pixels; the viewer adjusts the live height. The user sees the interactive page. Publication survives reload and source-file removal. Each call creates a new revision in the timeline; do not retry an uncertain publication. "
    + HTML_LAYOUT_GUIDE + " " + HTML_THEME_GUIDE
    + " Local images (including SVG) in img/src, source/srcset, SVG image href, and CSS url() are embedded; file HTML resolves relative images beside that file, inline HTML uses the chat working directory. Use attachment:<filename> for an unambiguous original chat attachment, or attachment:<messageId>/<attachmentId>. Images must be readable actual browser images, at most 10 MiB each, 64 local references and 25 MiB prepared HTML. Unresolved local resources reject publication. External URLs remain external and are loaded directly by the browser; Clanky does not download them. Scripts and forms run in an iframe sandbox without same-origin access or a Clanky tool bridge. No development server is needed.",
  clanky_send_notification: "Send one text notification to the user's configured webhook using its saved Listen or custom JSON payload. "
    + AGENT_NOTIFICATION_INSTRUCTIONS
    + " Supply title, shortDescription and markdownContent; never supply a webhook URL. "
    + "Returns webhook acceptance, not human receipt. Direct, no discovery or extra approval.",
  clanky_list_operations: "Get the complete authorized operation index in one call, without schemas or pagination. columns names the fields in each operations row: operationId, policy, description. Broad configuration reads omit sensitive fields; dedicated secret endpoints (such as /api/voice/settings/api-key, /api/voice/settings/live-api-key, /api/preferences/notifications/webhook-url, /api/workspaces/:id/mcp-servers/:serverId/credentials, and /api/workspaces/:id/secrets/:secretId/value) return only their documented secret JSON inline. Descriptions are abbreviated; describe the selected operation for its exact inputs, responseSchema, and consequences. Prefer this index over repeated keyword searches for uncovered intents. Direct tools need no discovery.",
  clanky_find_operations: "Filtered lookup for intents not covered by a direct tool. Matches all words literally, with optional domain/method filters. Empty text lists a page; follow nextCursor. Use clanky_list_operations for the complete compact index in one call instead of repeated keyword guesses.",
  clanky_describe_operation: "Read the exact contract (parameters, querySchema, requestSchema, responseSchema) and risk/completion policy. Start with section/cursor null; if contractSections are returned, read query/body/response separately. Content parts identify JSON paths; continue with nextCursor until null to obtain the complete schema.",
  clanky_execute_operation: "Execute a described API operation with exact parameters/query and bodyJson (null without a body). Authorized JSON operations accept configuration and credential fields directly in bodyJson and return their documented JSON inline. General-access workspace executions can also use absolute paths on their admitted execution host: bodyFile freezes streamed raw bytes or JSON (at most 1 MiB) instead of bodyJson; headersFile freezes a JSON string record (at most 40,000 bytes) of only the described requestHeaders; responseFile saves binary/file output with mode 600 and returns its path, bytes and content type. Obey bodyFileRequired and responseFileRequired when declared (binary/streamed transfers). Files are frozen before human review; overwrite requires explicit permission. Ordinary JSON reads select compact pages or literal history. Follow nextCursor with the same read, filters and public body; section=details and item read original rows. Content parts contain JSON paths/offsets, not summaries. For policy confirm, supply confirmationDescription: one or two short plain-text sentences in the user's language describing the exact action, named target and consequences. No API paths, technical identifiers, JSON or credentials. Use null for other policies. Confirm-class actions await a visual decision only when the user's approval setting is enabled. Inspect pending/completion status. Mutations are never retried automatically.",
  clanky_read_tool_result: "Read chunks of a large tool result stored as a session artifact (when a tool returned storedAsArtifact: true with an artifactId). Supports lossless UTF-8 byte ranges (byteOffset, maxBytes) or line ranges (lineStart, maxLines). Follow nextByteOffset or nextLine until eof is true. Scoped strictly to artifacts created in this control session.",
};

export const controlToolDefinitions: ControlToolDefinition[] = Object.entries(controlToolSchemas).map(([name, schema]) => {
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(schema, { io: "input" });
  return { name, description: controlToolDescriptions[name as ControlToolName], inputSchema };
});

export function isControlToolName(name: string): name is ControlToolName {
  return Object.hasOwn(controlToolSchemas, name);
}
