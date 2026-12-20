/**
 * Small model-facing tools for the user's global Clanky assistant.
 */

import { z } from "zod";
import type { ClankyOperationService } from "./clanky-operation-service";
import { LiveVoiceIntentionSchema } from "@/shared/live-voice";
import type { ControlActions } from "./control-actions";
import type { LiveVoiceObserver } from "./live-voice-observer";
import { isDomainError } from "../domain/domain-error";
import { createLogger } from "@pablozaiden/webapp/server";
import { LIVE_READ_BYTES } from "./live-voice-output";
import { controlToolSchemas, controlToolDescriptions, isControlToolName } from "./control-tool-contracts";
import { executeControlTool } from "./control-tools";
import { ControlToolContext } from "./control-tool-context";
import { controlUiToolSchemas, controlUiToolDescriptions, isControlUiToolName, executeControlUiTool } from "./control-ui-tools";

const log = createLogger("core:voice-tools");
const { clanky_get_client_performance_stats: _chatOnly, ...voiceUiToolSchemas } = controlUiToolSchemas;
export const LIVE_VOICE_SESSION_END_REQUEST = "voice_session_end_requested";
export const LIVE_VOICE_GOODBYE_GUIDANCE =
  "After a clear goodbye (such as 'chau', 'chao', 'adiós' or 'hasta luego') or a direct request to finish, immediately delegate to Responses with clanky_accept_goodbye as the only tool call. Do not speak before or after the delegation. Do not do this for an opening greeting or pause.";
export const LIVE_VOICE_GOODBYE_TOOL_GUIDANCE =
  "Call this tool alone after a clear goodbye (such as 'chau', 'chao', 'adiós' or 'hasta luego') or direct request to finish. Do not use it for an opening greeting or pause. After calling it, do not call another tool or produce additional speech.";
const schemas = {
  ...controlToolSchemas,
  ...voiceUiToolSchemas,
  clanky_watch_work: z.object({
    command: z.enum(["add", "remove", "list"]),
    targets: z.array(z.object({
      kind: z.enum(["chat", "provisioning"]),
      id: z.string().min(1).max(500),
    }).strict()).max(16),
  }).strict(),
  clanky_accept_goodbye: z.object({}).strict(),
};

const descriptions: Record<keyof typeof schemas, string> = {
  ...controlToolDescriptions,
  ...controlUiToolDescriptions,
  clanky_watch_work: "Watch selected owned chats/provisioning jobs for meaningful state changes. Ending voice stops watching, not the work.",
  clanky_accept_goodbye: LIVE_VOICE_GOODBYE_TOOL_GUIDANCE,
};

export const liveVoiceToolDefinitions = Object.entries(schemas).map(([name, schema]) => {
  const modelSchema = name === "clanky_accept_goodbye" ? schema : schema.extend({
    intention: LiveVoiceIntentionSchema.describe(
      "A few words in the user's language describing this lookup or action in progress. Plain text, at most 80 characters; no credentials, API paths, JSON or claims of completion.",
    ),
  });
  const { $schema: _schema, ...parameters } = z.toJSONSchema(modelSchema, {
    override: ({ zodSchema, jsonSchema }) => {
      if (jsonSchema.type === "object" && jsonSchema.properties) {
        jsonSchema.required = Object.keys(jsonSchema.properties);
      }
      if (zodSchema instanceof z.ZodDiscriminatedUnion && jsonSchema.oneOf) {
        // Distinct type literals make anyOf equivalent; strict Responses tools do not support oneOf.
        jsonSchema.anyOf = jsonSchema.oneOf;
        delete jsonSchema.oneOf;
      }
    },
  });
  return { type: "function", name, description: descriptions[name as keyof typeof schemas], parameters, strict: true };
});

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

export async function executeLiveVoiceTool(options: {
  service: ClankyOperationService;
  actions: ControlActions;
  observer: LiveVoiceObserver;
  requestId: string;
  name: string;
  rawArguments: string;
  maxReadBytes?: number;
  onIntention?: (intention: string) => void;
}): Promise<unknown> {
  try {
    if (options.actions.signal.aborted) return { ok: false, code: "voice_live_not_found", completion: "not_executed" };
    let args: unknown = JSON.parse(options.rawArguments);
    if (args && typeof args === "object" && !Array.isArray(args) && "intention" in args) {
      const { intention, ...input } = args;
      const label = LiveVoiceIntentionSchema.parse(intention);
      options.onIntention?.(label);
      args = input;
    }
    const { actions, service, requestId, observer } = options;
    const maxBytes = options.maxReadBytes ?? LIVE_READ_BYTES;
    const direct = new ControlToolContext({ actions, service, requestId, maxBytes });
    if (isControlToolName(options.name)) return await executeControlTool({
      service, actions, requestId, name: options.name, input: args, maxReadBytes: maxBytes,
    });
    if (isControlUiToolName(options.name) && Object.hasOwn(voiceUiToolSchemas, options.name)) {
      return await executeControlUiTool(direct, options.name, args);
    }
    switch (options.name) {
      case "clanky_watch_work":
        return await observer.change(schemas.clanky_watch_work.parse(args));
      case "clanky_accept_goodbye":
        schemas.clanky_accept_goodbye.parse(args);
        return { ok: true, code: LIVE_VOICE_SESSION_END_REQUEST, completion: "admission" };
      default:
        return { ok: false, code: "voice_tool_unavailable", message: "Discover a supported tool.", completion: "not_executed" };
    }
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      log.warn("Invalid voice tool input", { tool: options.name });
      return { ok: false, code: "invalid_arguments", message: "Use the exact documented contract.", completion: "not_executed" };
    }
    if (isDomainError(error)) {
      log.warn("Voice tool rejected", { tool: options.name, code: error.code });
      return {
        ok: false, code: error.code, message: error.message, completion: "not_executed",
        ...(options.name === "clanky_ui_action" ? { details: error.details } : {}),
      };
    }
    throw error;
  }
}
