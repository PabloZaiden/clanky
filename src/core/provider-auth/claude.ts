/**
 * Detection-only Claude Code authentication status probe.
 * Does not wrap `claude auth login`; users authenticate directly on the execution host.
 */

import { z } from "zod";
import type { ProviderAuthStatus } from "@/shared/provider-auth";

const CLAUDE_AUTH_STATUS_TIMEOUT_MS = 10_000;
const CLAUDE_MANUAL_LOGIN_COMMAND = "claude auth login";

const ClaudeAuthStatusOutputSchema = z.object({
  loggedIn: z.boolean().optional(),
  authMethod: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  apiProvider: z.string().nullable().optional(),
});

export async function checkClaudeAuthStatus(
  directory: string,
  signal?: AbortSignal,
): Promise<ProviderAuthStatus> {
  const checkedAt = new Date().toISOString();
  const executable = Bun.which("claude", { PATH: process.env["PATH"], cwd: directory });
  if (!executable) {
    return {
      providerID: "claude",
      state: "unavailable",
      installed: false,
      signInSupported: false,
      methods: [],
      manualCommand: null,
      checkedAt,
    };
  }

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env["CLANKY_BASE_URL"];
  delete env["CLANKY_API_KEY"];

  const subprocess = Bun.spawn([executable, "auth", "status"], {
    cwd: directory,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const timeout = setTimeout(() => subprocess.kill("SIGTERM"), CLAUDE_AUTH_STATUS_TIMEOUT_MS);
  const onAbort = () => subprocess.kill("SIGTERM");
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const [stdout, exitCode] = await Promise.all([
      new Response(subprocess.stdout).text(),
      subprocess.exited,
      new Response(subprocess.stderr).text(),
    ]);

    const trimmed = stdout.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = ClaudeAuthStatusOutputSchema.safeParse(JSON.parse(trimmed));
        if (parsed.success && typeof parsed.data.loggedIn === "boolean") {
          if (parsed.data.loggedIn) {
            return {
              providerID: "claude",
              state: "authenticated",
              installed: true,
              signInSupported: false,
              methods: [],
              account: {
                email: parsed.data.email ?? null,
                authMethod: parsed.data.authMethod ?? parsed.data.apiProvider ?? null,
              },
              manualCommand: null,
              checkedAt,
            };
          }
          return {
            providerID: "claude",
            state: "unauthenticated",
            installed: true,
            signInSupported: false,
            methods: [],
            manualCommand: CLAUDE_MANUAL_LOGIN_COMMAND,
            checkedAt,
          };
        }
      } catch {
        // Fall through to exit-code handling when output is not JSON.
      }
    }

    if (exitCode === 0) {
      return {
        providerID: "claude",
        state: "authenticated",
        installed: true,
        signInSupported: false,
        methods: [],
        manualCommand: null,
        checkedAt,
      };
    }

    if (exitCode === 1) {
      return {
        providerID: "claude",
        state: "unauthenticated",
        installed: true,
        signInSupported: false,
        methods: [],
        manualCommand: CLAUDE_MANUAL_LOGIN_COMMAND,
        checkedAt,
      };
    }

    return {
      providerID: "claude",
      state: "unknown",
      installed: true,
      signInSupported: false,
      methods: [],
      manualCommand: CLAUDE_MANUAL_LOGIN_COMMAND,
      error: `Claude auth status exited with code ${String(exitCode)}.`,
      checkedAt,
    };
  } catch (error) {
    return {
      providerID: "claude",
      state: "unknown",
      installed: true,
      signInSupported: false,
      methods: [],
      manualCommand: CLAUDE_MANUAL_LOGIN_COMMAND,
      error: error instanceof Error ? error.message : String(error),
      checkedAt,
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}
