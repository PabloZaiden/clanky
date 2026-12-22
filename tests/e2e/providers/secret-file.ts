import { stat } from "node:fs/promises";

export const SECRET_TOOL = "clanky_request_secret";
export const LIST_SECRETS_TOOL = "clanky_list_secrets";
const PREFIX = "Secret request: ";
const LIST_MARKER = "List secrets request";

export function secretRequest(prompt: string): Record<string, unknown> | undefined {
  const line = prompt.split("\n").find((value) => value.includes(PREFIX));
  return line ? JSON.parse(line.slice(line.indexOf(PREFIX) + PREFIX.length)) : undefined;
}

export function isListSecretsRequest(prompt: string): boolean {
  return prompt.split("\n").some((line) => line.trim() === LIST_MARKER);
}

export function formatListedSecrets(result: unknown): string {
  return `Secrets listed: ${JSON.stringify(result)}`;
}

export async function consumeSecretFile(result: unknown): Promise<string> {
  if (typeof result !== "object" || result === null || !("status" in result)) {
    throw new Error("The native secret tool returned an invalid result.");
  }
  if (result.status === "declined") return "Secret declined.";
  if (result.status !== "saved" || !("path" in result) || typeof result.path !== "string"
    || !("expiresAt" in result) || typeof result.expiresAt !== "number") {
    throw new Error("The native secret tool did not return a file reference.");
  }
  const fileStat = await stat(result.path);
  const mode = fileStat.mode & 0o777;
  const cli = Bun.spawn([process.execPath, "-e", `
    const bytes = await Bun.stdin.bytes();
    process.stdout.write(JSON.stringify({
      sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      bytes: bytes.byteLength,
    }));
  `], { stdin: Bun.file(result.path), stdout: "pipe", stderr: "pipe" });
  const [output, diagnostic, exitCode] = await Promise.all([
    new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited,
  ]);
  if (exitCode !== 0) throw new Error(`The external secret-consuming CLI failed: ${diagnostic}`);
  return `Secret file used: ${JSON.stringify({ path: result.path, expiresAt: result.expiresAt, mode, ...JSON.parse(output) })}`;
}
