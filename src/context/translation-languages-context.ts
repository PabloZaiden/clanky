import { createContext, useContext } from "react";
import type { VoiceTranslationLanguage } from "@/shared";

export const EMPTY_TRANSLATION_LANGUAGES: readonly VoiceTranslationLanguage[] = Object.freeze([]);

export const TranslationLanguagesContext = createContext<readonly VoiceTranslationLanguage[]>(
  EMPTY_TRANSLATION_LANGUAGES,
);

export function useTranslationLanguages(): readonly VoiceTranslationLanguage[] {
  return useContext(TranslationLanguagesContext);
}
