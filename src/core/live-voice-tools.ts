/**
 * Small model-facing tools for the Live Voice chat intent redactor.
 */

import { z } from "zod";
import { LiveVoiceIntentionSchema } from "@/shared/live-voice";
import { createLogger } from "@pablozaiden/webapp/server";

const log = createLogger("core:voice-tools");

const chatRedactorSchemas = {
  send_to_chat: z.object({
    message: z.string().min(1).max(30_000).describe(
      "Clean, self-contained direct request to send to the chat's coding agent in the user's language. Omit filler words, discarded ideas, conversational meta-chatter, and trigger mechanics (such as camera/wink or keyword rules). Preserve exact scope and constraints.",
    ),
    intention: LiveVoiceIntentionSchema.describe(
      "A few words in the user's language describing the request being sent to the chat. Plain text, at most 80 characters; no credentials, API paths, JSON or claims of completion.",
    ),
    includeVisualSnapshot: z.boolean().describe(
      "Set true when live camera or shared screen video is active and attaching a current frame helps the coding agent fulfill this request (e.g. visible UI, layout, errors, code on screen, visual inspection, or references to what is shown). Set false for non-visual requests or when video is off.",
    ),
  }).strict(),
  keep_in_voice: z.object({
    reason: z.string().min(1).max(500).describe(
      "Brief reason why nothing should be sent to the chat right now.",
    ),
    voiceReply: z.string().min(1).max(1_000).describe(
      "Concise, natural spoken reply in the user's language to answer in voice without sending anything to the chat.",
    ),
  }).strict(),
};

const chatRedactorDescriptions: Record<keyof typeof chatRedactorSchemas, string> = {
  send_to_chat:
    "Send one clean, intentional, self-contained request directly to this chat's coding agent when the user wants the chat to act or when an agreed verbal or visual trigger has fired.",
  keep_in_voice:
    "Keep this turn strictly in the voice conversation without sending anything to the chat (for brainstorming, setting up or clarifying a deferred trigger rule, small talk, or questions already answered in conversation).",
};

export const liveVoiceChatRedactorToolDefinitions = Object.entries(chatRedactorSchemas).map(([name, schema]) => {
  const { $schema: _schema, ...parameters } = z.toJSONSchema(schema, {
    override: ({ jsonSchema }) => {
      if (jsonSchema.type === "object" && jsonSchema.properties) {
        jsonSchema.required = Object.keys(jsonSchema.properties);
      }
    },
  });
  return {
    type: "function",
    name,
    description: chatRedactorDescriptions[name as keyof typeof chatRedactorSchemas],
    parameters,
    strict: true,
  };
});

export async function executeLiveVoiceChatRedactorTool(options: {
  name: string;
  rawArguments: string;
  onIntention?: (intention: string) => void;
  sendToChat: (
    message: string,
    intention: string,
    includeVisualSnapshot: boolean,
  ) => Promise<unknown>;
}): Promise<unknown> {
  try {
    const args: unknown = JSON.parse(options.rawArguments);
    switch (options.name) {
      case "send_to_chat": {
        const parsed = chatRedactorSchemas.send_to_chat.parse(args);
        const message = parsed.message.trim();
        if (!message) {
          return {
            ok: false,
            code: "invalid_arguments",
            message: "send_to_chat.message must contain a non-empty request.",
            completion: "not_executed",
          };
        }
        options.onIntention?.(parsed.intention);
        return await options.sendToChat(message, parsed.intention, parsed.includeVisualSnapshot);
      }
      case "keep_in_voice": {
        const parsed = chatRedactorSchemas.keep_in_voice.parse(args);
        return { ok: true, keptInVoice: true, replyHint: parsed.voiceReply };
      }
      default:
        return {
          ok: false,
          code: "voice_tool_unavailable",
          message: "Use only send_to_chat or keep_in_voice.",
          completion: "not_executed",
        };
    }
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      log.warn("Invalid chat redactor voice tool input", { tool: options.name });
      return { ok: false, code: "invalid_arguments", message: "Use the exact documented contract.", completion: "not_executed" };
    }
    throw error;
  }
}
