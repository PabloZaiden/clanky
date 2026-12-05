import {
  isTruthyEnv,
  readRuntimeConfig as readCoreRuntimeConfig,
  readWebAppConfig,
  safeRuntimeConfig as safeCoreRuntimeConfig,
  webAppConfigPath,
  type RuntimeConfig as CoreRuntimeConfig,
} from "@pablozaiden/webapp/server";
import { readLocalServerConfiguration, readStoredServerConfiguration, type StoredConfiguration } from "../../persistence/server-configuration";

export * from "@pablozaiden/webapp/server";

export interface RuntimeConfig extends CoreRuntimeConfig {
  passkeyDisabled: boolean;
  authIssuer?: string;
  managedTls: boolean;
  managedTlsEndpoint?: string;
}

export function readRuntimeConfig(input: Parameters<typeof readCoreRuntimeConfig>[0] & {
  readRelayConfiguration?: boolean;
  storedConfiguration?: StoredConfiguration;
}): RuntimeConfig {
  const config = readCoreRuntimeConfig(input);
  const { config: persisted, path } = input.storedConfiguration ?? (input.readRelayConfiguration
    ? { config: readWebAppConfig(config.dataDir), path: webAppConfigPath(config.dataDir) }
    : readLocalServerConfiguration(config.dataDir));
  const environment = input.environment ?? process.env;
  const managedTls = environment[`${config.envPrefix}_MANAGED_TLS`] !== undefined
    ? isTruthyEnv(environment[`${config.envPrefix}_MANAGED_TLS`])
    : persisted.serve?.options?.["managed-tls"] === true;
  const endpoint = persisted.serve?.options?.["managed-tls-endpoint"];
  const managedTlsEndpoint = config.publicBaseUrl ?? (typeof endpoint === "string" ? endpoint : undefined);
  return {
    ...config,
    host: environment[`${config.envPrefix}_HOST`]?.trim() ? config.host : persisted.server?.host ?? config.host,
    port: environment[`${config.envPrefix}_PORT`]?.trim() ? config.port : persisted.server?.port ?? config.port,
    configPath: path,
    developmentSourcePath: persisted.development?.sourcePath,
    passkeyDisabled: isTruthyEnv(environment[`${config.envPrefix}_DISABLE_PASSKEY`]),
    authIssuer: environment[`${config.envPrefix}_AUTH_ISSUER`]?.trim() || undefined,
    managedTls,
    managedTlsEndpoint,
    ...(managedTls ? {
      publicBaseUrl: managedTlsEndpoint,
      trustProxy: { ...config.trustProxy, enabled: false },
    } : {}),
  };
}

export async function resolveRuntimeConfig(input: Parameters<typeof readRuntimeConfig>[0]): Promise<RuntimeConfig> {
  if (input.readRelayConfiguration || input.storedConfiguration) return readRuntimeConfig(input);
  const config = readCoreRuntimeConfig(input);
  return readRuntimeConfig({
    ...input,
    storedConfiguration: await readStoredServerConfiguration(
      config.dataDir, (input.environment ?? process.env)[`${config.envPrefix}_DATABASE_URL`] ?? null,
    ),
  });
}

export function safeRuntimeConfig(config: RuntimeConfig): Record<string, unknown> {
  return {
    ...safeCoreRuntimeConfig(config),
    passkeyDisabled: config.passkeyDisabled,
    authIssuer: config.authIssuer,
    configPath: config.configPath,
    developmentSourcePath: config.developmentSourcePath,
    managedTls: config.managedTls,
    managedTlsEndpoint: config.managedTlsEndpoint,
  };
}
