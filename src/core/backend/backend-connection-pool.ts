import type { BackendConnectionConfig } from "../../backends/types";
import type { RuntimeServerSettings } from "@/shared/settings";

/**
 * Build a BackendConnectionConfig from ServerSettings and a directory.
 * This is a utility function for cases where you have settings that aren't
 * from the backendManager (e.g., testing a connection with proposed settings).
 */
export function buildConnectionConfig(
  settings: RuntimeServerSettings,
  directory: string,
  runtimeEnvironment?: Record<string, string>,
): BackendConnectionConfig {
  return {
    provider: settings.agent.provider,
    ...(runtimeEnvironment ? { env: runtimeEnvironment } : {}),
    managedEnvironment: runtimeEnvironment,
    directory,
  };
}
