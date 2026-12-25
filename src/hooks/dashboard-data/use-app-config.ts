import { type WebAppConfigState } from "@/platform/web/webapp-config";
import { isBrowserCollaborationClient } from "@/client-sdk/browser-runtime";

export interface UseAppConfigResult {
  remoteOnly: boolean;
  version: string | null;
}

export function useAppConfig(config: WebAppConfigState["config"]): UseAppConfigResult {
  const remoteOnly = isBrowserCollaborationClient() || Boolean(config && "remoteOnly" in config && config.remoteOnly === true);
  const version = config?.version ?? null;

  return {
    remoteOnly,
    version,
  };
}
