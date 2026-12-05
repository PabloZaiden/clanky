import { resolve } from "node:path";
import { readRuntimeConfig } from "@/platform/server";
import { type RuntimeEnvironment } from "@pablozaiden/webapp/server";
import { readLocalServerConfiguration } from "../persistence/server-configuration";
import {
  resolveServeOptionValues,
} from "@/platform/cli";
import { CLANKY_SERVE_OPTIONS } from "./serve-options";

export interface WorkerRuntimeConfiguration {
  dataDir: string;
  workerDirectory: string;
  workerExecutionEnabled: boolean;
  relayOnly: boolean;
  host: string;
  port: number;
}

export function resolveWorkerRuntimeConfiguration(input: {
  environment?: RuntimeEnvironment;
  cwd?: string;
} = {}): WorkerRuntimeConfiguration {
  const environment = input.environment ?? process.env;
  const runtime = readRuntimeConfig({
    appName: "Clanky",
    envPrefix: "CLANKY",
    appDirectoryName: ".clanky",
    environment,
  });
  const persisted = readLocalServerConfiguration(runtime.dataDir).config;
  const values = resolveServeOptionValues({
    definitions: CLANKY_SERVE_OPTIONS,
    envPrefix: "CLANKY",
    environment,
    persisted,
  });
  const configuredDirectory = values["worker-directory"];
  const workerDirectory = resolve(
    input.cwd ?? process.cwd(),
    typeof configuredDirectory === "string" && configuredDirectory.trim()
      ? configuredDirectory.trim()
      : ".",
  );

  return {
    dataDir: runtime.dataDir,
    workerDirectory,
    workerExecutionEnabled: values["worker-execution-enabled"] !== false,
    relayOnly: values["relay-only"] === true,
    host: runtime.host,
    port: runtime.port,
  };
}
