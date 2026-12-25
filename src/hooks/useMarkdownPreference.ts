import { browserPreferences } from "../client-sdk/browser-preferences";
import { useBooleanPreference, type BooleanPreferenceResult } from "./useBooleanPreference";

export type UseMarkdownPreferenceResult = BooleanPreferenceResult;

/**
 * Hook for managing the global markdown rendering preference.
 * The setting persists across browser sessions.
 */
export function useMarkdownPreference(): UseMarkdownPreferenceResult {
  return useBooleanPreference({
    browserPreference: browserPreferences.markdown,
    endpoint: "/api/preferences/markdown-rendering",
    label: "markdown",
    logger: "useMarkdownPreference",
    throwOnError: false,
  });
}
