/**
 * Shared transport-neutral contracts for discovering and importing
 * external provider CLI sessions from local or Mesh execution hosts.
 */

import type { AgentProvider } from "./settings";

export const CLI_SESSION_LIST_DEFAULT_LIMIT = 30;
export const CLI_SESSION_LIST_MAX_LIMIT = 100;
export const CLI_SESSION_READ_DEFAULT_LIMIT = 200;
export const CLI_SESSION_READ_MAX_LIMIT = 500;
export const CLI_SESSION_IMPORT_MAX_ENTRIES = 10_000;

export interface CliSessionSummary {
  sessionId: string;
  provider: AgentProvider;
  title: string;
  preview?: string;
  directory?: string;
  createdAt?: string;
  updatedAt?: string;
  model?: string;
  sourceClient?: string;
}

export type CliSessionTranscriptEntry =
  | {
      kind: "message";
      id: string;
      role: "user" | "assistant";
      content: string;
      timestamp: string;
    }
  | {
      kind: "tool_call";
      id: string;
      name: string;
      input?: unknown;
      output?: unknown;
      status: "completed" | "failed";
      timestamp: string;
    };

export interface ListCliSessionsResult {
  sessions: CliSessionSummary[];
  nextCursor: string | null;
}

export interface ReadCliSessionResult {
  session: CliSessionSummary;
  entries: CliSessionTranscriptEntry[];
  nextCursor: string | null;
  totalEntries?: number;
}

export type WorkerCliSessionOperation =
  | {
      operation: "list";
      provider: AgentProvider;
      search?: string;
      directory?: string;
      cursor?: string;
      limit?: number;
    }
  | {
      operation: "read";
      provider: AgentProvider;
      sessionId: string;
      directory?: string;
      cursor?: string;
      limit?: number;
    };

export type WorkerCliSessionOperationResult =
  | ListCliSessionsResult
  | ReadCliSessionResult;
