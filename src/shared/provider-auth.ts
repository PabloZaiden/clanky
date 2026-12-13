/**
 * Transport-neutral contracts for detecting provider authentication status
 * and running official interactive sign-in flows on an execution host.
 */

import type { AgentProvider } from "./settings";

export const PROVIDER_AUTH_STATES = [
  "authenticated",
  "unauthenticated",
  "unavailable",
  "unknown",
] as const;
export type ProviderAuthState = typeof PROVIDER_AUTH_STATES[number];

export const PROVIDER_AUTH_SIGN_IN_METHODS = [
  "copilot_github_device_code",
  "copilot_ghec_device_code",
  "codex_chatgpt_device_code",
  "codex_api_key",
  "opencode_oauth",
  "opencode_api_key",
] as const;
export type ProviderAuthSignInMethod = typeof PROVIDER_AUTH_SIGN_IN_METHODS[number];

export const PROVIDER_AUTH_SESSION_STATES = [
  "pending",
  "device_code",
  "code_input",
  "input_required",
  "consent_required",
  "account_selection",
  "completed",
  "failed",
  "expired",
  "cancelled",
] as const;
export type ProviderAuthSessionState = typeof PROVIDER_AUTH_SESSION_STATES[number];

export interface OpenCodeIntegrationMethodSummary {
  id: string;
  label: string;
  type: "oauth" | "api";
}

export interface OpenCodeIntegrationSummary {
  id: string;
  name: string;
  connected: boolean;
  connectionCount: number;
  methods: OpenCodeIntegrationMethodSummary[];
}

export interface ProviderAuthAccountSummary {
  login?: string | null;
  email?: string | null;
  host?: string | null;
  authMethod?: string | null;
  planType?: string | null;
}

export interface ProviderAuthStatus {
  providerID: AgentProvider;
  state: ProviderAuthState;
  installed: boolean;
  signInSupported: boolean;
  methods: ProviderAuthSignInMethod[];
  account?: ProviderAuthAccountSummary | null;
  integrations?: OpenCodeIntegrationSummary[];
  manualCommand?: string | null;
  error?: string | null;
  checkedAt: string;
}

export interface ExecutionHostProviderAuthStatusResponse {
  supported: boolean;
  providers: ProviderAuthStatus[];
}

export interface ProviderAuthAccountChoice {
  id: string;
  label: string;
  login?: string | null;
  host?: string | null;
}

export interface ProviderAuthSessionSnapshot {
  sessionId: string;
  providerID: AgentProvider;
  method: ProviderAuthSignInMethod;
  state: ProviderAuthSessionState;
  verificationUrl?: string | null;
  userCode?: string | null;
  instructions?: string | null;
  prompt?: string | null;
  accounts?: ProviderAuthAccountChoice[];
  account?: ProviderAuthAccountSummary | null;
  integrationId?: string | null;
  intervalSeconds?: number | null;
  expiresAt?: string | null;
  error?: string | null;
}

export type StartProviderAuthSessionRequest =
  | {
      providerID: "copilot";
      method: "copilot_github_device_code";
    }
  | {
      providerID: "copilot";
      method: "copilot_ghec_device_code";
      host?: string;
    }
  | {
      providerID: "codex";
      method: "codex_chatgpt_device_code";
    }
  | {
      providerID: "codex";
      method: "codex_api_key";
      apiKey: string;
    }
  | {
      providerID: "opencode";
      method: "opencode_oauth";
      integrationId: string;
      methodId: string;
    }
  | {
      providerID: "opencode";
      method: "opencode_api_key";
      integrationId: string;
      apiKey: string;
    };

export interface SubmitProviderAuthSessionInputRequest {
  input?: string;
  consent?: "allow" | "deny";
  accountId?: string;
}

export type WorkerProviderAuthOperation =
  | {
      operation: "status";
      providers?: AgentProvider[];
    }
  | {
      operation: "start";
      request: StartProviderAuthSessionRequest;
    }
  | {
      operation: "poll";
      sessionId: string;
    }
  | {
      operation: "submit";
      sessionId: string;
      input: SubmitProviderAuthSessionInputRequest;
    }
  | {
      operation: "cancel";
      sessionId: string;
    };

export type WorkerProviderAuthOperationResult =
  | ProviderAuthStatus[]
  | ProviderAuthSessionSnapshot
  | { cancelled: true };

export function isProviderAuthTerminalState(state: ProviderAuthSessionState): boolean {
  return state === "completed" || state === "failed" || state === "expired" || state === "cancelled";
}

export function formatProviderAuthAccountLabel(account?: ProviderAuthAccountSummary | null): string | null {
  if (!account) return null;
  if (account.login && account.host && account.host !== "github.com") {
    return `${account.login} (${account.host})`;
  }
  return account.login ?? account.email ?? account.authMethod ?? null;
}
