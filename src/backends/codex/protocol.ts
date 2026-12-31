/**
 * The supported slice of the official app-server contract.
 */

import type * as P from "./generated";

export interface CodexRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface CodexCreditsSnapshot {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface CodexRateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  primary?: CodexRateLimitWindow | null;
  secondary?: CodexRateLimitWindow | null;
  credits?: CodexCreditsSnapshot | null;
  planType?: string | null;
}

export interface CodexAccountRateLimitsParams {
  threadId?: string | null;
  excludeResetCreditDetails?: boolean;
}

export interface CodexAccountRateLimitsResponse {
  rateLimits: CodexRateLimitSnapshot;
  rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshot | undefined> | null;
}

export interface CodexAccountRateLimitsUpdatedNotification {
  rateLimits: CodexRateLimitSnapshot;
}

export interface CodexAccountInfo {
  type: string;
  email?: string | null;
  planType?: string | null;
}

export interface CodexAccountReadResponse {
  account: CodexAccountInfo | null;
  requiresOpenaiAuth?: boolean;
}

export type CodexLoginStartParams =
  | { type: "chatgptDeviceCode" }
  | { type: "apiKey"; apiKey: string };

export type CodexLoginStartResponse =
  | { type: "chatgptDeviceCode"; loginId: string; verificationUrl: string; userCode: string }
  | { type: "apiKey" }
  | { type: string; loginId?: string; verificationUrl?: string; userCode?: string };

export interface CodexLoginCompletedNotification {
  loginId: string | null;
  success: boolean;
  error: string | null;
}

export interface CodexThreadForkParams {
  threadId: string;
  lastTurnId?: string | null;
  cwd?: string | null;
  model?: string | null;
  ephemeral?: boolean | null;
  excludeTurns?: boolean | null;
  approvalPolicy?: P.ThreadStartParams["approvalPolicy"];
  sandbox?: P.ThreadStartParams["sandbox"];
  config?: P.ThreadStartParams["config"];
  developerInstructions?: string | null;
}

export interface CodexThreadForkResponse {
  thread: P.ThreadStartResponse["thread"];
  model?: string;
  reasoningEffort?: P.ThreadStartResponse["reasoningEffort"];
}

export interface CodexMethods {
  "initialize": [P.InitializeParams, P.InitializeResponse];
  "skills/extraRoots/set": [{ extraRoots: string[] }, Record<string, never>];
  "account/read": [{ refreshToken?: boolean }, CodexAccountReadResponse];
  "account/login/start": [CodexLoginStartParams, CodexLoginStartResponse];
  "account/login/cancel": [{ loginId: string }, { status?: string }];
  "model/list": [P.ModelListParams, P.ModelListResponse];
  "config/read": [P.ConfigReadParams, P.ConfigReadResponse];
  "configRequirements/read": [undefined, P.ConfigRequirementsReadResponse];
  "account/rateLimits/read": [CodexAccountRateLimitsParams | undefined, CodexAccountRateLimitsResponse];
  "thread/start": [P.ThreadStartParams, P.ThreadStartResponse];
  "thread/fork": [CodexThreadForkParams, CodexThreadForkResponse];
  "thread/resume": [P.ThreadResumeParams, P.ThreadResumeResponse];
  "thread/read": [P.ThreadReadParams, P.ThreadReadResponse];
  "thread/list": [P.ThreadListParams, P.ThreadListResponse];
  "thread/delete": [P.ThreadDeleteParams, P.ThreadDeleteResponse];
  "thread/items/list": [P.ThreadItemsListParams, P.ThreadItemsListResponse];
  "thread/turns/list": [P.ThreadTurnsListParams, P.ThreadTurnsListResponse];
  "turn/start": [P.TurnStartParams, P.TurnStartResponse];
  "turn/steer": [P.TurnSteerParams, P.TurnSteerResponse];
  "turn/interrupt": [P.TurnInterruptParams, P.TurnInterruptResponse];
  "thread/backgroundTerminals/list": [P.ThreadBackgroundTerminalsListParams, P.ThreadBackgroundTerminalsListResponse];
  "thread/backgroundTerminals/terminate": [P.ThreadBackgroundTerminalsTerminateParams, P.ThreadBackgroundTerminalsTerminateResponse];
}

export type CodexNotification =
  | { method: "account/rateLimits/updated"; params: CodexAccountRateLimitsUpdatedNotification }
  | { method: "thread/started"; params: P.ThreadStartedNotification }
  | { method: "thread/status/changed"; params: P.ThreadStatusChangedNotification }
  | { method: "thread/tokenUsage/updated"; params: P.ThreadTokenUsageUpdatedNotification }
  | { method: "turn/started"; params: P.TurnStartedNotification }
  | { method: "turn/completed"; params: P.TurnCompletedNotification }
  | { method: "item/started"; params: P.ItemStartedNotification }
  | { method: "item/completed"; params: P.ItemCompletedNotification }
  | { method: "item/agentMessage/delta"; params: P.AgentMessageDeltaNotification }
  | { method: "item/reasoning/textDelta"; params: P.ReasoningTextDeltaNotification }
  | { method: "item/reasoning/summaryTextDelta"; params: P.ReasoningSummaryTextDeltaNotification }
  | { method: "item/commandExecution/outputDelta"; params: P.CommandExecutionOutputDeltaNotification }
  | { method: "error"; params: P.ErrorNotification }
  | { method: "serverRequest/resolved"; params: P.ServerRequestResolvedNotification }
  | { method: "account/login/completed"; params: CodexLoginCompletedNotification };

export const CODEX_NOTIFICATION_METHODS = new Set<CodexNotification["method"]>([
  "account/rateLimits/updated",
  "thread/started", "thread/status/changed", "thread/tokenUsage/updated", "turn/started", "turn/completed",
  "item/started", "item/completed", "item/agentMessage/delta",
  "item/reasoning/textDelta", "item/reasoning/summaryTextDelta",
  "item/commandExecution/outputDelta", "error", "serverRequest/resolved",
  "account/login/completed",
]);
