/**
 * Browser-safe types for the optional per-user voice features.
 */

export const VOICE_CAPABILITIES = ["transcription", "text", "live"] as const;
export type VoiceCapability = (typeof VOICE_CAPABILITIES)[number];

export const VOICE_MAX_TEXT_CHARS = 30_000;
export const LIVE_VOICE_MAX_PERSONAL_INSTRUCTIONS_CHARS = 4_000;

export interface LiveVoiceOption {
  readonly id: LiveVoiceId;
  readonly name: string;
  readonly language: string;
  readonly region: string | null;
  readonly presentation: "feminine" | "masculine";
}

export const LIVE_VOICE_OPTIONS = [
  { id: "marin", name: "Marin", language: "English", region: "US", presentation: "feminine" },
  { id: "cedar", name: "Cedar", language: "English", region: "US", presentation: "masculine" },
  { id: "gleam", name: "Gleam", language: "English", region: "North America", presentation: "feminine" },
  { id: "meridian", name: "Meridian", language: "English", region: "North America", presentation: "masculine" },
  { id: "delta", name: "Delta", language: "English", region: "Southern US", presentation: "feminine" },
  { id: "cinder", name: "Cinder", language: "English", region: "Southern US", presentation: "masculine" },
  { id: "halo", name: "Halo", language: "English", region: "UK", presentation: "feminine" },
  { id: "vesper", name: "Vesper", language: "English", region: "UK", presentation: "masculine" },
  { id: "pearl", name: "Pearl", language: "English", region: "Australia", presentation: "feminine" },
  { id: "quartz", name: "Quartz", language: "English", region: "Australia", presentation: "feminine" },
  { id: "ripple", name: "Ripple", language: "English", region: "Australia", presentation: "masculine" },
  { id: "willow", name: "Willow", language: "English", region: "Ireland", presentation: "feminine" },
  { id: "stone", name: "Stone", language: "English", region: "Ireland", presentation: "masculine" },
  { id: "beacon", name: "Beacon", language: "English", region: "Philippines", presentation: "masculine" },
  { id: "brise", name: "Brise", language: "French", region: null, presentation: "feminine" },
  { id: "sillage", name: "Sillage", language: "French", region: null, presentation: "masculine" },
  { id: "nuri", name: "Nuri", language: "German", region: null, presentation: "feminine" },
  { id: "juni", name: "Juni", language: "German", region: null, presentation: "feminine" },
  { id: "flitz", name: "Flitz", language: "German", region: null, presentation: "masculine" },
  { id: "nira", name: "Nira", language: "Hindi", region: null, presentation: "feminine" },
  { id: "harema", name: "Harema", language: "Japanese", region: null, presentation: "feminine" },
  { id: "shida", name: "Shida", language: "Japanese", region: null, presentation: "masculine" },
  { id: "noeul", name: "Noeul", language: "Korean", region: null, presentation: "feminine" },
  { id: "bossa", name: "Bossa", language: "Portuguese", region: "Brazil", presentation: "feminine" },
  { id: "tempo", name: "Tempo", language: "Portuguese", region: "Brazil", presentation: "masculine" },
  { id: "calandria", name: "Calandria", language: "Spanish", region: "Argentina", presentation: "feminine" },
  { id: "compas", name: "Compás", language: "Spanish", region: "Argentina", presentation: "masculine" },
  { id: "hornero", name: "Hornero", language: "Spanish", region: "Argentina", presentation: "masculine" },
  { id: "luciernaga", name: "Luciérnaga", language: "Spanish", region: "Mexico", presentation: "feminine" },
  { id: "destello", name: "Destello", language: "Spanish", region: "Mexico", presentation: "masculine" },
] as const;

export type LiveVoiceId = (typeof LIVE_VOICE_OPTIONS)[number]["id"];
export type LiveVoiceSelection = "" | LiveVoiceId;

export const LIVE_VOICE_IDS = LIVE_VOICE_OPTIONS.map((option) => option.id) as [LiveVoiceId, ...LiveVoiceId[]];

const LIVE_VOICE_ID_SET = new Set<string>(LIVE_VOICE_IDS);

export function isLiveVoiceSelection(value: unknown): value is LiveVoiceSelection {
  return value === "" || (typeof value === "string" && LIVE_VOICE_ID_SET.has(value));
}

export function formatLiveVoiceLabel(option: LiveVoiceOption): string {
  const details = option.region
    ? `${option.region}, ${option.presentation}`
    : option.presentation;
  return `${option.name} — ${option.language} (${details})`;
}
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
  apiKeyConfigured: boolean;
  models: {
    transcription: string;
    text: string;
  };
  languageHints: VoiceLanguageHint[];
  capabilities: Record<VoiceCapability, VoiceCapabilityStatus>;
  localSpeech: {
    available: boolean;
  };
  live: LiveVoiceSettings;
}

export interface LiveVoiceSettings {
  useVoiceProvider: boolean;
  baseUrl: string;
  apiKeyConfigured: boolean;
  model: string;
  voice: LiveVoiceSelection;
  personalInstructions: string;
  configured: boolean;
  globalConfigured: boolean;
}

export interface VoiceApiKeyResponse {
  apiKey: string | null;
}

export interface LiveVoiceSettingsUpdate {
  useVoiceProvider: boolean;
  baseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model: string;
  voice?: LiveVoiceSelection;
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
  paused: boolean;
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
