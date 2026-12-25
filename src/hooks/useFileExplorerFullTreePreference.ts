import { browserPreferences } from "../client-sdk/browser-preferences";
import { useBooleanPreference, type BooleanPreferenceResult } from "./useBooleanPreference";

export type UseFileExplorerFullTreePreferenceResult = BooleanPreferenceResult;

export function useFileExplorerFullTreePreference(): UseFileExplorerFullTreePreferenceResult {
  return useBooleanPreference({
    browserPreference: browserPreferences.fullTree,
    endpoint: "/api/preferences/file-explorer-full-tree",
    label: "file explorer full-tree",
    logger: "useFileExplorerFullTreePreference",
    throwOnError: true,
  });
}
