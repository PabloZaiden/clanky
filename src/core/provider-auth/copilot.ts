/**
 * Official Copilot SDK authentication status and interactive device-code sign-in
 * via `session.rpc.accounts.login.{begin,advance,cancel}`.
 */

import {
  CopilotClient,
  RuntimeConnection,
  type AuthLoginStep,
  type CopilotSession,
} from "@microsoft/copilot-sdk";
import type {
  ProviderAuthAccountChoice,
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
  private copilotSession: CopilotSession | null;
  private readonly flowId: string;
  private advancing = false;
  private closing: Promise<void> | null = null;

  constructor(
    readonly sessionId: string,
    readonly ownerScope: string,
    method: "copilot_github_device_code" | "copilot_ghec_device_code",
    client: CopilotClient,
    copilotSession: CopilotSession,
    flowId: string,
  ) {
    this.client = client;
    this.copilotSession = copilotSession;
    this.flowId = flowId;
    this.expiresAtMs = Date.now() + COPILOT_DEFAULT_TTL_MS;
    this.current = {
      sessionId,
      providerID: "copilot",
      method,
      state: "pending",
      expiresAt: new Date(this.expiresAtMs).toISOString(),
    };
  }

  applyStep(step: AuthLoginStep): void {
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
      case "input-required": {
        this.current = {
          ...this.current,
          state: "input_required",
          prompt: step.prompt,
          error: null,
        };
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
      case "awaiting": {
        this.current = {
          ...this.current,
          state: this.current.userCode ? "device_code" : "pending",
        };
        this.startBackgroundAdvance();
        return;
      }
      case "completed": {
        const result = step.result;
        if (result.status === "completed") {
          this.current = {
            ...this.current,
            state: "completed",
            account: {
              login: result.login ?? null,
              host: result.host ?? null,
            },
            prompt: null,
            accounts: undefined,
            error: null,
          };
          this.terminalAtMs = Date.now();
          void this.close();
          return;
        }
        if (result.status === "needs-plaintext-consent") {
          this.current = {
            ...this.current,
            state: "consent_required",
            prompt: "No system keychain is available on this execution host. Store the GitHub token in plaintext?",
            error: null,
          };
          return;
        }
        if (result.status === "needs-account-selection") {
          const accounts: ProviderAuthAccountChoice[] = (result.accounts ?? []).map((entry) => ({
            id: entry.accountId,
            label: entry.login
              ? (entry.host ? `${entry.login} (${entry.host})` : entry.login)
              : entry.accountId,
            login: entry.login ?? null,
            host: entry.host ?? null,
          }));
          this.current = {
            ...this.current,
            state: "account_selection",
            accounts,
            error: null,
          };
          return;
        }
        if (result.status === "declined") {
          this.markTerminal("cancelled", "Plaintext credential storage was declined.");
          return;
        }
        return;
      }
      case "error": {
        this.markTerminal("failed", step.message || "Copilot sign-in failed.");
        return;
      }
      case "needs-interaction": {
        this.markTerminal("failed", "This Copilot sign-in method requires local broker interaction on the execution host.");
        return;
      }
    }
  }

  private startBackgroundAdvance(): void {
    if (this.advancing || this.terminalAtMs !== null || !this.copilotSession) return;
    this.advancing = true;
    const session = this.copilotSession;
    void session.rpc.accounts.login
      .advance({ flowId: this.flowId })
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
    if (this.terminalAtMs !== null || !this.copilotSession) {
      throw new DomainError("provider_auth_session_closed", "This sign-in session is no longer active.");
    }
    if (this.advancing) {
      throw new DomainError("provider_auth_busy", "This sign-in session is already advancing.");
    }

    let advanceInput: string | undefined;
    if (this.current.state === "input_required") {
      if (!input.input?.trim()) {
        throw new DomainError("provider_auth_input_invalid", "Input is required for this sign-in step.");
      }
      advanceInput = input.input.trim();
    } else if (this.current.state === "consent_required") {
      if (!input.consent) {
        throw new DomainError("provider_auth_input_invalid", "Consent decision is required.");
      }
      advanceInput = input.consent === "allow" ? "yes" : "no";
    } else if (this.current.state === "account_selection") {
      if (!input.accountId?.trim()) {
        throw new DomainError("provider_auth_input_invalid", "Account selection is required.");
      }
      advanceInput = input.accountId.trim();
    } else {
      throw new DomainError(
        "provider_auth_input_not_expected",
        "This sign-in step does not accept manual input.",
      );
    }

    this.advancing = true;
    try {
      const nextStep = await this.copilotSession.rpc.accounts.login.advance({
        flowId: this.flowId,
        input: advanceInput,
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
      const session = this.copilotSession;
      if (session) {
        try {
          await session.rpc.accounts.login.cancel({ flowId: this.flowId });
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
      const session = this.copilotSession;
      const client = this.client;
      this.copilotSession = null;
      this.client = null;
      if (session) {
        await session.disconnect().catch(() => {});
      }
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
  let copilotSession: CopilotSession | undefined;
  try {
    copilotSession = await client.createSession({
      workingDirectory: options.directory,
    });
    const kind = request.method === "copilot_ghec_device_code"
      ? "gitHubEnterpriseCloud"
      : "gitHub";
    const begun = await copilotSession.rpc.accounts.login.begin({
      kind,
      method: "device-code",
    });

    const active = new CopilotInteractiveAuthSession(
      options.sessionId,
      options.ownerScope,
      request.method,
      client,
      copilotSession,
      begun.flowId,
    );

    if (
      request.method === "copilot_ghec_device_code"
      && request.host?.trim()
      && begun.step.kind === "input-required"
    ) {
      active.applyStep(begun.step);
      await active.submit({ input: request.host.trim() });
    } else {
      active.applyStep(begun.step);
    }

    return active;
  } catch (error) {
    if (copilotSession) {
      await copilotSession.disconnect().catch(() => {});
    }
    await client.stop().catch(() => {});
    if (error instanceof DomainError) throw error;
    throw new DomainError(
      "provider_auth_failed",
      error instanceof Error ? error.message : "Failed to start Copilot device-code sign-in.",
      { cause: error },
    );
  }
}
