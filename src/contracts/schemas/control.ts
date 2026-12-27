import { z } from "zod";
import { ClankyControlContextSchema } from "@/shared/clanky-control";

export const CONTROL_REQUEST_MAX_BYTES = 256 * 1024;
export const CONTROL_PRIVATE_JSON_MAX_BYTES = 1024 * 1024;
export const CONTROL_PRIVATE_HEADERS_MAX_BYTES = 40_000;
export const ControlApprovalPolicySchema = z.object({ requireApproval: z.boolean() }).strict();
export type ControlApprovalPolicy = z.infer<typeof ControlApprovalPolicySchema>;

export const ControlToolInvocationSchema = z.object({
  input: z.unknown(),
  context: ClankyControlContextSchema.optional(),
}).strict();
export const ControlToolsQuerySchema = z.object({ chatId: z.string().min(1).max(500).optional() }).strict();
export const ControlToolsResponseSchema = z.object({
  tools: z.array(z.object({
    name: z.string(), description: z.string(), inputSchema: z.record(z.string(), z.unknown()),
  }).strict()).max(26),
}).strict();
export type ControlToolDefinition = z.infer<typeof ControlToolsResponseSchema>["tools"][number];

export const ControlConfirmationSchema = z.object({
  ok: z.literal(true), completion: z.literal("not_executed"), code: z.literal("confirmation_required"),
  requestId: z.string(), expiresAt: z.number(), approvalUrl: z.string().optional(),
});
export const ControlFailureSchema = z.object({
  ok: z.literal(false), completion: z.enum(["not_executed", "outcome_unknown"]),
  code: z.string().optional(), message: z.string().optional(), status: z.number().optional(),
  details: z.unknown().optional(), data: z.unknown().optional(), operationId: z.string().optional(),
  outcome: z.unknown().optional(),
});
export const OmittedReceiptSchema = z.object({
  dataAvailable: z.literal(false), resultCode: z.string(), message: z.string(),
});

export const ExecuteOperationSchema = z.object({
  operationId: z.string().min(1).max(500),
  parameters: z.array(z.object({ name: z.string().min(1).max(100), value: z.string().max(16_384) }).strict()).max(16),
  query: z.array(z.object({ name: z.string().min(1).max(100), value: z.string().max(16_384) }).strict()).max(32),
  bodyJson: z.string().max(40_000).nullable(),
  bodyFile: z.object({
    path: z.string().min(1).max(16_384),
    contentType: z.string().min(1).max(500).default("application/json"),
  }).strict().describe("JSON file input is limited to 1 MiB; raw binary input remains streamed.").optional(),
  headersFile: z.object({ path: z.string().min(1).max(16_384) }).strict()
    .describe("A JSON string record of declared headers, limited to 40,000 bytes.").optional(),
  responseFile: z.object({
    path: z.string().min(1).max(16_384),
    overwrite: z.boolean().default(false),
  }).strict().optional(),
}).strict();
export type ExecuteOperationInput = z.infer<typeof ExecuteOperationSchema>;

export const ControlGrantSelectionSchema = z.discriminatedUnion("level", [
  z.object({ level: z.literal("workspace"), workspaceId: z.string().min(1).max(500) }).strict(),
  z.object({ level: z.literal("general") }).strict(),
]);
export type ControlGrantSelection = z.infer<typeof ControlGrantSelectionSchema>;

export const ControlRequestSnapshotSchema = z.object({
  id: z.string().uuid(),
  kind: z.literal("confirmation"),
  status: z.enum(["pending", "running", "completed", "expired"]),
  description: z.string().max(500),
  expiresAt: z.number().int().positive(),
  operation: ExecuteOperationSchema.optional(),
  result: z.unknown().optional(),
}).strict();
export type ControlRequestSnapshot = z.infer<typeof ControlRequestSnapshotSchema>;
export const ControlRequestSummarySchema = ControlRequestSnapshotSchema.omit({
  operation: true, result: true,
}).extend({ isPrivate: z.boolean() });
export type ControlRequestSummary = z.infer<typeof ControlRequestSummarySchema>;
export const ControlRequestsResponseSchema = z.array(ControlRequestSummarySchema).max(256);

export const ControlDecisionSchema = z.object({ approved: z.boolean() }).strict();
export const CreateControlCredentialSchema = z.object({
  name: z.string().trim().min(1).max(100),
  grant: ControlGrantSelectionSchema,
  expiresInDays: z.number().int().min(1).default(30),
}).strict();
export const ControlCredentialSummarySchema = z.object({
  id: z.string().min(1).max(500),
  name: z.string(),
  grant: ControlGrantSelectionSchema,
  createdAt: z.string(),
  expiresAt: z.string(),
}).strict();
export type ControlCredentialSummary = z.infer<typeof ControlCredentialSummarySchema>;
