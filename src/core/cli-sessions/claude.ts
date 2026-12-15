/**
 * Official-SDK CLI session reader for Claude Code CLI.
 * Uses @anthropic-ai/claude-agent-sdk listSessions(), getSessionInfo(),
 * and getSessionMessages() while excluding Clanky-bound sessions.
 */

import {
  getSessionInfo,
  getSessionMessages,
  listSessions,
  type SDKSessionInfo,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  CliSessionSummary,
  CliSessionTranscriptEntry,
  ListCliSessionsResult,
  ReadCliSessionResult,
  WorkerCliSessionOperation,
} from "@/shared/cli-session-import";
import { redactProviderImagePayloads } from "../../backends/provider-image-output";
import { DomainError } from "../../domain/domain-error";
import {
  deriveSessionTitle,
  ensureMonotonicTimestamps,
  mapCliSessionProviderError,
  normalizePreview,
  normalizeTimestamp,
  optionalIsoTimestamp,
  paginateSessions,
  paginateTranscriptEntries,
} from "./shared";

const UUID_PATTERN = /^[0-9a-f-]{36}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getClaudeBindingPath(sessionId: string): string | null {
  if (!UUID_PATTERN.test(sessionId)) return null;
  const configDir = process.env["CLAUDE_CONFIG_DIR"] ?? join(process.env["HOME"] ?? homedir(), ".claude");
  return join(configDir, "clanky-bindings", `${sessionId}.json`);
}

async function isClankyOwnedClaudeSession(sessionId: string): Promise<boolean> {
  const path = getClaudeBindingPath(sessionId);
  if (!path) return false;
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function toClaudeSummary(info: SDKSessionInfo): CliSessionSummary {
  const title = deriveSessionTitle(
    [info.customTitle, info.summary, info.firstPrompt],
    "Untitled Claude session",
  );
  return {
    sessionId: info.sessionId,
    provider: "claude",
    title,
    preview: normalizePreview(info.firstPrompt ?? info.summary),
    directory: info.cwd || undefined,
    createdAt: optionalIsoTimestamp(info.createdAt),
    updatedAt: optionalIsoTimestamp(info.lastModified),
  };
}

function extractTextFromBlocks(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) return "";
  return content
    .filter(isRecord)
    .filter((block) => block["type"] === "text" && typeof block["text"] === "string")
    .map((block) => block["text"] as string)
    .join("\n")
    .trim();
}

function extractToolResultContent(content: unknown): unknown {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const texts = content
      .filter(isRecord)
      .filter((block) => block["type"] === "text" && typeof block["text"] === "string")
      .map((block) => block["text"] as string);
    if (texts.length === content.length) {
      return texts.join("\n");
    }
  }
  return content;
}

export function translateClaudeSessionMessages(
  messages: readonly SessionMessage[],
  fallbackIso: string,
): CliSessionTranscriptEntry[] {
  const entries: CliSessionTranscriptEntry[] = [];
  const pendingTools = new Map<string, { name: string; input: unknown }>();
  let fallbackMs = Date.parse(fallbackIso);
  if (!Number.isFinite(fallbackMs)) fallbackMs = Date.now();

  for (const message of messages) {
    if (!isRecord(message.message)) continue;
    const rawTimestamp = (message as unknown as Record<string, unknown>)["timestamp"];
    const timestamp = normalizeTimestamp(
      typeof rawTimestamp === "string" || typeof rawTimestamp === "number" ? rawTimestamp : undefined,
      new Date(fallbackMs).toISOString(),
    );
    fallbackMs = Math.max(fallbackMs + 1, Date.parse(timestamp) + 1);

    const content = message.message["content"];

    if (message.type === "assistant") {
      const assistantId = typeof message.message["id"] === "string"
        ? message.message["id"]
        : message.uuid;

      const text = extractTextFromBlocks(content);
      if (text) {
        entries.push({
          kind: "message",
          id: `${assistantId}:${message.uuid}`,
          role: "assistant",
          content: text,
          timestamp,
        });
      }

      if (Array.isArray(content)) {
        for (const block of content) {
          if (
            isRecord(block)
            && block["type"] === "tool_use"
            && typeof block["id"] === "string"
            && typeof block["name"] === "string"
          ) {
            pendingTools.set(block["id"], {
              name: block["name"],
              input: redactProviderImagePayloads(block["input"]),
            });
          }
        }
      }
      continue;
    }

    if (message.type === "user") {
      let emittedToolResult = false;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (
            isRecord(block)
            && block["type"] === "tool_result"
            && typeof block["tool_use_id"] === "string"
          ) {
            emittedToolResult = true;
            const toolUseId = block["tool_use_id"];
            const started = pendingTools.get(toolUseId);
            pendingTools.delete(toolUseId);
            const failed = block["is_error"] === true;
            const rawOutput = extractToolResultContent(block["content"]);
            entries.push({
              kind: "tool_call",
              id: toolUseId,
              name: started?.name || "tool",
              input: started?.input,
              output: rawOutput !== undefined ? redactProviderImagePayloads(rawOutput) : undefined,
              status: failed ? "failed" : "completed",
              timestamp,
            });
          }
        }
      }

      const text = extractTextFromBlocks(content);
      if (text && !emittedToolResult) {
        entries.push({
          kind: "message",
          id: message.uuid,
          role: "user",
          content: text,
          timestamp,
        });
      }
    }
  }

  return ensureMonotonicTimestamps(entries);
}

export async function listClaudeCliSessions(
  operation: Extract<WorkerCliSessionOperation, { operation: "list" }>,
  _directory: string,
  signal?: AbortSignal,
): Promise<ListCliSessionsResult> {
  try {
    if (signal?.aborted) {
      throw new DomainError("mesh_execution_aborted", "CLI session listing was aborted.");
    }
    const sessions = await listSessions(
      operation.directory ? { dir: operation.directory } : undefined,
    );
    const summaries: CliSessionSummary[] = [];
    for (const info of sessions) {
      if (info.archived) continue;
      if (await isClankyOwnedClaudeSession(info.sessionId)) continue;
      summaries.push(toClaudeSummary(info));
    }
    return paginateSessions(summaries, {
      search: operation.search,
      directory: operation.directory,
      cursor: operation.cursor,
      limit: operation.limit,
    });
  } catch (error) {
    throw mapCliSessionProviderError("claude", error);
  }
}

export async function readClaudeCliSession(
  operation: Extract<WorkerCliSessionOperation, { operation: "read" }>,
  _directory: string,
  signal?: AbortSignal,
): Promise<ReadCliSessionResult> {
  try {
    if (signal?.aborted) {
      throw new DomainError("mesh_execution_aborted", "CLI session read was aborted.");
    }
    const info = await getSessionInfo(
      operation.sessionId,
      operation.directory ? { dir: operation.directory } : undefined,
    );
    if (!info) {
      throw new DomainError(
        "cli_session_not_found",
        `Claude CLI session "${operation.sessionId}" was not found on this execution host.`,
      );
    }
    if (await isClankyOwnedClaudeSession(info.sessionId)) {
      throw new DomainError(
        "cli_session_owned_by_clanky",
        "Sessions created by Clanky cannot be imported as external CLI sessions.",
      );
    }

    const allMessages: SessionMessage[] = [];
    for (let offset = 0; ; offset += 200) {
      if (signal?.aborted) {
        throw new DomainError("mesh_execution_aborted", "CLI session read was aborted.");
      }
      const batch = await getSessionMessages(info.sessionId, {
        ...(operation.directory ? { dir: operation.directory } : {}),
        offset,
        limit: 200,
      });
      allMessages.push(...batch);
      if (batch.length < 200) break;
    }

    const summary = toClaudeSummary(info);
    const fallbackIso = summary.createdAt ?? summary.updatedAt ?? new Date().toISOString();
    const translated = translateClaudeSessionMessages(allMessages, fallbackIso);
    const page = paginateTranscriptEntries(translated, {
      cursor: operation.cursor,
      limit: operation.limit,
    });

    return {
      session: summary,
      entries: page.entries,
      nextCursor: page.nextCursor,
      totalEntries: page.totalEntries,
    };
  } catch (error) {
    throw mapCliSessionProviderError("claude", error);
  }
}
