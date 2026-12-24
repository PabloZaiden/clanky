import { z } from "zod";
import { HARNESS_ADAPTER_IDS } from "@/shared/harness-events";
import { TokenCountsSchema } from "./harness-usage";

const timestamp = z.iso.datetime({ precision: 3 });
const page = z.object({
  includePrivate: z.enum(["true", "false"]).default("false"),
  cursor: z.string().min(1).max(8192).optional(),
});

export const StatsQuerySchema = page.extend({
  from: timestamp,
  until: timestamp,
}).strict().refine(({ from, until }) => {
  const span = Date.parse(until) - Date.parse(from);
  return span > 0 && span <= 211 * 86_400_000;
});
export const ChatTotalsQuerySchema = page.strict();
export type StatsQuery = z.infer<typeof StatsQuerySchema>;
export type ChatTotalsQuery = z.infer<typeof ChatTotalsQuerySchema>;

const chat = z.object({
  chatId: z.string(),
  name: z.string(),
  workspaceId: z.string().nullable(),
  workspace: z.string().nullable(),
  removed: z.boolean(),
});
const tokens = TokenCountsSchema.extend({ coverage: z.enum(["complete", "partial"]) });
const TurnUsageSchema = tokens.extend({
  models: z.array(z.object({ model: z.string(), tokens: TokenCountsSchema })).optional(),
});
const ToolCountsSchema = z.record(z.string(), z.number().int().nonnegative());
const turn = chat.extend({
  agent: z.enum(HARNESS_ADAPTER_IDS),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  variant: z.string().nullable(),
  startedAt: timestamp,
  finishedAt: timestamp,
  firstResponseAt: timestamp.nullable(),
  questionWaitMs: z.number().nullable(),
  permissionWaitMs: z.number().nullable(),
  outcome: z.enum(["completed", "interrupted", "failed"]),
  tools: ToolCountsSchema,
  usage: TurnUsageSchema.nullable(),
});
export const StatsPageSchema = z.object({
  items: z.array(turn),
  nextCursor: z.string().nullable(),
});
export const ChatTotalsPageSchema = z.object({
  items: z.array(chat.extend({
    usage: tokens.extend({ observedAt: z.iso.datetime(), status: z.enum(["current", "stale"]) }),
  })),
  nextCursor: z.string().nullable(),
});
export type StatsPage = z.infer<typeof StatsPageSchema>;
export type StatsTurn = z.infer<typeof turn>;
export type ChatTotalsPage = z.infer<typeof ChatTotalsPageSchema>;
