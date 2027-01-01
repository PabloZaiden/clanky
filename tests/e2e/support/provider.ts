/**
 * Installs deterministic native fixtures as normal provider executables.
 */

import { chmod, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dir, "../../..");
const CODEX_PATH = resolve(ROOT_DIR, "tests", "e2e", "providers", "codex.ts");
const COPILOT_NATIVE_PATH = resolve(ROOT_DIR, "tests", "e2e", "providers", "copilot-native.ts");
const OPENCODE_NATIVE_PATH = resolve(ROOT_DIR, "tests", "e2e", "providers", "opencode-native.ts");
const CLAUDE_NATIVE_PATH = resolve(ROOT_DIR, "tests", "e2e", "providers", "claude-native.ts");
const GROK_NATIVE_PATH = resolve(ROOT_DIR, "tests", "e2e", "providers", "grok-native.ts");
const GITHUB_PATH = resolve(ROOT_DIR, "tests", "e2e", "providers", "github.ts");

export async function installExternalCodexProvider(binDirectory: string): Promise<void> {
  await installProviderExecutable(binDirectory, "codex", CODEX_PATH);
}

export async function installExternalNativeCopilotProvider(binDirectory: string): Promise<void> {
  await installProviderExecutable(binDirectory, "copilot", COPILOT_NATIVE_PATH);
}

export async function installExternalNativeOpenCodeProvider(binDirectory: string): Promise<void> {
  await installProviderExecutable(binDirectory, "opencode2", OPENCODE_NATIVE_PATH);
}

export async function installExternalNativeClaudeProvider(binDirectory: string): Promise<void> {
  await installProviderExecutable(binDirectory, "claude", CLAUDE_NATIVE_PATH);
}

export async function installExternalNativeGrokProvider(binDirectory: string): Promise<void> {
  await installProviderExecutable(binDirectory, "grok", GROK_NATIVE_PATH);
}

export async function installProviderAuthFixtures(binDirectory: string): Promise<void> {
  const fixture = resolve(ROOT_DIR, "tests", "e2e", "providers", "provider-auth-fixtures.ts");
  for (const name of ["copilot", "codex", "opencode2", "claude", "grok"]) {
    await installProviderExecutable(binDirectory, name, fixture, name);
  }
}

async function installProviderExecutable(binDirectory: string, name: string, providerPath: string, ...args: string[]): Promise<void> {
  await mkdir(binDirectory, { recursive: true, mode: 0o700 });
  const executable = process.execPath;
  const wrapperPath = join(binDirectory, name);
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  await Bun.write(
    wrapperPath,
    `#!/bin/sh\nexec ${[executable, providerPath, ...args].map(quote).join(" ")} "$@"\n`,
  );
  await chmod(wrapperPath, 0o700);
}

export async function installExternalGitHubProvider(
  binDirectory: string,
): Promise<void> {
  await installProviderExecutable(binDirectory, "gh", GITHUB_PATH);
}
