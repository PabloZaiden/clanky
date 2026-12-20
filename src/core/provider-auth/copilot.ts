/**
 * Official Copilot SDK authentication status and interactive device-code sign-in
 * via `client.rpc.account.authenticate.{begin,advance,cancel}`.
 */

import {
  CopilotClient,
  RuntimeConnection,
  type AccountAuthenticateStep,
} from "@microsoft/copilot-sdk";
import type {
  ProviderAuthSessionSnapshot,
  ProviderAuthStatus,
  StartProviderAuthSessionRequest,
  SubmitProviderAuthSessionInputRequest,
} from "@/shared/provider-auth";
import { DomainError } from "../../domain/domain-error";
import type { ActiveProviderAuthSession } from "./types";

const COPILOT_AUTH_STATUS_TIMEOUT_MS = 15_000;
const COPILOT_DEFAULT_TTL_MS = 15 * 60 * 1000;

function createSpawnEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function openUnauthenticatedCopilotClient(
  directory: string,
  signal?: AbortSignal,
): Promise<CopilotClient> {
  const executable = Bun.which("copilot", { PATH: process.env["PATH"], cwd: directory });
  if (!executable) {
    throw new DomainError(
      "harness_runtime_unavailable",
      "Copilot CLI is not installed on the execution host.",
    );
  }
  const client = new CopilotClient({
    mode: "coding-agent",
    runtime: RuntimeConnection.forSpawnedStdio({
      path: executable,
      env: createSpawnEnv(),
      workingDirectory: directory,
    }),
    observability: { logLevel: "error" },
  });
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(new DomainError("provider_auth_cancelled", "Copilot auth operation was cancelled."));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([client.start(), aborted.promise]);
    return client;
  } catch (error) {
    await client.stop().catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function checkCopilotAuthStatus(
  directory: string,
  signal?: AbortSignal,
): Promise<ProviderAuthStatus> {
  const checkedAt = new Date().toISOString();
  const executable = Bun.which("copilot", { PATH: process.env["PATH"], cwd: directory });
  if (!executable) {
    return {
      providerID: "copilot",
      state: "unavailable",
      installed: false,
      signInSupported: false,
      methods: [],
      checkedAt,
    };
  }

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), COPILOT_AUTH_STATUS_TIMEOUT_MS);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  let client: CopilotClient | undefined;
  try {
    client = await openUnauthenticatedCopilotClient(directory, combinedSignal);
    const status = await client.getAuthStatus();
    return {
      providerID: "copilot",
      state: status.isAuthenticated ? "authenticated" : "unauthenticated",
      installed: true,
      signInSupported: true,
      methods: ["copilot_github_device_code", "copilot_ghec_device_code"],
      account: status.isAuthenticated
        ? {
            login: status.login ?? null,
            host: status.host ?? null,
            authMethod: status.authType ?? null,
          }
        : null,
      checkedAt,
    };
  } catch (error) {
    return {
      providerID: "copilot",
      state: "unknown",
      installed: true,
      signInSupported: true,
      methods: ["copilot_github_device_code", "copilot_ghec_device_code"],
      error: error instanceof Error ? error.message : String(error),
      checkedAt,
    };
  } finally {
    clearTimeout(timer);
    if (client) {
      await client.stop().catch(() => {});
    }
  }
}

class CopilotInteractiveAuthSession implements ActiveProviderAuthSession {
  expiresAtMs: number;
  terminalAtMs: number | null = null;
  private current: ProviderAuthSessionSnapshot;
  private client: CopilotClient | null;
  private flowId: string | null;
  private advancing = false;
  private closing: Promise<void> | null = null;

  constructor(
    readonly sessionId: string,
    readonly ownerScope: string,
    method: "copilot_github_device_code" | "copilot_ghec_device_code",
    client: CopilotClient,
    flowId: string | null,
  ) {
    this.client = client;
    this.flowId = flowId;
    this.expiresAtMs = Date.now() + COPILOT_DEFAULT_TTL_MS;
    this.current = {
      sessionId,
      providerID: "copilot",
      method,
      state: flowId === null ? "input_required" : "pending",
      ...(flowId === null ? { prompt: "Enter your GitHub Enterprise host" } : {}),
      expiresAt: new Date(this.expiresAtMs).toISOString(),
    };
  }

  applyStep(step: AccountAuthenticateStep): void {
    if (this.terminalAtMs !== null) return;

    switch (step.kind) {
      case "device-code": {
        this.expiresAtMs = Date.now() + Math.max(60, step.expiresIn) * 1000;
        this.current = {
          ...this.current,
          state: "device_code",
          verificationUrl: step.verificationUri,
          userCode: step.userCode,
          intervalSeconds: Math.max(1, Math.min(step.interval || 5, 60)),
          expiresAt: new Date(this.expiresAtMs).toISOString(),
          prompt: null,
          accounts: undefined,
          error: null,
        };
        this.startBackgroundAdvance();
        return;
      }
      case "open-url": {
        this.current = {
          ...this.current,
          state: "pending",
          verificationUrl: step.url,
          error: null,
        };
        this.startBackgroundAdvance();
        return;
      }
      case "plaintext-consent-required": {
        this.current = {
          ...this.current,
          state: "consent_required",
          prompt: "No system keychain is available on this execution host. Store the GitHub token in plaintext?",
          error: null,
        };
        return;
      }
      case "completed": {
        this.current = {
          ...this.current,
          state: "completed",
          account: {
            login: step.account.login ?? null,
            host: step.account.host ?? null,
          },
          prompt: null,
          accounts: undefined,
          error: null,
        };
        this.terminalAtMs = Date.now();
        void this.close();
        return;
      }
      case "failed": {
        if (step.reason === "storage-declined") {
          this.markTerminal("cancelled", step.message || "Plaintext credential storage was declined.");
          return;
        }
        if (step.reason === "cancelled") {
          this.markTerminal("cancelled", step.message || "Copilot sign-in was cancelled.");
          return;
        }
        if (step.reason === "interaction-required") {
          this.markTerminal(
            "failed",
            step.message || "This Copilot sign-in method requires local broker interaction on the execution host.",
          );
          return;
        }
        this.markTerminal("failed", step.message || "Copilot sign-in failed.");
        return;
      }
    }
  }

  private startBackgroundAdvance(): void {
    if (this.advancing || this.terminalAtMs !== null || !this.client || !this.flowId) return;
    this.advancing = true;
    const client = this.client;
    const flowId = this.flowId;
    void client.rpc.account.authenticate
      .advance({ flowId })
      .then((nextStep) => {
        this.advancing = false;
        this.applyStep(nextStep);
      })
      .catch((error: unknown) => {
        this.advancing = false;
        if (this.terminalAtMs !== null) return;
        this.markTerminal(
          "failed",
          error instanceof Error ? error.message : "Copilot sign-in did not complete.",
        );
      });
  }

  private markTerminal(state: "failed" | "expired" | "cancelled", error?: string): void {
    if (this.terminalAtMs !== null) return;
    this.current = {
      ...this.current,
      state,
      ...(error ? { error } : {}),
    };
    this.terminalAtMs = Date.now();
    void this.close();
  }

  snapshot(): ProviderAuthSessionSnapshot {
    if (this.terminalAtMs === null && Date.now() >= this.expiresAtMs) {
      this.markTerminal("expired", "Device code expired.");
    }
    return { ...this.current };
  }

  async poll(): Promise<ProviderAuthSessionSnapshot> {
    return this.snapshot();
  }

  async submit(input: SubmitProviderAuthSessionInputRequest): Promise<ProviderAuthSessionSnapshot> {
    if (this.terminalAtMs !== null || !this.client) {
      throw new DomainError("provider_auth_session_closed", "This sign-in session is no longer active.");
    }
    if (this.advancing) {
      throw new DomainError("provider_auth_busy", "This sign-in session is already advancing.");
    }

    if (this.current.state === "input_required" && this.flowId === null) {
      const host = input.input?.trim();
      if (!host) {
        throw new DomainError("provider_auth_input_invalid", "Input is required for this sign-in step.");
      }
      this.advancing = true;
      try {
        const begun = await this.client.rpc.account.authenticate.begin({
          kind: "gitHubEnterpriseCloud",
          host,
          method: "device-code",
        });
        this.flowId = begun.flowId;
        const firstStep = await this.client.rpc.account.authenticate.advance({ flowId: begun.flowId });
        this.advancing = false;
        this.applyStep(firstStep);
        return this.snapshot();
      } catch (error) {
        this.advancing = false;
        this.markTerminal(
          "failed",
          error instanceof Error ? error.message : "Failed to start Copilot Enterprise sign-in.",
        );
        return this.snapshot();
      }
    }

    if (this.current.state !== "consent_required" || !this.flowId) {
      throw new DomainError(
        "provider_auth_input_not_expected",
        "This sign-in step does not accept manual input.",
      );
    }
    if (!input.consent) {
      throw new DomainError("provider_auth_input_invalid", "Consent decision is required.");
    }

    this.advancing = true;
    try {
      const nextStep = await this.client.rpc.account.authenticate.advance({
        flowId: this.flowId,
        allowPlaintext: input.consent === "allow",
      });
      this.advancing = false;
      this.applyStep(nextStep);
      return this.snapshot();
    } catch (error) {
      this.advancing = false;
      this.markTerminal(
        "failed",
        error instanceof Error ? error.message : "Failed to advance Copilot sign-in.",
      );
      return this.snapshot();
    }
  }

  async cancel(): Promise<void> {
    if (this.terminalAtMs === null) {
      const client = this.client;
      const flowId = this.flowId;
      if (client && flowId) {
        try {
          await client.rpc.account.authenticate.cancel({ flowId });
        } catch {
          // Best-effort cancellation before stopping the runtime.
        }
      }
      this.markTerminal("cancelled");
    }
    await this.close();
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      const client = this.client;
      this.client = null;
      if (client) {
        await client.stop().catch(() => {});
      }
    })();
    return this.closing;
  }
}

export async function startCopilotAuthSession(
  request: Extract<StartProviderAuthSessionRequest, { providerID: "copilot" }>,
  options: { sessionId: string; ownerScope: string; directory: string; signal?: AbortSignal },
): Promise<ActiveProviderAuthSession> {
  const client = await openUnauthenticatedCopilotClient(options.directory, options.signal);
  try {
    if (request.method === "copilot_ghec_device_code") {
      const host = request.host?.trim();
      if (!host) {
        return new CopilotInteractiveAuthSession(
          options.sessionId,
          options.ownerScope,
          request.method,
          client,
          null,
        );
      }
      const begun = await client.rpc.account.authenticate.begin({
        kind: "gitHubEnterpriseCloud",
        host,
        method: "device-code",
      });
      const firstStep = await client.rpc.account.authenticate.advance({ flowId: begun.flowId });
      const active = new CopilotInteractiveAuthSession(
        options.sessionId,
        options.ownerScope,
        request.method,
        client,
        begun.flowId,
      );
      active.applyStep(firstStep);
      return active;
    }

    const begun = await client.rpc.account.authenticate.begin({
      kind: "gitHub",
      method: "device-code",
    });
    const firstStep = await client.rpc.account.authenticate.advance({ flowId: begun.flowId });
    const active = new CopilotInteractiveAuthSession(
      options.sessionId,
      options.ownerScope,
      request.method,
      client,
      begun.flowId,
    );
    active.applyStep(firstStep);
    return active;
  } catch (error) {
    await client.stop().catch(() => {});
    if (error instanceof DomainError) throw error;
    throw new DomainError(
      "provider_auth_failed",
      error instanceof Error ? error.message : "Failed to start Copilot device-code sign-in.",
      { cause: error },
    );
  }
}
