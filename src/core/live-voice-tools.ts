/**
 * Small model-facing tools for the Live Voice chat intent redactor.
 */

import { z } from "zod";
import { LiveVoiceIntentionSchema } from "@/shared/live-voice";
import { createLogger } from "@pablozaiden/webapp/server";
import { formatToolValidationError } from "./control-tool-contracts";

const log = createLogger("core:voice-tools");

const chatRedactorSchemas = {
  send_to_chat: z.object({
    message: z.string().min(1).max(30_000).describe(
      "Direct request in the user's language (never third-person 'the user wants'). Remove filler, self-corrections, and trigger mechanics; keep exact scope and constraints.",
    ),
    intention: LiveVoiceIntentionSchema.describe(
      "Few plain-text words in the user's language describing the request (max 80 chars; no secrets, paths, JSON, or completion claims).",
    ),
    includeVisualSnapshot: z.boolean().describe(
      "True only when live camera or shared screen video is active and the current frame helps fulfill this request.",
    ),
  }).strict(),
  keep_in_voice: z.object({
    reason: z.string().min(1).max(500).describe(
      "Brief reason nothing should be sent.",
    ),
    voiceReply: z.string().min(1).max(1_000).describe(
      "Brief natural spoken reply in the user's language, or minimal when silence is appropriate.",
    ),
  }).strict(),
};

const chatRedactorDescriptions: Record<keyof typeof chatRedactorSchemas, string> = {
  send_to_chat:
    "Send one complete, self-contained request directly to this chat's agent after the user has finished their thought.",
  keep_in_voice:
    "Keep this turn in voice without sending to the chat when there is no actionable request to send or the user has not finished speaking their complete idea yet.",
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
      const toolSchema = Object.hasOwn(chatRedactorSchemas, options.name)
        ? chatRedactorSchemas[options.name as keyof typeof chatRedactorSchemas]
        : undefined;
      return {
        ok: false,
        code: "invalid_arguments",
        message: formatToolValidationError(error, toolSchema),
        completion: "not_executed",
      };
    }
    throw error;
  }
}
