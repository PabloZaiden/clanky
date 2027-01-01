/**
 * Worker-side dispatcher for discovering and reading external CLI sessions
 * through each provider's official SDK or RPC API.
 */

import type {
  WorkerCliSessionOperation,
  WorkerCliSessionOperationResult,
} from "@/shared/cli-session-import";
import { listCopilotCliSessions, readCopilotCliSession } from "./copilot";
import { listCodexCliSessions, readCodexCliSession } from "./codex";
import { listOpenCodeCliSessions, readOpenCodeCliSession } from "./opencode2";
import { listClaudeCliSessions, readClaudeCliSession } from "./claude";
import { listGrokCliSessions, readGrokCliSession } from "./grok";
import { readCachedTranscriptPage } from "./shared";

export interface WorkerCliSessionExecutionContext {
  directory: string;
  signal?: AbortSignal;
}

export async function executeWorkerCliSessionOperation(
  operation: WorkerCliSessionOperation,
  context: WorkerCliSessionExecutionContext,
): Promise<WorkerCliSessionOperationResult> {
  if (operation.operation === "list") {
    switch (operation.provider) {
      case "copilot":
        return await listCopilotCliSessions(operation, context.directory, context.signal);
      case "codex":
        return await listCodexCliSessions(operation, context.directory, context.signal);
      case "opencode":
        return await listOpenCodeCliSessions(operation, context.directory, context.signal);
      case "claude":
        return await listClaudeCliSessions(operation, context.signal);
      case "grok":
        return await listGrokCliSessions(operation, context.directory, context.signal);
    }
  }

  const cached = readCachedTranscriptPage(operation);
  if (cached) {
    return cached;
  }

  switch (operation.provider) {
    case "copilot":
      return await readCopilotCliSession(operation, context.directory, context.signal);
    case "codex":
      return await readCodexCliSession(operation, context.directory, context.signal);
    case "opencode":
      return await readOpenCodeCliSession(operation, context.directory, context.signal);
    case "claude":
      return await readClaudeCliSession(operation, context.signal);
    case "grok":
      return await readGrokCliSession(operation, context.directory, context.signal);
  }
}
