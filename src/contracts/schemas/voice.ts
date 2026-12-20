/**
 * Request schemas for the provider-neutral voice API.
 */

import { z } from "zod";
import { ControlClientContextSchema } from "@/shared/control-interactions";
import {
  DEFAULT_VOICE_LANGUAGE_HINTS,
  LIVE_VOICE_IDS,
  LIVE_VOICE_MAX_PERSONAL_INSTRUCTIONS_CHARS,
  VOICE_CAPABILITIES,
  VOICE_LANGUAGE_HINTS,
  VOICE_MAX_TEXT_CHARS,
  VOICE_TRANSLATION_LANGUAGES,
} from "@/shared";

const VoiceModelsSchema = z.object({
  transcription: z.string().trim().max(200, "transcription model is too long"),
  text: z.string().trim().max(200, "text model is too long"),
});

export const VoiceCapabilityStatusSchema = z.object({
  configured: z.boolean(),
  validated: z.boolean(),
  state: z.enum(["unconfigured", "unvalidated", "valid", "invalid"]),
  checkedAt: z.string().nullable(),
  error: z.string().nullable(),
}).strict();

export const VoiceSettingsResponseSchema = z.object({
  baseUrl: z.string(),
  apiKeyConfigured: z.boolean(),
  models: VoiceModelsSchema,
  languageHints: z.array(z.enum(VOICE_LANGUAGE_HINTS)),
  capabilities: z.object({
    transcription: VoiceCapabilityStatusSchema,
    text: VoiceCapabilityStatusSchema,
    live: VoiceCapabilityStatusSchema,
  }).strict(),
  piper: z.object({ available: z.boolean() }).strict(),
  live: z.object({
    useVoiceProvider: z.boolean(),
    baseUrl: z.string(),
    apiKeyConfigured: z.boolean(),
    model: z.string(),
    voice: z.union([z.literal(""), z.enum(LIVE_VOICE_IDS)]),
    personalInstructions: z.string(),
    configured: z.boolean(),
    globalConfigured: z.boolean(),
  }).strict(),
}).strict();

export const VoiceApiKeyResponseSchema = z.object({
  apiKey: z.string().nullable(),
}).strict();

export const VoiceSettingsUpdateSchema = z.object({
  baseUrl: z.string().trim().max(2_000, "base URL is too long"),
  apiKey: z.string().trim().max(10_000, "API key is too long").optional(),
  clearApiKey: z.boolean().optional().default(false),
  models: VoiceModelsSchema,
  languageHints: z.array(z.enum(VOICE_LANGUAGE_HINTS)).max(2).default(
    [...DEFAULT_VOICE_LANGUAGE_HINTS],
  ),
  live: z.object({
    useVoiceProvider: z.boolean(),
    baseUrl: z.string().trim().max(2_000),
    apiKey: z.string().trim().max(10_000).optional(),
    clearApiKey: z.boolean().optional(),
    model: z.string().trim().max(200),
    voice: z.union([z.literal(""), z.enum(LIVE_VOICE_IDS)]).optional(),
    personalInstructions: z.string().max(
      LIVE_VOICE_MAX_PERSONAL_INSTRUCTIONS_CHARS,
      "Personal instructions must be at most 4,000 characters",
    ).optional(),
  }).strict().optional(),
});

export const VoiceCapabilitySchema = z.enum(VOICE_CAPABILITIES);

export const VoiceTranslationRequestSchema = z.object({
  text: z.string().trim().min(1, "Text is required").max(VOICE_MAX_TEXT_CHARS, "Text is too long"),
  targetLanguage: z.enum(VOICE_TRANSLATION_LANGUAGES),
}).strict();

export const VoiceTranslationResponseSchema = z.object({
  translatedText: z.string().min(1, "Translated text is required"),
}).strict();

export const VoiceValidationRequestSchema = z.discriminatedUnion("capability", [
  z.object({ capability: z.literal("transcription") }),
  z.object({ capability: z.literal("text") }),
  z.object({
    capability: z.literal("live"),
    sdp: z.string().min(1).max(65_536),
  }),
]);

export const LiveVoiceSessionRequestSchema = z.object({
  sdp: z.string().min(1).max(65_536),
  clientId: z.string().uuid(),
  context: ControlClientContextSchema,
}).strict();

export const LiveVoiceHeartbeatSchema = z.object({
  clientId: z.string().uuid(),
  context: ControlClientContextSchema,
}).strict();
export const LiveVoiceCloseSchema = z.object({ clientId: z.string().uuid() }).strict();
export const LiveVoiceVideoSourceSchema = z.enum(["off", "camera", "screen"]);

export const LiveVoiceCameraStateSchema = z.object({
  clientId: z.string().uuid(),
  active: z.boolean(),
  source: LiveVoiceVideoSourceSchema.optional(),
  label: z.string().trim().max(200).nullable().optional(),
}).strict();

export const LiveVoiceMediaStateSchema = z.object({
  clientId: z.string().uuid(),
  videoSource: LiveVoiceVideoSourceSchema.optional(),
  videoLabel: z.string().trim().max(200).nullable().optional(),
  appAudioActive: z.boolean().optional(),
  appAudioLabel: z.string().trim().max(200).nullable().optional(),
}).strict();

export type LiveVoiceVideoSource = z.infer<typeof LiveVoiceVideoSourceSchema>;
export type LiveVoiceMediaStateUpdate = Omit<z.infer<typeof LiveVoiceMediaStateSchema>, "clientId">;
export const LiveVoiceSnapshotSchema = z.object({
  clientId: z.string().uuid(),
  requestId: z.string().uuid(),
  mimeType: z.literal("image/jpeg"),
  data: z.string().min(1).max(2_100_000),
}).strict();
export const LiveVoiceConfirmationResponseSchema = z.object({
  clientId: z.string().uuid(),
  approved: z.boolean(),
}).strict();
export const LiveVoiceAvailabilityResponseSchema = z.object({
  supported: z.boolean(),
}).strict();

export type LiveVoiceAvailabilityResponse = z.infer<typeof LiveVoiceAvailabilityResponseSchema>;

export type VoiceSettingsUpdateRequest = z.infer<typeof VoiceSettingsUpdateSchema>;
export type VoiceTranslationRequest = z.infer<typeof VoiceTranslationRequestSchema>;
export type VoiceTranslationResponse = z.infer<typeof VoiceTranslationResponseSchema>;
export type VoiceValidationRequest = z.infer<typeof VoiceValidationRequestSchema>;
