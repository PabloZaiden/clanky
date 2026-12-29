/**
 * Canonical application-control intents shared by all client adapters.
 */
import { z } from "zod";
import { ModelConfigSchema } from "@/contracts/schemas/model";
import { CommandExecRequestSchema, CommandExecResultSchema } from "@/contracts/schemas/command-execution";
import { AgentSettingsSchema, WorkspaceDescriptionSchema, WorkspaceTypeSchema } from "@/contracts/schemas/workspace";
import { ChatRepositoryBasesSchema } from "@/contracts/schemas/repository-group";
import { ChatAgentConfigInputSchema } from "@/contracts/schemas/agent-profile";
import { ControlConfirmationDescriptionSchema } from "@/shared/control-interactions";
import { ExecuteOperationSchema, OmittedReceiptSchema, type ControlToolDefinition } from "@/contracts/schemas/control";
import { CompactChatSchema, CompactItemSchema, ConversationMessageSchema, ResourcePageSchema } from "@/contracts/schemas/resource-read";
import { AgentNotificationSchema, AgentNotificationResultSchema } from "@/contracts/schemas/agent-notifications";
import { AGENT_NOTIFICATION_INSTRUCTIONS } from "@/shared/agent-notifications";
import { HARNESS_ADAPTER_IDS } from "@/shared/harness-events";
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
const chatItem = CompactChatSchema.extend({
  voiceStatus: z.enum(["active", "idle", "done", "error"]).optional(),
});
export const ControlChatPageSchema = ResourcePageSchema.extend({ items: z.array(chatItem) });
const compactPage = ResourcePageSchema.extend({ items: z.array(CompactItemSchema) });
const overview = z.object({
  entries: z.array(chatItem.extend({ kind: z.literal("chat"), preview: z.unknown().optional() })),
  nextCursor: z.string().nullable(), complete: z.boolean(), limitPerKind: z.number(),
  coverage: z.array(z.object({ kind: z.string(), selectionComplete: z.boolean() })),
});
const commandResult = z.union([CommandExecResultSchema, OmittedReceiptSchema]);

const optionalText = z.string().trim().min(1).max(500).nullable().default(null);
const workspace = optionalText.describe("Workspace ID or exact name; null means no workspace filter.");
const target = z.string().trim().min(1).max(500).describe("ID, exact name, or 'current' for the originating client's selected entity. Never guess an ambiguous name.");
const model = ModelConfigSchema.nullable().default(null).describe("Explicit model override; null uses the target's most recently created chat model or default connected model.");
const confirmation = ControlConfirmationDescriptionSchema.nullable().default(null);
const message = z.string().trim().min(1).max(30_000);
const page = {
  cursor: z.string().min(1).max(4096).nullable().default(null),
  limit: z.number().int().min(1).max(20).nullable().default(null),
};
const exactStatus = optionalText.describe(
  "Exact underlying status filter. Leave null for Voice categories; use the returned voiceStatus field.",
);
const selection = { target, workspace };
const listing = { workspace, status: exactStatus, ...page };
const commandExecFields = {
  command: CommandExecRequestSchema.shape.command.describe("Executable name or path to run directly without a shell wrapper."),
  args: CommandExecRequestSchema.shape.args.describe("Argument array passed directly to the executable."),
  cwd: CommandExecRequestSchema.shape.cwd.unwrap().nullable().default(null).describe("Optional working directory on the target execution host; null uses the default directory."),
  timeoutMs: CommandExecRequestSchema.shape.timeoutMs.unwrap().nullable().default(null).describe("Optional execution timeout in milliseconds; null runs without a timeout."),
  confirmationDescription: confirmation,
};

export const controlDirectSchemas = {
  clanky_recent_work: withResult(z.object({
    ...listing,
  }).strict(), overview),
  clanky_waiting_work: withResult(z.object({
    workspace, ...page,
  }).strict(), overview),
  clanky_list_chats: withResult(z.object({
    ...listing,
    name: optionalText,
    parentChat: optionalText.describe("Parent chat ID, exact name, or 'current' to list that parent's dependent subagent chats instead of standalone chats. Leave null for standalone chats."),
  }).strict(), ControlChatPageSchema),
  clanky_read_chat: withResult(z.object({
    ...selection, range: z.enum(["latest", "earliest"]).default("latest"), ...page,
  }).strict(), z.object({
    target: chatItem, section: z.literal("conversation"),
    content: ResourcePageSchema.extend({ items: z.array(ConversationMessageSchema) }),
    interactions: z.array(z.record(z.string(), z.unknown())),
  })),
  clanky_send_chat_message: operation(z.object({ ...selection, message }).strict()),
  clanky_steer_queued_chat_message: operation(z.object({
    ...selection,
    messageId: optionalText.describe("Exact ID of an already queued message; null selects only when exactly one message is queued."),
  }).strict(), z.object({
    chatId: z.string(), chatName: z.string().optional(), messageId: z.string(),
    admission: z.object({ status: z.string(), inputId: z.string(), code: z.string().optional() }).optional(),
    dataAvailable: z.literal(false).optional(),
  })),
  clanky_create_chat: operation(z.object({
    name: optionalText, workspace, host: optionalText,
    parentChat: optionalText.describe("Parent chat ID, exact name, or 'current' to attach this chat as a dependent subagent chat. Pass 'current' when delegating subtask work from this conversation so it appears in the parent's Activity view and stays out of Active Work and workspace chat lists. Leave null only when creating a standalone user chat. Cannot be combined with open: true."),
    adapter: z.enum(HARNESS_ADAPTER_IDS).nullable().default(null).describe("Direct-host harness selection; null uses the host's preferred harness. Workspace chats use their workspace adapter."),
    directory: z.string().trim().min(1).max(16_384).nullable().default(null),
    model, useWorktree: z.boolean().nullable().default(null), baseBranch: optionalText,
    repositoryBases: ChatRepositoryBasesSchema.nullable().default(null),
    agentConfig: ChatAgentConfigInputSchema.nullable().default(null).describe("Optional reusable agent config (path to an agent.json/automation.json or directory, or automationRunId + optional automationStep) to run this chat with scoped tools, skills, prompt, and preloaded context."),
    startWithPlan: z.boolean().default(false),
    initialMessage: message.nullable().default(null), open: z.boolean().default(false),
    confirmationDescription: confirmation,
    afterCreationDescription: confirmation.describe("Required for initialMessage/open when approval is enabled: short plain-text description in the user's language of these exact follow-on actions, shown together with creation for approval. Null is allowed when approval is disabled."),
  }).strict(), z.union([CompactItemSchema, z.object({ creation: CompactItemSchema, message: z.unknown(), open: z.unknown() })])),
  clanky_interrupt_chat: operation(z.object({ ...selection }).strict()),
  clanky_update_chat_lifecycle: operation(z.object({
    ...selection,
    action: z.enum(["mark_done", "move_to_trash"]),
    confirmationDescription: confirmation.describe(
      "For move_to_trash, describe the named chat, stopped active work and 30-day recoverable Trash behavior. Required when confirmation is enabled; null is allowed when it is disabled or for mark_done.",
    ),
  }).strict()),
  clanky_respond_chat_interaction: operation(z.object({
    ...selection, kind: z.enum(["question", "permission"]), requestId: optionalText,
    answers: z.array(z.array(z.string().min(1).max(10_000)).max(100)).min(1).max(100).nullable().default(null),
    decision: z.enum(["allow", "deny"]).nullable().default(null),
    confirmationDescription: confirmation,
  }).strict()),
  clanky_list_workspaces: withResult(z.object({ ...page }).strict(), compactPage),
  clanky_list_servers: withResult(z.object({ ...page }).strict(), compactPage),
  clanky_create_workspace: operation(z.object({
    name: z.string().trim().min(1).max(100),
    description: WorkspaceDescriptionSchema.nullable().default(null).describe("Optional short description of the workspace's purpose and scope."),
    host: target, directory: z.string().trim().min(1).max(16_384),
    agent: AgentSettingsSchema, workspaceType: WorkspaceTypeSchema.default("git"),
    allowWorktrees: z.boolean().nullable().default(null),
    allowClankyContext: z.boolean().nullable().default(null),
    confirmationDescription: confirmation,
  }).strict(), CompactItemSchema),
  clanky_exec_workspace: operation(z.object({
    workspace: target,
    ...commandExecFields,
  }).strict(), commandResult),
  clanky_exec_server: operation(z.object({
    host: target,
    ...commandExecFields,
  }).strict(), commandResult),
};

export type DirectToolName = keyof typeof controlDirectSchemas;
export type DirectToolInput<T extends DirectToolName> = z.infer<typeof controlDirectSchemas[T]>;

export const controlDirectDescriptions: Record<DirectToolName, string> = {
  clanky_recent_work: "Recent authorized chats ordered by real activity, with raw status, Voice status category and literal last-exchange previews. For chats, voiceStatus is active for streaming/waiting, idle for idle/blocked, done for done, and error for all other chat statuses. Direct: no discovery. Cursor continues the selected chats.",
  clanky_waiting_work: "Chats needing the user: pending questions and permissions. Includes actionable pending interactions, raw status and voiceStatus using the same chat categories as clanky_recent_work. Unavailable state is explicit. Direct, no discovery.",
  clanky_list_chats: "List compact standalone chats by workspace, exact name and raw status, activity ordered — or pass parentChat (ID, exact name, or 'current') to list a parent chat's dependent subagent chats. Each item retains status and includes voiceStatus: active for streaming/waiting, idle for idle/blocked, done for done, error for starting/interrupting/reconnecting/stopped/failed. Leave status null for Voice-category queries; do not filter active chats using a made-up raw status such as working. Direct, no discovery.",
  clanky_read_chat: "Read a named/ID/current chat's raw status, Voice status category, pending interactions and literal conversation together. For current, also returns the linked automation folder or run and step when present. latest selects the final messages directly; earliest starts history. Follow cursor for the selected range. Direct, no discovery.",
  clanky_send_chat_message: "Send one instruction to an existing named/ID/current chat. Resolves the target internally. Reports admission, not completed work. Never replay an uncertain mutation. Direct, no discovery.",
  clanky_steer_queued_chat_message: "Steer one existing queued chat message into a streaming native execution; this does not send new content. If messageId is null, proceeds only when exactly one message is queued. When several are queued, choose one of the returned candidates and pass its messageId. Reports native admission, not delivery or completion. Direct, no discovery.",
  clanky_create_chat: "Create a workspace or direct-host chat with real models/defaults. Choose workspace OR host. Pass parentChat: 'current' (or a parent chat ID/exact name) when spawning a delegated subagent chat so it stays under the parent chat's Activity view and inherits its lifecycle instead of appearing in Active Work or workspace chat lists; leave parentChat null only for standalone user chats (open: true is not allowed with parentChat). Direct-host adapter selects the harness independently of model.providerID; null uses the host's preferred harness. Optional initialMessage/open run after successful creation and are included in its confirmation when the user's approval setting is enabled. Direct, no discovery.",
  clanky_interrupt_chat: "Interrupt an active named/ID/current chat. Stopping voice is different. Direct, no discovery.",
  clanky_update_chat_lifecycle: "Change a standalone chat's lifecycle only: mark_done uses the supported done action (does not interrupt the parent's own busy work, but stops active dependent subagent chats); move_to_trash stops work and moves the chat and its dependent subagent chats to Trash recoverable for 30 days. Trash confirmation follows the user's approval setting. Never set runtime statuses or permanently purge. Automation and subagent chats are not supported directly. Direct, no discovery.",
  clanky_respond_chat_interaction: "Answer a pending chat question (answers) or decide permission (decision). requestId=null selects only an unambiguous pending interaction. Permission decisions follow the user's approval setting. Direct, no discovery.",
  clanky_list_workspaces: "List owned workspace metadata, descriptions, and execution context. Direct, no discovery.",
  clanky_list_servers: "List available local and Mesh execution hosts, known capabilities and availability without probing. Direct, no discovery.",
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
    text: z.string().max(500),
    domain: z.string().max(100).nullable(),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).nullable(),
    cursor: z.number().int().nonnegative().max(10_000).nullable(),
  }).strict(), z.object({
    operations: z.array(z.object({ operationId: z.string(), description: z.string(), policy: z.string() })),
    nextCursor: z.number().nullable(),
  })),
  clanky_describe_operation: withResult(z.object({
    operationId: z.string().min(1).max(500),
    section: z.enum(["overview", "query", "body", "response"]).nullable().default(null),
    cursor: z.string().max(4096).nullable().default(null),
  }).strict(), z.record(z.string(), z.unknown()).nullable()),
  clanky_execute_operation: operation(ExecuteOperationSchema.extend({
    confirmationDescription: ControlConfirmationDescriptionSchema.nullable(),
  })),
  clanky_read_tool_result: withResult(z.object({
    artifactId: z.string().trim().min(1).max(200).describe("Artifact ID returned in a storedAsArtifact tool result envelope."),
    byteOffset: z.number().int().min(0).nullable().default(null).describe("0-based UTF-8 byte offset to read from; null starts at 0. Do not combine with lineStart."),
    maxBytes: z.number().int().min(1).max(CONTROL_RESULT_MAX_READ_BYTES).nullable().default(null).describe("Maximum UTF-8 bytes to return in this chunk; null uses the default chunk size."),
    lineStart: z.number().int().min(1).nullable().default(null).describe("1-based starting line number to read from; null reads by byteOffset."),
    maxLines: z.number().int().min(1).max(CONTROL_RESULT_MAX_READ_LINES).nullable().default(null).describe("Maximum lines to return when lineStart is provided; bounded by maxBytes."),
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
  clanky_list_operations: "Get the complete authorized operation index in one call, without schemas or pagination. columns names the fields in each operations row: operationId, policy, description. Broad configuration reads omit sensitive fields; dedicated secret endpoints (such as /api/voice/settings/api-key, /api/voice/settings/live-api-key, /api/preferences/notifications/webhook-url, /api/workspaces/:id/mcp-servers/:serverId/credentials, and /api/workspaces/:id/secrets/:secretId/value) return only their documented secret JSON inline. Descriptions are abbreviated; describe the selected operation for its exact inputs, responseSchema, and consequences. Prefer this index over repeated keyword searches for uncovered intents. Direct tools need no discovery. In Live Voice call this tool alone.",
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
