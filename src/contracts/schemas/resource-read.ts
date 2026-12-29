/**
 * Client-neutral bounded representations of the existing resource operations.
 */
import { z } from "zod";
import { COLLABORATION_RESOURCE_REFERENCE_MAX_LENGTH } from "@/shared/collaboration-reference";

export const ReadSectionSchema = z.enum([
  "details", "questions", "permissions", "inputs", "activity", "prompt",
  "content", "output", "plan", "diff", "models", "providers", "files",
  "directories", "branches", "jobs", "runs", "automations", "templates", "addresses",
  "items", "entries", "sessions", "servers", "workspaces", "chats",
  "workers", "enrollments", "activities", "variants", "previews", "nodes",
  "grants", "candidates", "issues", "comments", "logs",
]);

export const CollectionReadOptionsSchema = z.object({
  view: z.literal("compact").optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(4096).optional(),
  maxBytes: z.coerce.number().int().min(1024).max(16_384).optional(),
  section: ReadSectionSchema.optional(),
  item: z.string().min(1).max(COLLABORATION_RESOURCE_REFERENCE_MAX_LENGTH).optional(),
});

export const ConversationReadOptionsSchema = CollectionReadOptionsSchema.extend({
  view: z.enum(["compact", "conversation"]).optional(),
  range: z.enum(["earliest", "latest"]).optional(),
});

export const WorkCollectionReadOptionsSchema = CollectionReadOptionsSchema.extend({
  workspaceId: z.string().min(1).max(COLLABORATION_RESOURCE_REFERENCE_MAX_LENGTH).optional(),
  parentChatId: z.string().min(1).max(COLLABORATION_RESOURCE_REFERENCE_MAX_LENGTH).optional(),
  name: z.string().trim().min(1).max(500).optional(),
  status: z.string().min(1).max(100).optional(),
  needsInput: z.enum(["true", "false"]).optional(),
  excludeLiveVoiceGlobal: z.enum(["true", "false"]).optional(),
  order: z.enum(["created", "activity"]).optional(),
});

export const OperationResponseOptionsSchema = CollectionReadOptionsSchema.pick({ view: true, maxBytes: true });

export const ResourcePageSchema = z.object({
  items: z.array(z.unknown()),
  nextCursor: z.string().nullable(),
  context: z.record(z.string(), z.unknown()).optional(),
});

export const CompactItemSchema = z.object({
  id: z.string().optional(), name: z.string().optional(), description: z.string().optional(), archived: z.boolean().optional(), status: z.string().optional(),
  code: z.literal("read_item_requires_details").optional(),
  details: z.object({ section: z.string(), item: z.string() }).optional(),
});
export const CompactChatSchema = CompactItemSchema.extend({
  workspaceId: z.string().nullable().optional(), parentChatId: z.string().optional(),
  needsInput: z.boolean().optional(), stateUnavailable: z.boolean().optional(),
  lastActivityAt: z.string().optional(), pendingQuestions: z.number().optional(), pendingPermissions: z.number().optional(),
});
export const CompactChatPageSchema = ResourcePageSchema.extend({
  items: z.array(CompactChatSchema.extend({
    path: z.array(z.union([z.string(), z.number()])).optional(), value: z.unknown().optional(),
    offset: z.number().optional(), complete: z.boolean().optional(),
  })),
});

export type ResourceReadOptions = z.infer<typeof ConversationReadOptionsSchema>
  & Partial<Omit<z.infer<typeof WorkCollectionReadOptionsSchema>, "view">>;

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  context?: Record<string, unknown>;
}

export interface ContentPart {
  path: Array<string | number>;
  value: unknown;
  offset: number;
  complete: boolean;
}

export const ConversationMessageSchema = z.object({
  id: z.string(), role: z.enum(["user", "assistant"]), timestamp: z.string(), content: z.string(),
  offset: z.number(), complete: z.boolean(), delivery: z.string().optional(), attachments: z.number().optional(),
});
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>;
