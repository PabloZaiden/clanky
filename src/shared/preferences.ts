/**
 * Shared preference types for Clanky.
 *
 * Types in this module are shared between the frontend (hooks)
 * and backend (persistence layer). They are the single source
 * of truth for preference value shapes.
 *
 * @module types/preferences
 */

import type { ModelConfig } from "./model";
import type { HarnessAdapter } from "./harness-events";
import type { VoiceTranslationLanguage } from "./voice";

export interface TranslationSettings {
  enabled: boolean;
  languages: VoiceTranslationLanguage[];
}

export const DEFAULT_TRANSLATION_SETTINGS: TranslationSettings = {
  enabled: false,
  languages: [],
};

export const DEFAULT_SCHEDULER_TIMEZONE = "UTC";

export function isValidIanaTimeZone(timezone: string): boolean {
  try {
    Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export interface LastModelPreference {
  providerID: string;
  modelID: string;
  /** An empty or omitted variant selects the model's default. */
  variant?: string;
}

export const HOME_ROUTING_GUIDANCE_MAX_LENGTH = 16_000;

export interface QuickChatSettings {
  workspaceId: string;
  adapter?: HarnessAdapter | null;
  model: ModelConfig | null;
  useWorktree: boolean;
  homeRoutingGuidance?: string;
}

export const DEFAULT_QUICK_CHAT_SETTINGS: QuickChatSettings = {
  workspaceId: "",
  adapter: null,
  model: null,
  useWorktree: false,
  homeRoutingGuidance: "",
};
