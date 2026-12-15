import type { ChatTranscript } from "./chat-transcript";
import type { PersistedMessage } from "./conversation";
import type { MessageAttachment, MessageAttachmentBase } from "./message-attachments";

export interface TranscriptAttachmentReference extends MessageAttachmentBase {
  resourceUrl: string;
}

export type TranscriptAttachment = MessageAttachment | TranscriptAttachmentReference;

export interface TranscriptMessage extends Omit<PersistedMessage, "attachments"> {
  attachments?: TranscriptAttachment[];
}

export function projectTranscriptMessage(message: TranscriptMessage, baseUrl: string): TranscriptMessage {
  if (!message.attachments?.length) return message;
  return {
    ...message,
    attachments: message.attachments.map((attachment) => {
      if ("resourceUrl" in attachment) return attachment;
      return {
        id: attachment.id,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: attachment.size,
        resourceUrl: `${baseUrl}/messages/${encodeURIComponent(message.id)}/attachments/${encodeURIComponent(attachment.id)}`,
      };
    }),
  };
}

export function projectTranscriptAttachments(transcript: ChatTranscript, baseUrl: string): ChatTranscript {
  return {
    ...transcript,
    messages: transcript.messages.map((message) => projectTranscriptMessage(message, baseUrl)),
    ...(transcript.openQuestionMessages?.length ? {
      openQuestionMessages: transcript.openQuestionMessages.map((message) => projectTranscriptMessage(message, baseUrl)),
    } : {}),
  };
}
