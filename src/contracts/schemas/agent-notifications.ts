import { z } from "zod";
import {
  notificationTemplateError, NOTIFICATION_TEMPLATE_MAX_BYTES,
  type NotificationEventPreferences,
} from "@/shared/agent-notifications";

export const NotificationEventPreferencesSchema = z.object({
  error: z.boolean(),
  question: z.boolean(),
  secret: z.boolean(),
  approval: z.boolean(),
  completed: z.boolean(),
}).strict() satisfies z.ZodType<NotificationEventPreferences>;

export const NotificationPreferencesSchema = z.object({
  enabled: z.boolean(),
  events: NotificationEventPreferencesSchema,
}).strict();

export const NotificationDeliveryErrorSchema = z.object({
  message: z.string(),
  timestamp: z.string(),
}).strict();

export const NotificationWebhookUrlSchema = z.string().trim().min(1).max(4096).refine((value) => {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:")
      && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}, "Use an absolute HTTP(S) webhook URL without user credentials or a fragment.");

export const NotificationPayloadSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("listen") }).strict(),
  z.object({
    mode: z.literal("custom"),
    template: z.string().min(1).max(NOTIFICATION_TEMPLATE_MAX_BYTES).superRefine((value, context) => {
      const message = notificationTemplateError(value);
      if (message) context.addIssue({ code: "custom", message });
    }),
  }).strict(),
]);

export const SetAgentNotificationSettingsSchema = z.object({
  webhookUrl: NotificationWebhookUrlSchema.nullable().optional(),
  payload: NotificationPayloadSchema.optional(),
  enabled: z.boolean().optional(),
  events: NotificationEventPreferencesSchema.partial().refine(
    (value) => Object.keys(value).length > 0, "Choose at least one event preference.",
  ).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, "Supply a notification setting.");

export const AgentNotificationSettingsSchema = z.object({
  configured: z.boolean(),
  payload: NotificationPayloadSchema,
  ...NotificationPreferencesSchema.shape,
  lastDeliveryError: NotificationDeliveryErrorSchema.nullable(),
}).strict();

export const AgentNotificationWebhookUrlSchema = z.object({
  webhookUrl: z.string().nullable(),
}).strict();

// Notification content keeps Listen's limits; custom templates map these same fields.
export const AgentNotificationSchema = z.object({
  title: z.string().trim().min(1).max(100).describe("Short notification title (1 to 100 characters)."),
  shortDescription: z.string().trim().min(1).max(500).describe("Brief plain-text notification summary (1 to 500 characters)."),
  markdownContent: z.string().min(1).refine(
    (value) => new TextEncoder().encode(value).byteLength <= 800 * 1024,
    "Markdown content must not exceed 800 KiB.",
  ).describe("Detailed Markdown notification body (at least 1 character, up to 800 KiB). Never include secrets."),
}).strict();

export const AgentNotificationResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true), completion: z.literal("completed"), status: z.literal("accepted"), message: z.string(),
  }),
  z.object({
    ok: z.literal(false), completion: z.enum(["not_executed", "outcome_unknown"]), code: z.string(),
    status: z.number().optional(), message: z.string(),
  }),
]);
export type AgentNotificationResult = z.infer<typeof AgentNotificationResultSchema>;

export type AgentNotificationSettings = z.infer<typeof AgentNotificationSettingsSchema>;
export type SetAgentNotificationSettings = z.infer<typeof SetAgentNotificationSettingsSchema>;
export type NotificationPreferences = z.infer<typeof NotificationPreferencesSchema>;
export type NotificationDeliveryError = z.infer<typeof NotificationDeliveryErrorSchema>;
export type AgentNotification = z.infer<typeof AgentNotificationSchema>;
export type NotificationPayload = z.infer<typeof NotificationPayloadSchema>;
