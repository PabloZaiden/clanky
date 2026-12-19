/**
 * Authenticated API routes for the optional per-user voice features.
 */

import { defineRoutes, type RouteContext } from "@/platform/server";
import { executionAutomation } from "./execution-automation";
import {
  VoiceApiKeyResponseSchema,
  VoiceSettingsResponseSchema,
  VoiceSettingsUpdateSchema,
  VoiceTranslationRequestSchema,
  VoiceTranslationResponseSchema,
  VoiceValidationRequestSchema,
} from "@/contracts/schemas";
import { chatManager } from "../core/chat-manager";
import { voiceManager } from "../core/voice-manager";
import { isDomainError } from "../domain/domain-error";
import { DomainError } from "../domain/domain-error";
import { domainErrorResponse, errorResponse, successResponse } from "./helpers";
import { parseAndValidate } from "./validation";
import type { PersistedMessage } from "@/shared";

const VOICE_MAX_UPLOAD_BYTES = 21 * 1024 * 1024;

function voiceErrorResponse(error: unknown): Response {
  return domainErrorResponse(error, {
    policy: "voice",
    fallback: {
      error: "voice_request_failed",
      message: "The voice request could not be completed.",
      status: 500,
    },
  });
}

async function readRequestBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!request.body) {
    throw new Error("The request body is missing.");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let aborted = request.signal.aborted;
  const abort = (): void => {
    aborted = true;
    void reader.cancel().catch(() => {
      // The request is already being aborted, so there is no response to recover.
    });
  };
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      if (aborted) {
        throw new DOMException("The upload was aborted.", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {
          // The size violation remains the authoritative upload error.
        });
        throw new DomainError(
          "voice_audio_too_large",
          "The recording exceeds the 20 MB limit.",
        );
      }
      chunks.push(value);
    }
  } finally {
    request.signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const voiceBaseRoutes = defineRoutes({
  "/api/voice/settings": {
    auth: "user",
    sameOrigin: "mutations",
    tags: ["voice"],
    description: "Read or update voice provider, model, Live Voice settings, and Piper support status. Responses omit saved API keys; use GET /api/voice/settings/api-key or GET /api/voice/settings/live-api-key to read saved keys.",
    requestSchema: VoiceSettingsUpdateSchema,
    operations: {
      GET: {
        description: "Read voice provider, model, capability, and Live Voice settings without saved API keys. Returns JSON VoiceSettings; use GET /api/voice/settings/api-key or GET /api/voice/settings/live-api-key to read saved API keys.",
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: VoiceSettingsResponseSchema,
        automation: { policy: "read" },
      },
      PUT: {
        description: "Update voice provider, model, Live Voice settings, or API keys inline. Returns sanitized JSON VoiceSettings without echoing saved API keys.",
        requestSchema: VoiceSettingsUpdateSchema,
        querySchema: undefined,
        responseSchema: VoiceSettingsResponseSchema,
        automation: { policy: "confirm", reason: "Changes voice provider configuration or API keys." },
      },
    },
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      try {
        return Response.json(await voiceManager.getSettings(), { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        return voiceErrorResponse(error);
      }
    },
    async PUT(req: Request, _ctx: RouteContext): Promise<Response> {
      const result = await parseAndValidate(VoiceSettingsUpdateSchema, req);
      if (!result.success) {
        return result.response;
      }
      try {
        return Response.json(await voiceManager.updateSettings(result.data), { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        return voiceErrorResponse(error);
      }
    },
  },

  "/api/voice/settings/api-key": {
    auth: "user",
    sameOrigin: "mutations",
    tags: ["voice"],
    description: "Read only the saved shared Voice provider API key. Returns JSON { \"apiKey\": string | null }.",
    operations: {
      GET: {
        description: "Read only the saved shared Voice provider API key. Returns JSON { \"apiKey\": string | null }.",
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: VoiceApiKeyResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      try {
        return Response.json({ apiKey: await voiceManager.getApiKey() }, { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        return voiceErrorResponse(error);
      }
    },
  },

  "/api/voice/settings/live-api-key": {
    auth: "user",
    sameOrigin: "mutations",
    tags: ["voice"],
    description: "Read only the saved dedicated Live Voice API key (used when live.useVoiceProvider is false; otherwise read GET /api/voice/settings/api-key). Returns JSON { \"apiKey\": string | null }.",
    operations: {
      GET: {
        description: "Read only the saved dedicated Live Voice API key (used when live.useVoiceProvider is false; otherwise read GET /api/voice/settings/api-key). Returns JSON { \"apiKey\": string | null }.",
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: VoiceApiKeyResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      try {
        return Response.json({ apiKey: await voiceManager.getLiveApiKey() }, { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        return voiceErrorResponse(error);
      }
    },
  },

  "/api/voice/validate": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Validate transcription, text-generation, or Live Voice; Live validation requires a browser-generated WebRTC offer.",
    requestSchema: VoiceValidationRequestSchema,
    operations: {
      POST: {
        requestSchema: VoiceValidationRequestSchema,
        querySchema: undefined,
        automation: executionAutomation("confirm", "Validates the configured voice provider capability."),
      },
    },
    async POST(req: Request, _ctx: RouteContext): Promise<Response> {
      const result = await parseAndValidate(VoiceValidationRequestSchema, req);
      if (!result.success) {
        return result.response;
      }
      try {
        const options: { signal: AbortSignal; sdp?: string } = { signal: req.signal };
        if (result.data.capability === "live") options.sdp = result.data.sdp;
        const settings = await voiceManager.validateCapability(result.data.capability, options);
        return successResponse({ settings });
      } catch (error) {
        return voiceErrorResponse(error);
      }
    },
  },

  "/api/voice/transcribe": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Transcribe an audio recording with the user's configured provider.",
    operations: {
      POST: { requestSchema: undefined, querySchema: undefined, automation: executionAutomation("confirm", "Transcribes an uploaded recording with the configured provider.", { requestFormat: "raw" }) },
    },
    async POST(req: Request, _ctx: RouteContext): Promise<Response> {
      let form: FormData;
      try {
        const body = await readRequestBodyWithLimit(req, VOICE_MAX_UPLOAD_BYTES);
        form = await new Response(body.buffer as ArrayBuffer, {
          headers: {
            "Content-Type": req.headers.get("content-type") ?? "",
          },
        }).formData();
      } catch (error) {
        if (
          req.signal.aborted
          || error instanceof DOMException && error.name === "AbortError"
        ) {
          throw error;
        }
        if (isDomainError(error) && error.code === "voice_audio_too_large") {
          return voiceErrorResponse(error);
        }
        return errorResponse(
          "voice_invalid_audio_request",
          "The audio upload could not be read.",
          400,
        );
      }
      const file = form.get("file");
      if (!(file instanceof File)) {
        return errorResponse(
          "voice_invalid_audio_request",
          "An audio file is required.",
          400,
        );
      }

      try {
        const text = await voiceManager.transcribe(
          file,
          file.name || "recording",
          file.type || "application/octet-stream",
          req.signal,
        );
        return Response.json({ text });
      } catch (error) {
        return voiceErrorResponse(error);
      }
    },
  },

  "/api/voice/translate": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Translate selected transcript text with the user's validated shared text-generation model.",
    requestSchema: VoiceTranslationRequestSchema,
    responseSchema: VoiceTranslationResponseSchema,
    operations: {
      POST: {
        requestSchema: VoiceTranslationRequestSchema,
        querySchema: undefined,
        responseSchema: VoiceTranslationResponseSchema,
        automation: executionAutomation("confirm", "Sends selected transcript text to the configured translation provider."),
      },
    },
    async POST(req: Request, _ctx: RouteContext): Promise<Response> {
      const result = await parseAndValidate(VoiceTranslationRequestSchema, req);
      if (!result.success) {
        return result.response;
      }
      try {
        const translatedText = await voiceManager.translateText(
          result.data.text,
          result.data.targetLanguage,
          req.signal,
        );
        return Response.json({ translatedText });
      } catch (error) {
        if (
          req.signal.aborted
          || error instanceof DOMException && error.name === "AbortError"
        ) {
          throw error;
        }
        return voiceErrorResponse(error);
      }
    },
  },
});

export function createVoiceSpeechRoutes(manager: typeof voiceManager) {
  return defineRoutes({
    "/api/chats/:id/messages/:messageId/speech": {
      auth: "user",
      sameOrigin: "mutations",
      description: "Generate a spoken summary for an existing assistant message in an owned chat.",
      operations: {
        POST: { requestSchema: undefined, querySchema: undefined, automation: executionAutomation("read", "Synthesized speech requires file delivery.", { responseFormat: "file" }) },
      },
      async POST(req: Request, ctx: RouteContext): Promise<Response> {
        return assistantMessageSpeechResponse(req, () => chatManager.getAssistantMessage(
          ctx.params["id"]!, ctx.params["messageId"]!,
        ), manager);
      },
    },
  });
}

export async function assistantMessageSpeechResponse(
  req: Request,
  getMessage: () => Promise<PersistedMessage | null>,
  manager = voiceManager,
): Promise<Response> {
  if (req.body !== null) {
    return errorResponse(
      "voice_invalid_speech_request",
      "Speech can only be generated from an existing assistant message.",
      400,
    );
  }
  try {
    const message = await getMessage();
    if (!message) {
      return errorResponse("not_found", "Assistant message not found", 404);
    }
    const audio = await manager.synthesizeSummarySpeech(
      message.content,
      req.signal,
    );
    return new Response(audio.audio, {
      headers: {
        "Content-Type": audio.contentType,
        "Cache-Control": "no-store",
        "Content-Length": String(audio.audio.byteLength),
      },
    });
  } catch (error) {
    if (
      req.signal.aborted
      || error instanceof DOMException && error.name === "AbortError"
    ) {
      throw error;
    }
    return voiceErrorResponse(error);
  }
}

export const voiceRoutes = defineRoutes({
  ...voiceBaseRoutes,
  ...createVoiceSpeechRoutes(voiceManager),
});
