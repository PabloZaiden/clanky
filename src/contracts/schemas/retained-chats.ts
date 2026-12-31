import { z } from "zod";
import { HARNESS_ADAPTER_IDS } from "@/shared/harness-events";
import { decodeUtf8Base64Url, encodeJsonBase64Url } from "@/shared/encoding";
import { DomainError } from "../../domain/domain-error";
import { TokenCountsSchema } from "./harness-usage";

export const RETAINED_CHAT_SCOPES = ["workspace", "subagent", "side_chat"] as const;
export const RetainedChatScopeSchema = z.enum(RETAINED_CHAT_SCOPES);
export const RETAINED_CHAT_SOURCE_KINDS = ["workspace", "execution_host"] as const;
export const RetainedChatSourceKindSchema = z.enum(RETAINED_CHAT_SOURCE_KINDS);
export const RetainedChatSortSchema = z.enum(["deletedAt", "createdAt"]);
export const RetainedChatEntryOrderSchema = z.enum(["asc", "desc"]);
export const RetainedChatEntryKindSchema = z.enum(["message", "tool"]);
export const RetainedChatSearchTargetSchema = z.enum(["all", "title", "messages"]);

const RetainedChatsCursorSchema = z.object({
  sort: RetainedChatSortSchema,
  timestamp: z.iso.datetime(),
  id: z.string().min(1).max(2048),
  timestampBoundary: z.enum(["inclusive", "exclusive"]).optional(),
});
export type RetainedChatsCursor = z.infer<typeof RetainedChatsCursorSchema>;

export function decodeRetainedChatsCursor(cursor: string): RetainedChatsCursor {
  try {
    return RetainedChatsCursorSchema.parse(JSON.parse(decodeUtf8Base64Url(cursor)));
  } catch (cause) {
    throw new DomainError("invalid_retained_chat_cursor", "Invalid retained chats cursor", { cause });
  }
}

export function encodeRetainedChatsCursor(cursor: RetainedChatsCursor): string {
  return encodeJsonBase64Url(cursor);
}

const RetainedChatSearchCursorSchema = z.object({
  timestamp: z.iso.datetime(),
  chatId: z.string().min(1).max(2048),
  matchKind: z.enum(["title", "message"]),
  subagentId: z.string().max(2048),
  entryId: z.string().max(2048),
  timestampBoundary: z.enum(["inclusive", "exclusive"]).optional(),
});
export type RetainedChatSearchCursor = z.infer<typeof RetainedChatSearchCursorSchema>;

export function decodeRetainedChatSearchCursor(cursor: string): RetainedChatSearchCursor {
  try {
    return RetainedChatSearchCursorSchema.parse(JSON.parse(decodeUtf8Base64Url(cursor)));
  } catch (cause) {
    throw new DomainError("invalid_retained_chat_cursor", "Invalid retained chat search cursor", { cause });
  }
}

export function encodeRetainedChatSearchCursor(cursor: RetainedChatSearchCursor): string {
  return encodeJsonBase64Url(cursor);
}

const RetainedChatEntriesCursorSchema = z.object({
  order: RetainedChatEntryOrderSchema,
  timestamp: z.iso.datetime(),
  sequence: z.number().int(),
  entryId: z.string().min(1).max(2048),
});
export type RetainedChatEntriesCursor = z.infer<typeof RetainedChatEntriesCursorSchema>;

export function decodeRetainedChatEntriesCursor(cursor: string): RetainedChatEntriesCursor {
  try {
    return RetainedChatEntriesCursorSchema.parse(JSON.parse(decodeUtf8Base64Url(cursor)));
  } catch (cause) {
    throw new DomainError("invalid_retained_chat_cursor", "Invalid retained chat entries cursor", { cause });
  }
}

export function encodeRetainedChatEntriesCursor(cursor: RetainedChatEntriesCursor): string {
  return encodeJsonBase64Url(cursor);
}

const RetainedChatTurnsCursorSchema = z.object({
  startedAt: z.iso.datetime(),
  turnId: z.string().min(1).max(2048),
});
export type RetainedChatTurnsCursor = z.infer<typeof RetainedChatTurnsCursorSchema>;

export function decodeRetainedChatTurnsCursor(cursor: string): RetainedChatTurnsCursor {
  try {
    return RetainedChatTurnsCursorSchema.parse(JSON.parse(decodeUtf8Base64Url(cursor)));
  } catch (cause) {
    throw new DomainError("invalid_retained_chat_cursor", "Invalid retained chat turns cursor", { cause });
  }
}

export function encodeRetainedChatTurnsCursor(cursor: RetainedChatTurnsCursor): string {
  return encodeJsonBase64Url(cursor);
}

export const RetainedChatsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().min(1).max(4096).optional(),
  workspaceId: z.string().min(1).max(2048).optional(),
  parentChatId: z.string().min(1).max(2048).optional(),
  sourceKind: RetainedChatSourceKindSchema.optional(),
  scope: z.enum([...RETAINED_CHAT_SCOPES, "all"]).optional(),
  harnessAdapter: z.enum(HARNESS_ADAPTER_IDS).optional(),
  model: z.string().min(1).max(500).optional(),
  from: z.iso.datetime().optional(),
  until: z.iso.datetime().optional(),
  sort: RetainedChatSortSchema.default("deletedAt"),
  q: z.string().trim().min(1).max(500).optional(),
  includePrivate: z.enum(["true", "false"]).default("false"),
});
export type RetainedChatsQuery = z.infer<typeof RetainedChatsQuerySchema>;

export const RetainedChatDetailQuerySchema = z.object({
  includePrivate: z.enum(["true", "false"]).default("false"),
});
export type RetainedChatDetailQuery = z.infer<typeof RetainedChatDetailQuerySchema>;

export const RetainedChatEntriesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(4096).optional(),
  order: RetainedChatEntryOrderSchema.default("asc"),
  subagentId: z.string().min(1).max(500).optional(),
  kind: RetainedChatEntryKindSchema.optional(),
  role: z.enum(["user", "assistant"]).optional(),
  fromSequence: z.coerce.number().int().nonnegative().optional(),
  toSequence: z.coerce.number().int().nonnegative().optional(),
  includePrivate: z.enum(["true", "false"]).default("false"),
});
export type RetainedChatEntriesQuery = z.infer<typeof RetainedChatEntriesQuerySchema>;

export const RetainedChatTurnsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(4096).optional(),
  includePrivate: z.enum(["true", "false"]).default("false"),
});
export type RetainedChatTurnsQuery = z.infer<typeof RetainedChatTurnsQuerySchema>;

export const RetainedChatSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().min(1).max(4096).optional(),
  workspaceId: z.string().min(1).max(2048).optional(),
  sourceKind: RetainedChatSourceKindSchema.optional(),
  scope: z.enum([...RETAINED_CHAT_SCOPES, "all"]).default("all"),
  role: z.enum(["user", "assistant"]).optional(),
  in: RetainedChatSearchTargetSchema.default("all"),
  from: z.iso.datetime().optional(),
  until: z.iso.datetime().optional(),
  includePrivate: z.enum(["true", "false"]).default("false"),
});
export type RetainedChatSearchQuery = z.infer<typeof RetainedChatSearchQuerySchema>;

const RetainedChatUsageSchema = TokenCountsSchema.extend({
  coverage: z.enum(["complete", "partial"]).optional(),
  observedAt: z.iso.datetime().optional(),
  status: z.enum(["current", "stale"]).optional(),
  models: z.array(z.object({ model: z.string(), tokens: TokenCountsSchema })).optional(),
});

const RetainedChatModelSchema = z.object({
  providerId: z.string().nullable(),
  modelId: z.string().nullable(),
  variant: z.string().nullable(),
});

export const RetainedChatSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  parentChatId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  executionHostId: z.string(),
  sourceKind: z.string(),
  scope: z.string(),
  isPrivate: z.boolean(),
  createdAt: z.iso.datetime(),
  deletedAt: z.iso.datetime(),
  lastStatusChangedAt: z.iso.datetime().nullable(),
  harnessAdapter: z.string().nullable(),
  model: RetainedChatModelSchema.nullable(),
  usage: RetainedChatUsageSchema.nullable(),
  messageCount: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  childChatCount: z.number().int().nonnegative(),
  subagentCount: z.number().int().nonnegative(),
});
export type RetainedChatSummary = z.infer<typeof RetainedChatSummarySchema>;

export const RetainedChatsPageSchema = z.object({
  items: z.array(RetainedChatSummarySchema),
  nextCursor: z.string().nullable(),
});
export type RetainedChatsPage = z.infer<typeof RetainedChatsPageSchema>;

export const RetainedChatSubagentSummarySchema = z.object({
  id: z.string(),
  entryCount: z.number().int().nonnegative(),
  messageCount: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  firstEntryAt: z.iso.datetime(),
  lastEntryAt: z.iso.datetime(),
});
export type RetainedChatSubagentSummary = z.infer<typeof RetainedChatSubagentSummarySchema>;

export const RetainedChatDetailSchema = RetainedChatSummarySchema.extend({
  childChats: z.array(RetainedChatSummarySchema),
  subagents: z.array(RetainedChatSubagentSummarySchema),
});
export type RetainedChatDetail = z.infer<typeof RetainedChatDetailSchema>;

export const RetainedChatEntrySchema = z.object({
  id: z.string(),
  subagentId: z.string().nullable(),
  sequence: z.number().int(),
  timestamp: z.iso.datetime(),
  kind: RetainedChatEntryKindSchema,
  role: z.string().nullable(),
  content: z.string().nullable(),
  toolName: z.string().nullable(),
  toolCategory: z.string().nullable(),
  toolStatus: z.string().nullable(),
});
export type RetainedChatEntry = z.infer<typeof RetainedChatEntrySchema>;

export const RetainedChatEntriesPageSchema = z.object({
  chatId: z.string(),
  items: z.array(RetainedChatEntrySchema),
  nextCursor: z.string().nullable(),
});
export type RetainedChatEntriesPage = z.infer<typeof RetainedChatEntriesPageSchema>;

const RetainedChatTurnUsageSchema = TokenCountsSchema.extend({
  coverage: z.enum(["complete", "partial"]),
  models: z.array(z.object({ model: z.string(), tokens: TokenCountsSchema })).optional(),
});

export const RetainedChatTurnSchema = z.object({
  turnId: z.string(),
  agent: z.enum(HARNESS_ADAPTER_IDS),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  variant: z.string().nullable(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  firstResponseAt: z.iso.datetime().nullable(),
  questionWaitMs: z.number().nullable(),
  permissionWaitMs: z.number().nullable(),
  outcome: z.enum(["completed", "interrupted", "failed"]),
  tools: z.record(z.string(), z.number().int().nonnegative()),
  usage: RetainedChatTurnUsageSchema.nullable(),
});
export type RetainedChatTurn = z.infer<typeof RetainedChatTurnSchema>;

export const RetainedChatTurnsPageSchema = z.object({
  chatId: z.string(),
  items: z.array(RetainedChatTurnSchema),
  nextCursor: z.string().nullable(),
});
export type RetainedChatTurnsPage = z.infer<typeof RetainedChatTurnsPageSchema>;

export const RetainedChatSearchMatchSchema = z.object({
  chatId: z.string(),
  chatName: z.string(),
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  scope: z.string(),
  isPrivate: z.boolean(),
  createdAt: z.iso.datetime(),
  deletedAt: z.iso.datetime(),
  matchKind: z.enum(["title", "message"]),
  entryId: z.string().nullable(),
  subagentId: z.string().nullable(),
  sequence: z.number().int().nullable(),
  timestamp: z.iso.datetime(),
  role: z.string().nullable(),
  snippet: z.string(),
});
export type RetainedChatSearchMatch = z.infer<typeof RetainedChatSearchMatchSchema>;

export const RetainedChatSearchPageSchema = z.object({
  items: z.array(RetainedChatSearchMatchSchema),
  nextCursor: z.string().nullable(),
});
export type RetainedChatSearchPage = z.infer<typeof RetainedChatSearchPageSchema>;
