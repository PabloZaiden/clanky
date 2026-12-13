/**
 * Official Codex app-server authentication status and interactive sign-in flows
 * (ChatGPT device code and OpenAI API key).
 */

import type {
  ProviderAuthAccountSummary,
  ProviderAuthSessionSnapshot,
  ProviderAuthStatus,
  StartProviderAuthSessionRequest,
  SubmitProviderAuthSessionInputRequest,
} from "@/shared/provider-auth";
import { CodexRuntime } from "../../backends/codex/runtime";
import { DomainError } from "../../domain/domain-error";
import type { ActiveProviderAuthSession } from "./types";

const CODEX_AUTH_STATUS_TIMEOUT_MS = 15_000;
const CODEX_DEVICE_CODE_TTL_MS = 15 * 60 * 1000;

function toAccountSummary(
  account: { type: string; email?: string | null; planType?: string | null } | null | undefined,
): ProviderAuthAccountSummary | null {
  if (!account) return null;
  return {
    email: account.email ?? null,
    authMethod: account.type,
    planType: account.planType ?? null,
  };
}

export async function checkCodexAuthStatus(
  directory: string,
  signal?: AbortSignal,
): Promise<ProviderAuthStatus> {
  const checkedAt = new Date().toISOString();
  const executable = Bun.which("codex", { PATH: process.env["PATH"], cwd: directory });
  if (!executable) {
    return {
      providerID: "codex",
      state: "unavailable",
      installed: false,
      signInSupported: false,
      methods: [],
      checkedAt,
    };
  }

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), CODEX_AUTH_STATUS_TIMEOUT_MS);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  let runtime: CodexRuntime | undefined;
  try {
    runtime = await CodexRuntime.open({ directory }, combinedSignal);
    const result = await runtime.rpc.request("account/read", { refreshToken: false });
    const authenticated = result.account !== null || result.requiresOpenaiAuth === false;
    return {
      providerID: "codex",
      state: authenticated ? "authenticated" : "unauthenticated",
      installed: true,
      signInSupported: true,
      methods: ["codex_chatgpt_device_code", "codex_api_key"],
      account: toAccountSummary(result.account),
      checkedAt,
    };
  } catch (error) {
    return {
      providerID: "codex",
      state: "unknown",
      installed: true,
      signInSupported: true,
      methods: ["codex_chatgpt_device_code", "codex_api_key"],
      error: error instanceof Error ? error.message : String(error),
      checkedAt,
    };
  } finally {
    clearTimeout(timer);
    if (runtime) {
      await runtime.close().catch(() => {});
    }
  }
}

class CodexInteractiveAuthSession implements ActiveProviderAuthSession {
  readonly expiresAtMs: number;
  terminalAtMs: number | null = null;
  private current: ProviderAuthSessionSnapshot;
  private runtime: CodexRuntime | null;
  private loginId: string | null;
  private closing: Promise<void> | null = null;
  private unsubscribeNotifications?: () => void;
  private unsubscribeFailure?: () => void;

  constructor(
    readonly sessionId: string,
    readonly ownerScope: string,
    runtime: CodexRuntime | null,
    loginId: string | null,
    initial: ProviderAuthSessionSnapshot,
    expiresAtMs: number,
  ) {
    this.runtime = runtime;
    this.loginId = loginId;
    this.current = initial;
    this.expiresAtMs = expiresAtMs;
    if (initial.state === "completed" || initial.state === "failed" || initial.state === "cancelled") {
      this.terminalAtMs = Date.now();
    }
  }

  attachRuntimeListeners(): void {
    const runtime = this.runtime;
    if (!runtime) return;
    this.unsubscribeNotifications = runtime.rpc.onNotification((event) => {
      if (event.method !== "account/login/completed") return;
      const completed = event.params;
      if (this.loginId && completed.loginId && completed.loginId !== this.loginId) return;
      if (this.terminalAtMs !== null) return;
      if (completed.success) {
        void this.completeSuccessfully();
      } else {
        this.markTerminal("failed", completed.error ?? "Codex sign-in did not complete.");
      }
    });
    this.unsubscribeFailure = runtime.onFailure((error) => {
      if (this.terminalAtMs !== null) return;
      this.markTerminal("failed", error.message || "Codex sign-in process exited unexpectedly.");
    });
  }

  private async completeSuccessfully(): Promise<void> {
    let account: ProviderAuthAccountSummary | null = null;
    if (this.runtime && this.runtime.isOpen()) {
      try {
        const read = await this.runtime.rpc.request("account/read", { refreshToken: false });
        account = toAccountSummary(read.account);
      } catch {
        // Account summary is optional once login succeeded.
      }
    }
    if (this.terminalAtMs !== null) return;
    this.current = {
      ...this.current,
      state: "completed",
      account,
      error: null,
    };
    this.terminalAtMs = Date.now();
    void this.close();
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
      this.markTerminal("expired", "Sign-in code expired.");
    }
    return { ...this.current };
  }

  async poll(): Promise<ProviderAuthSessionSnapshot> {
    return this.snapshot();
  }

  async submit(_input: SubmitProviderAuthSessionInputRequest): Promise<ProviderAuthSessionSnapshot> {
    throw new DomainError(
      "provider_auth_input_not_expected",
      "Codex device-code sign-in completes automatically after browser authorization.",
    );
  }

  async cancel(): Promise<void> {
    if (this.terminalAtMs === null) {
      const runtime = this.runtime;
      const loginId = this.loginId;
      if (runtime && runtime.isOpen() && loginId) {
        try {
          await runtime.rpc.request("account/login/cancel", { loginId });
        } catch {
          // Best-effort cancellation before closing the subprocess.
        }
      }
      this.markTerminal("cancelled");
    }
    await this.close();
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.unsubscribeNotifications?.();
      this.unsubscribeNotifications = undefined;
      this.unsubscribeFailure?.();
      this.unsubscribeFailure = undefined;
      const runtime = this.runtime;
      this.runtime = null;
      if (runtime) {
        await runtime.close().catch(() => {});
      }
    })();
    return this.closing;
  }
}

export async function startCodexAuthSession(
  request: Extract<StartProviderAuthSessionRequest, { providerID: "codex" }>,
  options: { sessionId: string; ownerScope: string; directory: string; signal?: AbortSignal },
): Promise<ActiveProviderAuthSession> {
  const runtime = await CodexRuntime.open({ directory: options.directory }, options.signal);

  if (request.method === "codex_api_key") {
    try {
      await runtime.rpc.request("account/login/start", {
        type: "apiKey",
        apiKey: request.apiKey,
      });
      let account: ProviderAuthAccountSummary | null = { authMethod: "apiKey" };
      try {
        const read = await runtime.rpc.request("account/read", { refreshToken: false });
        account = toAccountSummary(read.account) ?? account;
      } catch {
        // Keep fallback account summary.
      }
      const snapshot: ProviderAuthSessionSnapshot = {
        sessionId: options.sessionId,
        providerID: "codex",
        method: "codex_api_key",
        state: "completed",
        account,
      };
      return new CodexInteractiveAuthSession(
        options.sessionId,
        options.ownerScope,
        null,
        null,
        snapshot,
        Date.now() + 60_000,
      );
    } catch (error) {
      throw new DomainError(
        "provider_auth_failed",
        error instanceof Error ? error.message : "Failed to save Codex API key.",
        { cause: error },
      );
    } finally {
      await runtime.close().catch(() => {});
    }
  }

  let completedEarly: { success: boolean; error: string | null } | null = null;
  const earlyUnsubscribe = runtime.rpc.onNotification((event) => {
    if (event.method === "account/login/completed") {
      completedEarly = { success: event.params.success, error: event.params.error };
    }
  });

  try {
    const started = await runtime.rpc.request("account/login/start", {
      type: "chatgptDeviceCode",
    });
    earlyUnsubscribe();

    if (
      started.type !== "chatgptDeviceCode"
      || typeof started.loginId !== "string"
      || typeof started.verificationUrl !== "string"
      || typeof started.userCode !== "string"
    ) {
      throw new DomainError(
        "provider_auth_failed",
        "Codex did not return a device-code sign-in challenge.",
      );
    }

    const expiresAtMs = Date.now() + CODEX_DEVICE_CODE_TTL_MS;
    const early = completedEarly as { success: boolean; error: string | null } | null;
    const initial: ProviderAuthSessionSnapshot = {
      sessionId: options.sessionId,
      providerID: "codex",
      method: "codex_chatgpt_device_code",
      state: early ? (early.success ? "completed" : "failed") : "device_code",
      verificationUrl: started.verificationUrl,
      userCode: started.userCode,
      intervalSeconds: 3,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ...(early && !early.success
        ? { error: early.error ?? "Codex sign-in did not complete." }
        : {}),
    };

    if (early) {
      await runtime.close().catch(() => {});
      return new CodexInteractiveAuthSession(
        options.sessionId,
        options.ownerScope,
        null,
        started.loginId,
        initial,
        expiresAtMs,
      );
    }

    const session = new CodexInteractiveAuthSession(
      options.sessionId,
      options.ownerScope,
      runtime,
      started.loginId,
      initial,
      expiresAtMs,
    );
    session.attachRuntimeListeners();
    return session;
  } catch (error) {
    earlyUnsubscribe();
    await runtime.close().catch(() => {});
    if (error instanceof DomainError) throw error;
    throw new DomainError(
      "provider_auth_failed",
      error instanceof Error ? error.message : "Failed to start Codex device-code sign-in.",
      { cause: error },
    );
  }
}
