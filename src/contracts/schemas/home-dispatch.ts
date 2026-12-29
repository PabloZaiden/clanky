import { z } from "zod";
import { MessageAttachmentSchema } from "./conversation";

export const CreateHomeDispatchRequestSchema = z.object({
  prompt: z.string().max(100_000).default(""),
  attachments: z.array(MessageAttachmentSchema).max(10).optional(),
  originClientId: z.string().trim().min(1).max(200).optional(),
}).refine(
  (value) => value.prompt.trim().length > 0 || (value.attachments?.length ?? 0) > 0,
  { message: "A prompt or at least one attachment is required" },
);

export type CreateHomeDispatchRequest = z.infer<typeof CreateHomeDispatchRequestSchema>;

export const ResolveHomeDispatchChoiceRequestSchema = z.object({
  choiceId: z.string().trim().min(1).max(200).optional(),
  workspaceIds: z.array(z.string().trim().min(1).max(500)).min(1).max(32),
});

export type ResolveHomeDispatchChoiceRequest = z.infer<typeof ResolveHomeDispatchChoiceRequestSchema>;
