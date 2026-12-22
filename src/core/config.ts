/**
 * Application configuration helpers.
 * Reads configuration from environment variables.
 */

import type { AppConfig } from "@/contracts";

export function isTruthyEnvFlag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "true" || value === "1" || value === "yes";
}

/**
 * Check if the application is running in remote-only mode.
 * When enabled, spawning local servers is disabled and only
 * connecting to remote servers is allowed.
 * 
 * Set CLANKY_REMOTE_ONLY=true, 1, or yes to enable.
 */
export function isRemoteOnlyMode(): boolean {
  return isTruthyEnvFlag("CLANKY_REMOTE_ONLY");
}

/**
 * Get the current application configuration.
 */
export function getAppConfig(): AppConfig {
  return {
    remoteOnly: isRemoteOnlyMode(),
    publicBasePath: null,
  };
}
