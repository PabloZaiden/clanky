/**
 * External native peers coordinate background work through real result files.
 */
import { rename } from "node:fs/promises";

export const BACKGROUND_DELEGATED = "Background work delegated; the report will arrive independently.";

export interface BackgroundWork {
  resultPath: string;
}

export interface BackgroundControlRequest {
  name: string;
  input: Record<string, unknown>;
}

export function backgroundWork(prompt: string): BackgroundWork | undefined {
  const resultPath = /\[background-result:([^\]\r\n]+)\]/.exec(prompt)?.[1];
  return resultPath ? { resultPath } : undefined;
}

export async function publishBackgroundResult(path: string, report: string): Promise<void> {
  const pending = `${path}.pending`;
  await Bun.write(pending, report);
  await rename(pending, path);
}

export function backgroundControlRequests(prompt: string): BackgroundControlRequest[] {
  return prompt.split("\n")
    .filter((line) => line.startsWith("Background control request: "))
    .flatMap((line) => JSON.parse(line.slice("Background control request: ".length)) as BackgroundControlRequest[]);
}

export async function readBackgroundFile(path: string, signal: AbortSignal): Promise<string | undefined> {
  const deadline = Date.now() + 10_000;
  while (!signal.aborted) {
    if (await Bun.file(path).exists()) return await Bun.file(path).text();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Background work timed out waiting for ${path}.`);
    await new Promise<void>((resolve) => {
      const complete = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", complete);
        resolve();
      };
      const timer = setTimeout(complete, Math.min(25, remaining));
      signal.addEventListener("abort", complete, { once: true });
      if (signal.aborted) complete();
    });
  }
  return undefined;
}
