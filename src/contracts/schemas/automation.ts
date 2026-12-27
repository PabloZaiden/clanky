import { z } from "zod";
import { isValidIanaTimeZone } from "@/shared/preferences";
import { MessageAttachmentsSchema } from "./conversation";
import { CollaborationResourceIdSchema } from "./collaboration";
import { BaseRefSchema, RepositoryNameSchema } from "./repository-group";

const timezone = z.string().trim().refine(isValidIanaTimeZone, "Expected an IANA time zone");
export const MAX_AUTOMATION_TOOL_SELECTION = 128;
const toolList = z.array(z.string().regex(/^(?:(?:custom|native|clanky):[\w-]+|mcp:[\w-]+:[\w.-]+)$/)).max(MAX_AUTOMATION_TOOL_SELECTION);
export const AutomationToolPolicySchema = z.strictObject({
  add: toolList.optional(), allow: toolList.optional(), deny: toolList.optional(),
}).refine(policy => !policy.add || !policy.allow, "Use either tools.add or tools.allow, not both");
export const AutomationProviderToolsSchema = z.strictObject({
  policy: AutomationToolPolicySchema,
  mcp: z.array(z.strictObject({ serverId: z.string(), tools: z.array(z.string()) })),
});
export type AutomationProviderTools = z.infer<typeof AutomationProviderToolsSchema>;
export const AutomationScheduleIntervalUnitSchema = z.enum(["minutes", "hours", "days"]);
export const AutomationScheduleIntervalSchema = z.strictObject({
  value: z.int().positive(), unit: AutomationScheduleIntervalUnitSchema,
});
export const AutomationScheduleSchema = z.object({
  startAtLocal: z.iso.datetime({ local: true }).refine(value => !value.endsWith("Z"), "Expected local time"),
  timezone,
  interval: AutomationScheduleIntervalSchema,
  nextRunAt: z.iso.datetime().optional(),
});
export const SchedulerTimezoneRequestSchema = z.object({ timezone });
export const UpdateAutomationRequestSchema = z.strictObject({ isPrivate: z.boolean() });
export const AutomationSettingsSchema = z.strictObject({ enabled: z.boolean() });
const chat = z.strictObject({ chatId: CollaborationResourceIdSchema, repository: RepositoryNameSchema.optional() });
const branch = z.strictObject({ branch: BaseRefSchema, repository: RepositoryNameSchema.optional() });
export const AutomationContextSchema = z.union([chat, branch]);
const selection = {
  folder: z.string().min(1).regex(/^[^/\\]+$/),
  expectedRevision: z.string().min(1).optional(),
};
export const AutomationPackageSchema = z.union([chat.extend(selection), branch.extend(selection)]);
export const RunAutomationRequestSchema = z.strictObject({
  attachments: MessageAttachmentsSchema.default([]),
  inputs: z.record(z.string(), z.json()).optional(),
  restart: z.strictObject({
    runId: CollaborationResourceIdSchema,
    step: z.string().min(1),
    reuseChanged: z.array(z.string()).optional(),
  }).optional(),
  planToken: z.string().optional(),
  requestKey: z.string().min(1).optional(),
}).prefault({});
const manualRun = { ...selection, ...RunAutomationRequestSchema.unwrap().shape };
export const ContextAutomationRunSchema = z.union([chat.extend(manualRun), branch.extend(manualRun)]);
export const DeleteAutomationRunsRequestSchema = z.object({
  before: z.iso.datetime().optional(),
  includeCompleted: z.boolean().default(true),
  includeFailed: z.boolean().default(true),
  includeSkipped: z.boolean().default(true),
  includeInterrupted: z.boolean().default(true),
  includeCancelled: z.boolean().default(true),
}).prefault({});
export const AutomationRunsQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type UpdateAutomationRequest = z.infer<typeof UpdateAutomationRequestSchema>;
export type RunAutomationRequest = z.infer<typeof RunAutomationRequestSchema>;
export type DeleteAutomationRunsRequest = z.infer<typeof DeleteAutomationRunsRequestSchema>;
export type AutomationContext = z.infer<typeof AutomationContextSchema>;
export type AutomationPackage = z.infer<typeof AutomationPackageSchema>;
