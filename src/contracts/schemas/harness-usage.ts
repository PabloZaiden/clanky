/**
 * Validated native consumption snapshots and persisted entity summaries.
 */

import { z } from "zod";
import { MAX_NATIVE_ACTIVITIES } from "@/shared/harness-control";
import { AGENT_PROVIDER_IDS, HARNESS_ADAPTER_IDS } from "@/shared/settings";

const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const TokenCountsSchema = z.object({
  inputTokens: Count.optional(),
  outputTokens: Count.optional(),
  reasoningTokens: Count.optional(),
  cacheReadTokens: Count.optional(),
  cacheWriteTokens: Count.optional(),
});

export const SubscriptionLimitItemSchema = z.object({
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(120),
  usedPercent: z.number().finite().min(0).max(100).optional(),
  valueText: z.string().min(1).max(120).optional(),
  detail: z.string().min(1).max(500).optional(),
  resetsAt: z.iso.datetime().optional(),
  status: z.enum(["normal", "warning", "reached"]).optional(),
}).superRefine((item, ctx) => {
  if (item.usedPercent === undefined && item.valueText === undefined) {
    ctx.addIssue({ code: "custom", message: "Subscription limit items require usedPercent or valueText." });
  }
});

export const SubscriptionLimitsSnapshotSchema = z.object({
  observedAt: z.iso.datetime(),
  plan: z.string().min(1).max(120).optional(),
  items: z.array(SubscriptionLimitItemSchema).max(32),
}).superRefine((snapshot, ctx) => {
  if (new Set(snapshot.items.map((item) => item.id)).size !== snapshot.items.length) {
    ctx.addIssue({ code: "custom", message: "Subscription limit items must have unique ids." });
  }
});

export const HarnessUsageSnapshotSchema = z.object({
  observedAt: z.iso.datetime(),
  coverage: z.enum(["complete", "partial"]),
  contributors: z.array(z.object({
    id: z.string().min(1).max(1000),
    tokens: TokenCountsSchema,
  })).max(MAX_NATIVE_ACTIVITIES + 1),
  models: z.array(z.object({
    model: z.string().min(1).max(1000),
    tokens: TokenCountsSchema,
  })).max(1000).optional(),
  subscriptionLimits: SubscriptionLimitsSnapshotSchema.optional(),
}).superRefine((snapshot, ctx) => {
  if (new Set(snapshot.contributors.map((entry) => entry.id)).size !== snapshot.contributors.length) {
    ctx.addIssue({ code: "custom", message: "Usage contributors must be disjoint." });
  }
  if (snapshot.models && new Set(snapshot.models.map((entry) => entry.model)).size !== snapshot.models.length) {
    ctx.addIssue({ code: "custom", message: "Usage models must be unique." });
  }
});

export const TokenUsageSummarySchema = TokenCountsSchema.extend({
  observedAt: z.iso.datetime(),
  coverage: z.enum(["complete", "partial"]),
  status: z.enum(["current", "stale"]),
  subscriptionLimits: SubscriptionLimitsSnapshotSchema.optional(),
});

export const WorkspaceProviderSubscriptionLimitsSchema = z.object({
  adapter: z.enum(HARNESS_ADAPTER_IDS),
  provider: z.enum(AGENT_PROVIDER_IDS),
  supported: z.boolean(),
  limits: SubscriptionLimitsSnapshotSchema.nullable(),
});
export type WorkspaceProviderSubscriptionLimits = z.infer<typeof WorkspaceProviderSubscriptionLimitsSchema>;

export const WorkspaceSubscriptionLimitsResponseSchema = z.object({
  supported: z.boolean(),
  limits: SubscriptionLimitsSnapshotSchema.nullable(),
  providers: z.array(WorkspaceProviderSubscriptionLimitsSchema).optional(),
});
export type WorkspaceSubscriptionLimitsResponse = z.infer<typeof WorkspaceSubscriptionLimitsResponseSchema>;
