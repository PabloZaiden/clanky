/**
 * Grok Build (`@xai-official/grok`) authentication status and interactive sign-in flows
 * (xAI device code via `grok login --device-auth` and xAI API key via `_x.ai/setApiKey`).
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  ProviderAuthAccountSummary,
  ProviderAuthSessionSnapshot,
  ProviderAuthStatus,
  StartProviderAuthSessionRequest,
  SubmitProviderAuthSessionInputRequest,
} from "@/shared/provider-auth";
import { GrokRuntime, resolveGrokExecutable } from "../../backends/grok/runtime";
import type { GrokAuthInfoResponse } from "../../backends/grok/protocol";
import { DomainError } from "../../domain/domain-error";
import { readProviderAuthStatus } from "./status-read";
import type { ActiveProviderAuthSession } from "./types";

const GROK_AUTH_STATUS_TIMEOUT_MS = 15_000;
const GROK_DEVICE_CODE_STARTUP_TIMEOUT_MS = 20_000;
const GROK_DEVICE_CODE_TTL_MS = 15 * 60 * 1000;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B\[[0-9;]*[A-Za-z]/g;
const URL_RE = /https?:\/\/[^\s"'<>]+/i;
const DEVICE_CODE_RE = /\b([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b/;
const LABELED_CODE_RE = /(?:code|enter)\s*[:=]\s*([A-Z0-9-]{4,20})/i;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function toAccountSummary(info: GrokAuthInfoResponse | null | undefined): ProviderAuthAccountSummary | null {
  if (!info) return null;
  const email = info.email ?? info.userEmail ?? null;
  const authMethod = info.method ?? info.methodId ?? info.authType ?? (info.apiKeyConfigured ? "api_key" : null);
  const planType = info.subscription_tier ?? info.subscriptionTier ?? null;
  if (!email && !authMethod && !planType) return null;
  return {
    email,
    login: info.account ?? null,
    authMethod,
    planType,
  };
}

function isAuthenticatedInfo(info: GrokAuthInfoResponse | null | undefined): boolean {
  if (!info) return false;
  if (typeof info.authenticated === "boolean") return info.authenticated;
  if (info.apiKeyConfigured === true) return true;
  if (typeof info.email === "string" && info.email.trim().length > 0) return true;
  if (typeof info.userEmail === "string" && info.userEmail.trim().length > 0) return true;
  if (typeof info.method === "string" && info.method.trim().length > 0 && info.method !== "none") return true;
  if (typeof info.methodId === "string" && info.methodId.trim().length > 0 && info.methodId !== "none") return true;
  return false;
}

function resolveExecutable(directory: string): string | null {
  const configured = resolveGrokExecutable();
  if (configured !== "grok") return configured;
  return Bun.which("grok", { PATH: process.env["PATH"], cwd: directory });
}

export async function checkGrokAuthStatus(
  directory: string,
  signal?: AbortSignal,
): Promise<ProviderAuthStatus> {
  const checkedAt = new Date().toISOString();
  const executable = resolveExecutable(directory);
  if (!executable) {
    return {
      providerID: "grok",
      state: "unavailable",
      installed: false,
      signInSupported: false,
      methods: [],
      checkedAt,
    };
  }

  try {
    const info = await readProviderAuthStatus({
      timeoutMs: GROK_AUTH_STATUS_TIMEOUT_MS,
      signal,
      open: (openSignal) => GrokRuntime.spawn({ directory, signal: openSignal, timeoutMs: GROK_AUTH_STATUS_TIMEOUT_MS }),
      read: (runtime) => runtime.rpc.request<GrokAuthInfoResponse>("_x.ai/auth/info", {}, { timeoutMs: 10_000 }),
      close: (runtime) => runtime.close(),
    });

    const authenticated = isAuthenticatedInfo(info);
    return {
      providerID: "grok",
      state: authenticated ? "authenticated" : "unauthenticated",
      installed: true,
      signInSupported: true,
      methods: ["grok_device_code", "grok_api_key"],
      account: authenticated ? toAccountSummary(info) : null,
      checkedAt,
    };
  } catch (error) {
    return {
      providerID: "grok",
      state: "unknown",
      installed: true,
      signInSupported: true,
      methods: ["grok_device_code", "grok_api_key"],
      error: error instanceof Error ? error.message : String(error),
      checkedAt,
    };
  }
}

class GrokInteractiveAuthSession implements ActiveProviderAuthSession {
  readonly expiresAtMs: number;
  terminalAtMs: number | null = null;
  private current: ProviderAuthSessionSnapshot;
  private child: ChildProcessWithoutNullStreams | null;
  private closing: Promise<void> | null = null;

  constructor(
    readonly sessionId: string,
    readonly ownerScope: string,
    private readonly directory: string,
    child: ChildProcessWithoutNullStreams | null,
    initial: ProviderAuthSessionSnapshot,
    expiresAtMs: number,
  ) {
    this.child = child;
    this.current = initial;
    this.expiresAtMs = expiresAtMs;
    if (initial.state === "completed" || initial.state === "failed" || initial.state === "cancelled") {
      this.terminalAtMs = Date.now();
    }
  }

  attachProcessListeners(): void {
    const child = this.child;
    if (!child) return;

    let stderrTail = "";
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2_000);
    });

    child.once("error", (error: Error) => {
      if (this.terminalAtMs !== null) return;
      this.markTerminal("failed", error.message || "Grok sign-in process failed.");
    });

    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.terminalAtMs !== null) return;
      if (code === 0) {
        void this.completeSuccessfully();
      } else {
        const detail = stripAnsi(stderrTail).trim();
        this.markTerminal(
          "failed",
          detail || `Grok sign-in exited unexpectedly (${signal ?? code ?? "unknown"}).`,
        );
      }
    });
  }

  private async completeSuccessfully(): Promise<void> {
    let account: ProviderAuthAccountSummary | null = null;
    try {
      const status = await checkGrokAuthStatus(this.directory);
      account = status.account ?? null;
    } catch {
      // Account summary is optional once login succeeded.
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
      this.markTerminal("expired", "The Grok sign-in session expired before completion.");
    }
    return { ...this.current };
  }

  async poll(): Promise<ProviderAuthSessionSnapshot> {
    return this.snapshot();
  }

  async submit(_input: SubmitProviderAuthSessionInputRequest): Promise<ProviderAuthSessionSnapshot> {
    throw new DomainError(
      "provider_auth_invalid_input",
      "This Grok sign-in session does not accept additional input.",
    );
  }

  async cancel(): Promise<void> {
    this.markTerminal("cancelled");
    await this.close();
  }

  async close(): Promise<void> {
    if (this.closing) return await this.closing;
    const child = this.child;
    this.child = null;
    this.closing = (async () => {
      if (!child || child.exitCode !== null || child.killed) return;
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    })();
    await this.closing;
  }
}

export async function startGrokAuthSession(
  request: Extract<StartProviderAuthSessionRequest, { providerID: "grok" }>,
  options: {
    sessionId: string;
    ownerScope: string;
    directory: string;
    signal?: AbortSignal;
  },
): Promise<ActiveProviderAuthSession> {
  const executable = resolveExecutable(options.directory);
  if (!executable) {
    throw new DomainError(
      "provider_auth_unavailable",
      "The Grok CLI ('grok') is not installed on this execution host.",
    );
  }

  const now = Date.now();
  const expiresAtMs = now + GROK_DEVICE_CODE_TTL_MS;
  const expiresAt = new Date(expiresAtMs).toISOString();

  if (request.method === "grok_api_key") {
    const runtime = await GrokRuntime.spawn({
      directory: options.directory,
      signal: options.signal,
      timeoutMs: GROK_AUTH_STATUS_TIMEOUT_MS,
    });
    try {
      await runtime.rpc.request("_x.ai/setApiKey", { key: request.apiKey }, {
        signal: options.signal,
        timeoutMs: 15_000,
      });
      let account: ProviderAuthAccountSummary | null = null;
      try {
        const info = await runtime.rpc.request<GrokAuthInfoResponse>("_x.ai/auth/info", {}, {
          signal: options.signal,
          timeoutMs: 10_000,
        });
        account = toAccountSummary(info);
      } catch {
        // Account summary is optional once API key is saved.
      }
      const snapshot: ProviderAuthSessionSnapshot = {
        sessionId: options.sessionId,
        providerID: "grok",
        method: "grok_api_key",
        state: "completed",
        expiresAt,
        account,
      };
      return new GrokInteractiveAuthSession(
        options.sessionId,
        options.ownerScope,
        options.directory,
        null,
        snapshot,
        expiresAtMs,
      );
    } finally {
      await runtime.close();
    }
  }

  // Device-code login via `grok login --device-auth`.
  const child = spawn(executable, ["login", "--device-auth"], {
    cwd: options.directory,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const parsed = await new Promise<{
    verificationUrl?: string;
    userCode?: string;
    completedImmediately?: boolean;
    error?: string;
  }>((resolve) => {
    let buffer = "";
    let settled = false;
    let verificationUrl: string | undefined;
    let userCode: string | undefined;

    const finish = (value: {
      verificationUrl?: string;
      userCode?: string;
      completedImmediately?: boolean;
      error?: string;
    }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout.off("data", onData);
      child.stderr.off("data", onData);
      child.off("exit", onEarlyExit);
      child.off("error", onEarlyError);
      resolve(value);
    };

    const inspectBuffer = (): void => {
      const clean = stripAnsi(buffer);
      if (!verificationUrl) {
        const urlMatch = URL_RE.exec(clean);
        if (urlMatch) verificationUrl = urlMatch[0].replace(/[).,;]+$/, "");
      }
      if (!userCode) {
        const labeled = LABELED_CODE_RE.exec(clean);
        const dashed = DEVICE_CODE_RE.exec(clean);
        userCode = labeled?.[1] ?? dashed?.[1];
      }
      if (verificationUrl && userCode) {
        finish({ verificationUrl, userCode });
      }
    };

    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString("utf8");
      inspectBuffer();
    };
    const onEarlyExit = (code: number | null): void => {
      inspectBuffer();
      if (code === 0) {
        finish({ completedImmediately: true });
      } else {
        finish({ error: stripAnsi(buffer).trim() || `grok login exited with code ${code ?? "unknown"}.` });
      }
    };
    const onEarlyError = (error: Error): void => {
      finish({ error: error.message });
    };
    const onAbort = (): void => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      finish({ error: "Grok sign-in was cancelled." });
    };

    const timer = setTimeout(() => {
      if (verificationUrl || userCode) {
        finish({ verificationUrl, userCode });
      } else {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        finish({ error: "Timed out waiting for Grok device-code instructions." });
      }
    }, GROK_DEVICE_CODE_STARTUP_TIMEOUT_MS);

    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", onEarlyExit);
    child.once("error", onEarlyError);
  });

  if (parsed.error) {
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
    throw new DomainError("provider_auth_failed", parsed.error);
  }

  if (parsed.completedImmediately) {
    const status = await checkGrokAuthStatus(options.directory, options.signal).catch(() => null);
    const snapshot: ProviderAuthSessionSnapshot = {
      sessionId: options.sessionId,
      providerID: "grok",
      method: "grok_device_code",
      state: "completed",
      expiresAt,
      account: status?.account ?? null,
    };
    return new GrokInteractiveAuthSession(
      options.sessionId,
      options.ownerScope,
      options.directory,
      null,
      snapshot,
      expiresAtMs,
    );
  }

  const snapshot: ProviderAuthSessionSnapshot = {
    sessionId: options.sessionId,
    providerID: "grok",
    method: "grok_device_code",
    state: "device_code",
    expiresAt,
    verificationUrl: parsed.verificationUrl,
    userCode: parsed.userCode,
    instructions: "Open the verification link and enter the code to sign in to Grok.",
  };

  const session = new GrokInteractiveAuthSession(
    options.sessionId,
    options.ownerScope,
    options.directory,
    child,
    snapshot,
    expiresAtMs,
  );
  session.attachProcessListeners();
  return session;
}
