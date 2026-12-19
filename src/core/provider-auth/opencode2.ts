/**
 * Official OpenCode 2 integration authentication status and sign-in flows
 * (`integration.list`, `integration.oauth.*`, `integration.connect.key`).
 */

import type {
  OpenCodeIntegrationMethodSummary,
  OpenCodeIntegrationSummary,
  ProviderAuthSessionSnapshot,
  ProviderAuthSignInMethod,
  ProviderAuthStatus,
  StartProviderAuthSessionRequest,
  SubmitProviderAuthSessionInputRequest,
} from "@/shared/provider-auth";
import { OpenCodeRuntime, resolveOpenCodeExecutable } from "../../backends/opencode2/runtime";
import { DomainError } from "../../domain/domain-error";
import type { ActiveProviderAuthSession } from "./types";

const OPENCODE_AUTH_STATUS_TIMEOUT_MS = 20_000;
const OPENCODE_DEFAULT_TTL_MS = 15 * 60 * 1000;

function summarizeIntegrations(
  list: ReadonlyArray<{
    id: string;
    name: string;
    methods: ReadonlyArray<{ type: string; id?: string; label?: string }>;
    connections: ReadonlyArray<unknown>;
  }>,
): OpenCodeIntegrationSummary[] {
  return list
    .map((entry): OpenCodeIntegrationSummary => {
      const methods: OpenCodeIntegrationMethodSummary[] = [];
      for (const method of entry.methods) {
        if (method.type === "oauth" && method.id) {
          methods.push({
            id: method.id,
            label: method.label ?? "OAuth",
            type: "oauth",
          });
        } else if (method.type === "key") {
          methods.push({
            id: "key",
            label: method.label ?? "API key",
            type: "api",
          });
        }
      }
      return {
        id: entry.id,
        name: entry.name,
        connected: entry.connections.length > 0,
        connectionCount: entry.connections.length,
        methods,
      };
    })
    .filter((entry) => entry.connected || entry.methods.length > 0);
}

function collectAvailableMethods(
  integrations: readonly OpenCodeIntegrationSummary[],
): ProviderAuthSignInMethod[] {
  const methods = new Set<ProviderAuthSignInMethod>();
  for (const integration of integrations) {
    for (const method of integration.methods) {
      if (method.type === "oauth") methods.add("opencode_oauth");
      if (method.type === "api") methods.add("opencode_api_key");
    }
  }
  return [...methods];
}

export async function checkOpenCodeAuthStatus(
  directory: string,
  signal?: AbortSignal,
): Promise<ProviderAuthStatus> {
  const checkedAt = new Date().toISOString();
  const executable = resolveOpenCodeExecutable();
  if (!executable) {
    return {
      providerID: "opencode",
      state: "unavailable",
      installed: false,
      signInSupported: false,
      methods: [],
      checkedAt,
    };
  }

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), OPENCODE_AUTH_STATUS_TIMEOUT_MS);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  let runtime: OpenCodeRuntime | undefined;
  try {
    runtime = await OpenCodeRuntime.open({ directory, executable }, combinedSignal);
    await runtime.ensureLocationReady(combinedSignal);
    const location = { directory };
    const [response, modelsResponse] = await Promise.all([
      runtime.client.integration.list({ location }),
      runtime.client.model.list({ location }),
    ]);
    const integrations = summarizeIntegrations(response.data);
    const connected = integrations.filter((entry) => entry.connected);
    const hasEnabledModels = modelsResponse.data.some((entry) => entry.enabled);
    const methods = collectAvailableMethods(integrations);
    return {
      providerID: "opencode",
      state: connected.length > 0 || hasEnabledModels ? "authenticated" : "unauthenticated",
      installed: true,
      signInSupported: methods.length > 0,
      methods,
      account: connected.length > 0
        ? {
            login: connected.map((entry) => entry.name).join(", "),
            authMethod: "integration",
          }
        : null,
      integrations,
      checkedAt,
    };
  } catch (error) {
    return {
      providerID: "opencode",
      state: "unknown",
      installed: true,
      signInSupported: true,
      methods: ["opencode_oauth", "opencode_api_key"],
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

class OpenCodeInteractiveAuthSession implements ActiveProviderAuthSession {
  readonly expiresAtMs: number;
  terminalAtMs: number | null = null;
  private current: ProviderAuthSessionSnapshot;
  private runtime: OpenCodeRuntime | null;
  private readonly directory: string;
  private readonly integrationId: string;
  private readonly attemptId: string | null;
  private readonly mode: "auto" | "code" | null;
  private readonly allowsPaste: boolean;
  private closing: Promise<void> | null = null;

  constructor(
    readonly sessionId: string,
    readonly ownerScope: string,
    runtime: OpenCodeRuntime | null,
    directory: string,
    integrationId: string,
    attemptId: string | null,
    mode: "auto" | "code" | null,
    allowsPaste: boolean,
    initial: ProviderAuthSessionSnapshot,
    expiresAtMs: number,
  ) {
    this.runtime = runtime;
    this.directory = directory;
    this.integrationId = integrationId;
    this.attemptId = attemptId;
    this.mode = mode;
    this.allowsPaste = allowsPaste;
    this.current = initial;
    this.expiresAtMs = expiresAtMs;
    if (initial.state === "completed" || initial.state === "failed" || initial.state === "cancelled") {
      this.terminalAtMs = Date.now();
    }
  }

  private markTerminal(
    state: "completed" | "failed" | "expired" | "cancelled",
    error?: string,
  ): void {
    if (this.terminalAtMs !== null) return;
    this.current = {
      ...this.current,
      state,
      ...(state === "completed"
        ? {
            account: { login: this.integrationId, authMethod: this.current.method === "opencode_api_key" ? "key" : "oauth" },
            error: null,
          }
        : {}),
      ...(error ? { error } : {}),
    };
    this.terminalAtMs = Date.now();
    void this.close();
  }

  snapshot(): ProviderAuthSessionSnapshot {
    if (this.terminalAtMs === null && Date.now() >= this.expiresAtMs) {
      this.markTerminal("expired", "OpenCode sign-in attempt expired.");
    }
    return { ...this.current };
  }

  async poll(): Promise<ProviderAuthSessionSnapshot> {
    if (this.terminalAtMs !== null || !this.runtime || !this.attemptId) {
      return this.snapshot();
    }
    if (Date.now() >= this.expiresAtMs) {
      this.markTerminal("expired", "OpenCode sign-in attempt expired.");
      return this.snapshot();
    }
    try {
      const response = await this.runtime.client.integration.oauth.status({
        integrationID: this.integrationId,
        attemptID: this.attemptId,
        location: { directory: this.directory },
      });
      const attemptStatus = response.data;
      if (attemptStatus.status === "complete") {
        this.markTerminal("completed");
      } else if (attemptStatus.status === "failed") {
        this.markTerminal("failed", attemptStatus.message || "OpenCode OAuth sign-in failed.");
      } else if (attemptStatus.status === "expired") {
        this.markTerminal("expired", "OpenCode OAuth sign-in expired.");
      }
    } catch (error) {
      if (this.terminalAtMs === null) {
        this.markTerminal(
          "failed",
          error instanceof Error ? error.message : "Failed to poll OpenCode OAuth status.",
        );
      }
    }
    return this.snapshot();
  }

  async submit(input: SubmitProviderAuthSessionInputRequest): Promise<ProviderAuthSessionSnapshot> {
    if (this.terminalAtMs !== null || !this.runtime || !this.attemptId) {
      throw new DomainError("provider_auth_session_closed", "This sign-in session is no longer active.");
    }
    if (this.mode !== "code" && !this.allowsPaste) {
      throw new DomainError(
        "provider_auth_input_not_expected",
        "This OpenCode sign-in flow completes automatically.",
      );
    }
    const code = input.input?.trim();
    if (!code) {
      throw new DomainError("provider_auth_input_invalid", "Authorization code is required.");
    }
    try {
      await this.runtime.client.integration.oauth.complete({
        integrationID: this.integrationId,
        attemptID: this.attemptId,
        location: { directory: this.directory },
        code,
      });
      this.markTerminal("completed");
      return this.snapshot();
    } catch (error) {
      this.markTerminal(
        "failed",
        error instanceof Error ? error.message : "Failed to complete OpenCode OAuth sign-in.",
      );
      return this.snapshot();
    }
  }

  async cancel(): Promise<void> {
    if (this.terminalAtMs === null) {
      if (this.runtime && this.runtime.isOpen() && this.attemptId) {
        try {
          await this.runtime.client.integration.oauth.cancel({
            integrationID: this.integrationId,
            attemptID: this.attemptId,
            location: { directory: this.directory },
          });
        } catch {
          // Best-effort cancellation before closing runtime.
        }
      }
      this.markTerminal("cancelled");
    }
    await this.close();
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      const runtime = this.runtime;
      this.runtime = null;
      if (runtime) {
        await runtime.close().catch(() => {});
      }
    })();
    return this.closing;
  }
}

export async function startOpenCodeAuthSession(
  request: Extract<StartProviderAuthSessionRequest, { providerID: "opencode" }>,
  options: { sessionId: string; ownerScope: string; directory: string; signal?: AbortSignal },
): Promise<ActiveProviderAuthSession> {
  const runtime = await OpenCodeRuntime.open({ directory: options.directory }, options.signal);

  if (request.method === "opencode_api_key") {
    try {
      await runtime.ensureLocationReady(options.signal);
      await runtime.client.integration.connect.key({
        integrationID: request.integrationId,
        location: { directory: options.directory },
        key: request.apiKey,
      });
      const snapshot: ProviderAuthSessionSnapshot = {
        sessionId: options.sessionId,
        providerID: "opencode",
        method: "opencode_api_key",
        state: "completed",
        integrationId: request.integrationId,
        account: { login: request.integrationId, authMethod: "key" },
      };
      return new OpenCodeInteractiveAuthSession(
        options.sessionId,
        options.ownerScope,
        null,
        options.directory,
        request.integrationId,
        null,
        null,
        false,
        snapshot,
        Date.now() + 60_000,
      );
    } catch (error) {
      throw new DomainError(
        "provider_auth_failed",
        error instanceof Error ? error.message : "Failed to save OpenCode API key.",
        { cause: error },
      );
    } finally {
      await runtime.close().catch(() => {});
    }
  }

  try {
    await runtime.ensureLocationReady(options.signal);
    const response = await runtime.client.integration.oauth.connect({
      integrationID: request.integrationId,
      methodID: request.methodId,
      location: { directory: options.directory },
    });
    const attempt = response.data;
    const expiresAtMs = attempt.time.expires > 0
      ? attempt.time.expires
      : Date.now() + OPENCODE_DEFAULT_TTL_MS;
    const requiresCode = attempt.mode === "code" || attempt.paste === true;
    const initial: ProviderAuthSessionSnapshot = {
      sessionId: options.sessionId,
      providerID: "opencode",
      method: "opencode_oauth",
      state: requiresCode ? "code_input" : "device_code",
      verificationUrl: attempt.url,
      instructions: attempt.instructions || null,
      integrationId: request.integrationId,
      intervalSeconds: 3,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    return new OpenCodeInteractiveAuthSession(
      options.sessionId,
      options.ownerScope,
      runtime,
      options.directory,
      request.integrationId,
      attempt.attemptID,
      attempt.mode,
      attempt.paste === true,
      initial,
      expiresAtMs,
    );
  } catch (error) {
    await runtime.close().catch(() => {});
    throw new DomainError(
      "provider_auth_failed",
      error instanceof Error ? error.message : "Failed to start OpenCode OAuth sign-in.",
      { cause: error },
    );
  }
}
