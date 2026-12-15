import { z } from "zod";
import {
  getBase64DecodedByteLength,
  getMessageAttachmentKind,
  isValidAttachmentBase64,
  MESSAGE_ATTACHMENT_LIMIT,
} from "@/shared";

const AttachmentMetadataFields = {
  id: z.string().min(1, "attachment id is required"),
  filename: z.string().min(1, "attachment filename is required"),
  mimeType: z.string().trim().default("").transform((value) => value || "application/octet-stream"),
  size: z.number().int().nonnegative(),
};

export const InlineMessageAttachmentSchema = z.object({
  ...AttachmentMetadataFields,
  data: z.string().refine(isValidAttachmentBase64, { message: "attachment data must be valid base64" }),
  blobId: z.undefined().optional(),
}).superRefine((attachment, ctx) => {
  if (getBase64DecodedByteLength(attachment.data) !== attachment.size) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["size"],
      message: "attachment size must match its decoded bytes",
    });
  }
  if (getMessageAttachmentKind(attachment) === "image" && attachment.size === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["data"],
      message: "image attachments must not be empty",
    });
  }
});

export const BlobMessageAttachmentSchema = z.object({
  ...AttachmentMetadataFields,
  blobId: z.string().min(1, "attachment blobId is required"),
  data: z.undefined().optional(),
}).superRefine((attachment, ctx) => {
  if (getMessageAttachmentKind(attachment) === "image" && attachment.size === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["size"],
      message: "image attachments must not be empty",
    });
  }
});

export const MessageAttachmentSchema = z.union([
  BlobMessageAttachmentSchema,
  InlineMessageAttachmentSchema,
]);

export const MessageAttachmentsSchema = z
  .array(MessageAttachmentSchema)
  .max(MESSAGE_ATTACHMENT_LIMIT, `no more than ${MESSAGE_ATTACHMENT_LIMIT} attachments can be attached`);

export const ProviderImageAttachmentSchema = InlineMessageAttachmentSchema;

export const CreateAttachmentUploadRequestSchema = z.object({
  filename: z.string().trim().min(1, "filename is required").max(512, "filename is too long"),
  mimeType: z.string().trim().max(255).default("").transform((value) => value || "application/octet-stream"),
  size: z.number().int().nonnegative("size must be a non-negative integer"),
});

export const UploadAttachmentChunkQuerySchema = z.object({
  uploadId: z.string().min(1, "uploadId is required"),
  offset: z.coerce.number().int().nonnegative("offset must be a non-negative integer"),
});

export const CompleteAttachmentUploadRequestSchema = z.object({
  uploadId: z.string().min(1, "uploadId is required"),
});

export const CancelAttachmentUploadRequestSchema = z.object({
  uploadId: z.string().min(1, "uploadId is required"),
});

export const EntityNameSchema = z
  .string()
  .trim()
  .min(1, "name is required")
  .max(100, "name cannot exceed 100 characters");
