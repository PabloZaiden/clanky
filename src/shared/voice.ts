/**
 * Browser-safe types for the optional per-user voice features.
 */

export const VOICE_CAPABILITIES = ["transcription", "text", "live"] as const;
export type VoiceCapability = (typeof VOICE_CAPABILITIES)[number];

export const VOICE_MAX_TEXT_CHARS = 30_000;
export const LIVE_VOICE_MAX_PERSONAL_INSTRUCTIONS_CHARS = 4_000;
export const VOICE_TRANSLATION_LANGUAGES = [
  "en", "es", "pt", "fr", "de", "it", "nl", "pl", "uk", "ru",
  "ar", "hi", "zh", "ja", "ko", "tr", "sv",
] as const;
export type VoiceTranslationLanguage = (typeof VOICE_TRANSLATION_LANGUAGES)[number];

export const VOICE_TRANSLATION_LANGUAGE_NAMES: Record<VoiceTranslationLanguage, string> = {
  en: "English",
  es: "Spanish",
  pt: "Portuguese",
  fr: "French",
  de: "German",
  it: "Italian",
  nl: "Dutch",
  pl: "Polish",
  uk: "Ukrainian",
  ru: "Russian",
  ar: "Arabic",
  hi: "Hindi",
  zh: "Chinese",
  ja: "Japanese",
  ko: "Korean",
  tr: "Turkish",
  sv: "Swedish",
};

export const VOICE_LANGUAGE_HINTS = ["es", "en"] as const;
export type VoiceLanguageHint = (typeof VOICE_LANGUAGE_HINTS)[number];
export const DEFAULT_VOICE_LANGUAGE_HINTS: VoiceLanguageHint[] = [
  ...VOICE_LANGUAGE_HINTS,
];

const VOICE_AUDIO_EXTENSION_BY_MIME_TYPE: Readonly<Record<string, string>> = {
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/mp3": "mp3",
  "audio/mpeg": "mp3",
  "audio/mp4": "mp4",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/webm": "webm",
};

export function getVoiceAudioExtension(mimeType: string): string {
  const normalizedMimeType = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return VOICE_AUDIO_EXTENSION_BY_MIME_TYPE[normalizedMimeType] ?? "webm";
}

export type VoiceValidationState = "unconfigured" | "unvalidated" | "valid" | "invalid";

export interface VoiceCapabilityStatus {
  configured: boolean;
  validated: boolean;
  state: VoiceValidationState;
  checkedAt: string | null;
  error: string | null;
}

export interface VoiceSettings {
  baseUrl: string;
  apiKey: string | null;
  apiKeyConfigured: boolean;
  models: {
    transcription: string;
    text: string;
  };
  languageHints: VoiceLanguageHint[];
  capabilities: Record<VoiceCapability, VoiceCapabilityStatus>;
  piper: {
    available: boolean;
  };
  live: LiveVoiceSettings;
}

export interface LiveVoiceSettings {
  useVoiceProvider: boolean;
  baseUrl: string;
  apiKey: string | null;
  apiKeyConfigured: boolean;
  model: string;
  personalInstructions: string;
  configured: boolean;
  globalConfigured: boolean;
}

export interface LiveVoiceSettingsUpdate {
  useVoiceProvider: boolean;
  baseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model: string;
  personalInstructions?: string;
}

export type LiveVoiceMode = "global" | "chat";

export interface LiveVoiceCallState {
  id: string;
  mode: LiveVoiceMode;
  chatId: string | null;
  chatName: string | null;
  status: "connecting" | "active" | "closing" | "closed" | "failed";
  error: string | null;
  processing: boolean;
  intention: string | null;
}

export interface LiveVoiceSessionResponse {
  call: LiveVoiceCallState;
  sdp: string;
}

export interface VoiceSettingsUpdate {
  baseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  models: VoiceSettings["models"];
  languageHints: VoiceLanguageHint[];
  live?: LiveVoiceSettingsUpdate;
}
