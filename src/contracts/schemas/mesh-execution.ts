import { z } from "zod";
import {
  MESH_EXECUTION_CHANNEL,
  MESH_HARNESS_CHANNEL,
  MESH_EXECUTION_OPERATIONS,
  MESH_EXECUTION_MAX_RPC_TIMEOUT_MS,
  MESH_EXECUTION_MAX_RESULT_BYTES,
  MESH_EXECUTION_CONTROL_VERSION,
} from "@/shared/mesh-execution";
import { MeshProtocolVersionSchema } from "./mesh-protocol";
import { AgentProviderSchema } from "./workspace";
import { GIT_COMMAND_SCOPES } from "@/shared/execution-host";
import { HARNESS_ADAPTER_IDS } from "@/shared/harness-events";
import { HarnessConversationBindingSchema } from "./harness";
import { WorkerMcpOperationSchema } from "./workspace-mcp";
import { WorkerProviderAuthOperationSchema } from "./provider-auth";
import { WorkerCliSessionOperationSchema } from "./cli-session-import";

const MeshExecutionPathSchema = z.string().min(1).max(16_384);
const MeshExecutionProtocolVersionSchema = MeshProtocolVersionSchema;

export const MeshDirectoryTreeResultSchema = z.array(z.object({
  path: MeshExecutionPathSchema.refine((path) => !path.includes("\0")),
  kind: z.enum(["file", "directory"]),
  isSymbolicLink: z.boolean(),
}));

export const MeshExecutionSessionRequestSchema = z.object({
  protocolVersion: MeshExecutionProtocolVersionSchema,
  requestId: z.string().trim().min(1).max(200),
  callerNodeId: z.string().trim().min(1).max(200),
  callerPublicKey: z.string().min(1).max(16_384),
  callerFingerprint: z.string().trim().min(1).max(200),
  callerEncryptionPublicKey: z.string().min(1).max(16_384),
  targetNodeId: z.string().trim().min(1).max(200),
  workspaceId: z.string().trim().min(1).max(200),
  directory: MeshExecutionPathSchema,
  provider: AgentProviderSchema,
  channel: z.enum([MESH_EXECUTION_CHANNEL, MESH_HARNESS_CHANNEL]),
  adapter: z.enum(HARNESS_ADAPTER_IDS).optional(),
  ownerId: z.string().min(1).max(200).optional(),
  environment: z.record(z.string(), z.string()).optional(),
  controlTools: z.literal(MESH_EXECUTION_CONTROL_VERSION).optional(),
  workspaceMcp: z.literal(1).optional(),
  workspaceSecrets: z.literal(1).optional(),
  continuity: z.object({
    version: z.literal(1),
    contextId: z.string().min(1).max(500),
    binding: HarnessConversationBindingSchema.optional(),
  }).strict().optional(),
  nonce: z.string().trim().min(1).max(200),
  expiresAt: z.string().datetime(),
  signature: z.string().trim().min(1).max(16_384),
}).superRefine((value, ctx) => {
  if (value.channel === MESH_HARNESS_CHANNEL && (!value.adapter || !value.ownerId)) {
    ctx.addIssue({ code: "custom", path: ["channel"], message: "Native sessions require adapter and owner." });
  }
  if (value.controlTools !== undefined && value.channel !== MESH_HARNESS_CHANNEL) {
    ctx.addIssue({ code: "custom", path: ["controlTools"], message: "Execution control requires a native harness lease." });
  }
  if (value.workspaceMcp !== undefined && value.channel !== MESH_HARNESS_CHANNEL) {
    ctx.addIssue({ code: "custom", path: ["workspaceMcp"], message: "Workspace MCP proxy requires a native harness lease." });
  }
  if (value.workspaceSecrets !== undefined && value.channel !== MESH_HARNESS_CHANNEL) {
    ctx.addIssue({ code: "custom", path: ["workspaceSecrets"], message: "Workspace secrets require a native harness lease." });
  }
  if (value.continuity && (value.channel !== MESH_HARNESS_CHANNEL
    || value.continuity.binding && (
      value.continuity.binding.ownerId !== value.ownerId
      || value.continuity.binding.contextId !== value.continuity.contextId
      || value.continuity.binding.adapter !== value.adapter
      || value.continuity.binding.directory !== value.directory
    ))) {
    ctx.addIssue({ code: "custom", path: ["continuity"], message: "Remote continuity requires a matching native execution owner." });
  }
});

export const MeshExecutionSessionCloseRequestSchema = z.object({
  protocolVersion: MeshExecutionProtocolVersionSchema,
  sessionId: z.string().trim().min(1).max(200),
  sessionToken: z.string().trim().min(32).max(256),
  requestId: z.string().trim().min(1).max(200),
});

export const MeshExecutionSessionRenewalRequestSchema = MeshExecutionSessionCloseRequestSchema.extend({
  action: z.literal("renew"),
});

export const MeshExecutionSessionPostRequestSchema = z.union([
  MeshExecutionSessionRequestSchema,
  MeshExecutionSessionRenewalRequestSchema,
]);

export const MeshExecutionRpcRequestSchema = z.object({
  protocolVersion: MeshExecutionProtocolVersionSchema,
  sessionId: z.string().trim().min(1).max(200),
  sessionToken: z.string().trim().min(32).max(256),
  requestId: z.string().trim().min(1).max(200),
  operation: z.enum(MESH_EXECUTION_OPERATIONS),
  command: z.string().min(1).max(4_096).optional(),
  args: z.array(z.string().max(16_384)).max(256).optional(),
  cwd: MeshExecutionPathSchema.optional(),
  timeout: z.number().int().min(1).max(MESH_EXECUTION_MAX_RPC_TIMEOUT_MS).nullable().optional(),
  maxOutputBytes: z.number().int().min(1).max(MESH_EXECUTION_MAX_RESULT_BYTES).optional(),
  env: z.record(z.string().max(1_024), z.string().max(32_768)).optional(),
  gitScope: z.enum(GIT_COMMAND_SCOPES).optional(),
  gitEnvironmentName: z.literal("GIT_SSH_COMMAND").optional(),
  agentProvider: AgentProviderSchema.optional(),
  mcpOperation: WorkerMcpOperationSchema.optional(),
  providerAuthOperation: WorkerProviderAuthOperationSchema.optional(),
  cliSessionOperation: WorkerCliSessionOperationSchema.optional(),
  path: MeshExecutionPathSchema.optional(),
  sourcePath: MeshExecutionPathSchema.optional(),
  destinationPath: MeshExecutionPathSchema.optional(),
  content: z.string().max(MESH_EXECUTION_MAX_RESULT_BYTES).optional(),
  includeHidden: z.boolean().optional(),
  includeContentHash: z.boolean().optional(),
  overwrite: z.boolean().optional(),
  kind: z.enum(["file", "directory"]).optional(),
  recursive: z.boolean().optional(),
  deferredDirectoryNames: z.array(
    z.string().min(1).max(255).refine(
      (name) => name !== "." && name !== ".." && !/[\\/\0]/.test(name),
    ),
  ).max(256).optional(),
  deferDotDirectories: z.boolean().optional(),
}).superRefine((value, context) => {
  if (
    value.operation === "walkDirectoryTree"
    && (!value.path || !value.deferredDirectoryNames)
  ) {
    context.addIssue({
      code: "custom",
      path: ["operation"],
      message: "Directory tree operations require path and deferredDirectoryNames.",
    });
  }
  if (
    value.operation === "git"
    && (!value.cwd || !value.args?.length || !value.gitScope)
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["operation"],
      message: "Git operations require cwd, args, and gitScope.",
    });
  }
  if (
    value.operation === "gitEnvironment"
    && !value.gitEnvironmentName
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["gitEnvironmentName"],
      message: "Git environment operations require gitEnvironmentName.",
    });
  }
  if (
    value.operation === "agentProviderAvailability"
    && !value.agentProvider
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["agentProvider"],
      message: "Agent provider availability requires agentProvider.",
    });
  }
  if (
    value.operation === "agentProviderAvailability"
    && (
      value.command !== undefined
      || value.args !== undefined
      || value.env !== undefined
    )
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["operation"],
      message: "Agent provider availability does not accept command inputs.",
    });
  }
  if (value.operation === "mcp" && !value.mcpOperation) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["mcpOperation"],
      message: "MCP operations require mcpOperation.",
    });
  }
  if (
    value.operation === "mcp"
    && (
      value.command !== undefined
      || value.args !== undefined
      || value.env !== undefined
    )
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["operation"],
      message: "MCP operations do not accept command inputs.",
    });
  }
  if (value.operation === "providerAuth" && !value.providerAuthOperation) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["providerAuthOperation"],
      message: "Provider auth operations require providerAuthOperation.",
    });
  }
  if (
    value.operation === "providerAuth"
    && (
      value.command !== undefined
      || value.args !== undefined
      || value.env !== undefined
    )
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["operation"],
      message: "Provider auth operations do not accept command inputs.",
    });
  }
  if (value.operation === "cliSession" && !value.cliSessionOperation) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["cliSessionOperation"],
      message: "CLI session operations require cliSessionOperation.",
    });
  }
  if (
    value.operation === "cliSession"
    && (
      value.command !== undefined
      || value.args !== undefined
      || value.env !== undefined
    )
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["operation"],
      message: "CLI session operations do not accept command inputs.",
    });
  }
});

export const MeshExecutionAsyncCommandRequestSchema = z.object({
  protocolVersion: MeshExecutionProtocolVersionSchema,
  action: z.enum(["start", "status", "cancel"]),
  sessionId: z.string().trim().min(1).max(200),
  sessionToken: z.string().trim().min(32).max(256),
  requestId: z.string().trim().min(1).max(200),
  jobId: z.string().trim().min(1).max(200).optional(),
  command: z.string().min(1).max(4_096).optional(),
  args: z.array(z.string().max(16_384)).max(256).optional(),
  cwd: MeshExecutionPathSchema.optional(),
  timeout: z.number().int().min(1).max(MESH_EXECUTION_MAX_RPC_TIMEOUT_MS).nullable().optional(),
  maxOutputBytes: z.number().int().min(1).max(MESH_EXECUTION_MAX_RESULT_BYTES).optional(),
  env: z.record(z.string().max(1_024), z.string().max(32_768)).optional(),
  stdoutOffset: z.number().int().min(0).max(MESH_EXECUTION_MAX_RESULT_BYTES).optional(),
  stderrOffset: z.number().int().min(0).max(MESH_EXECUTION_MAX_RESULT_BYTES).optional(),
}).superRefine((value, context) => {
  if (value.action === "start" && !value.command) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["command"],
      message: "start requires a command",
    });
  }
  if (value.action !== "start" && !value.jobId) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["jobId"],
      message: `${value.action} requires a job ID`,
    });
  }
});

export const MeshExecutionFileWriteQuerySchema = z.object({
  path: MeshExecutionPathSchema,
  append: z.enum(["0", "1"]).optional().default("0").transform((value) => value === "1"),
  expectedOffset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  maxBytes: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});

export type MeshExecutionSessionRequest = z.infer<typeof MeshExecutionSessionRequestSchema>;
export type MeshExecutionSessionCloseRequest = z.infer<typeof MeshExecutionSessionCloseRequestSchema>;
export type MeshExecutionSessionRenewalRequest = z.infer<typeof MeshExecutionSessionRenewalRequestSchema>;
export type MeshExecutionRpcRequest = z.infer<typeof MeshExecutionRpcRequestSchema>;
export type MeshExecutionAsyncCommandRequest = z.infer<typeof MeshExecutionAsyncCommandRequestSchema>;
export type MeshExecutionFileWriteQuery = z.infer<typeof MeshExecutionFileWriteQuerySchema>;
