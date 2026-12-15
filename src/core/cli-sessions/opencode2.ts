/**
 * Official-SDK CLI session reader for OpenCode 2 CLI.
 * Opens an ephemeral non-isolated OpenCode 2 server pointing at the user's
 * standard XDG directories and uses client.session.list/get + client.message.list.
 */

import type {
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageInfo,
  SessionMessageUser,
} from "@opencode/client";
import type {
  CliSessionSummary,
  CliSessionTranscriptEntry,
  ListCliSessionsResult,
  ReadCliSessionResult,
  WorkerCliSessionOperation,
} from "@/shared/cli-session-import";
import { OpenCodeRuntime } from "../../backends/opencode2/runtime";
import { redactProviderImagePayloads } from "../../backends/provider-image-output";
import { DomainError } from "../../domain/domain-error";
import {
  deriveSessionTitle,
  ensureMonotonicTimestamps,
  mapCliSessionProviderError,
  normalizeTimestamp,
  optionalIsoTimestamp,
  paginateSessions,
  paginateTranscriptEntries,
} from "./shared";

const MAX_LIST_PAGES = 10;
const CLANKY_BINDING_KEY = "clanky/binding";

function resolveOpenCodeCliExecutable(env?: NodeJS.ProcessEnv): string | undefined {
  const pathEnv = env?.["PATH"] ?? process.env["PATH"];
  return Bun.which("opencode2", { PATH: pathEnv })
    ?? Bun.which("opencode", { PATH: pathEnv })
    ?? undefined;
}

function isClankyOwnedOpenCodeSession(session: SessionInfo): boolean {
  return session.metadata?.[CLANKY_BINDING_KEY] !== undefined;
}

function toOpenCodeSummary(session: SessionInfo): CliSessionSummary {
  const title = deriveSessionTitle([session.title], "Untitled OpenCode session");
  return {
    sessionId: session.id,
    provider: "opencode",
    title,
    directory: session.location.directory || undefined,
    createdAt: optionalIsoTimestamp(session.time.created),
    updatedAt: optionalIsoTimestamp(session.time.updated),
    model: session.model ? `${session.model.providerID}/${session.model.id}` : undefined,
    sourceClient: session.agent || undefined,
  };
}

function extractOpenCodeToolOutput(
  state: Extract<
    SessionMessageAssistant["content"][number],
    { type: "tool" }
  >["state"],
): unknown {
  if (state.status === "completed") {
    const texts = state.content
      .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
      .map((part) => part.text);
    const raw = texts.length === state.content.length
      ? texts.join("\n")
      : state.content;
    return redactProviderImagePayloads(raw);
  }
  if (state.status === "error") {
    return redactProviderImagePayloads(state.error);
  }
  return undefined;
}

export function translateOpenCodeMessages(
  messages: readonly SessionMessageInfo[],
  fallbackIso: string,
): CliSessionTranscriptEntry[] {
  const entries: CliSessionTranscriptEntry[] = [];

  for (const message of messages) {
    if (message.type === "user") {
      const userMessage = message as SessionMessageUser;
      const content = userMessage.text.trim();
      if (!content) continue;
      entries.push({
        kind: "message",
        id: userMessage.id,
        role: "user",
        content,
        timestamp: normalizeTimestamp(userMessage.time.created, fallbackIso),
      });
      continue;
    }

    if (message.type === "assistant") {
      const assistantMessage = message as SessionMessageAssistant;
      const baseTimestamp = normalizeTimestamp(
        assistantMessage.time.completed ?? assistantMessage.time.created,
        fallbackIso,
      );
      let textPartIndex = 0;

      for (const part of assistantMessage.content) {
        if (part.type === "text") {
          const content = part.text.trim();
          if (!content) continue;
          textPartIndex += 1;
          entries.push({
            kind: "message",
            id: textPartIndex === 1 ? assistantMessage.id : `${assistantMessage.id}:${textPartIndex}`,
            role: "assistant",
            content,
            timestamp: baseTimestamp,
          });
          continue;
        }

        if (part.type === "tool") {
          if (part.state.status !== "completed" && part.state.status !== "error") {
            continue;
          }
          const toolTimestamp = normalizeTimestamp(
            part.time.completed ?? part.time.ran ?? part.time.created,
            baseTimestamp,
          );
          entries.push({
            kind: "tool_call",
            id: part.id,
            name: part.name,
            input: redactProviderImagePayloads(part.state.input),
            output: extractOpenCodeToolOutput(part.state),
            status: part.state.status === "error" ? "failed" : "completed",
            timestamp: toolTimestamp,
          });
        }
      }
    }
  }

  return ensureMonotonicTimestamps(entries);
}

export async function listOpenCodeCliSessions(
  operation: Extract<WorkerCliSessionOperation, { operation: "list" }>,
  directory: string,
  signal?: AbortSignal,
): Promise<ListCliSessionsResult> {
  let runtime: OpenCodeRuntime | undefined;
  try {
    const executable = resolveOpenCodeCliExecutable();
    runtime = await OpenCodeRuntime.open(
      { directory, isolateProfile: false, executable },
      signal,
    );

    const summaries: CliSessionSummary[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let pageIndex = 0; pageIndex < MAX_LIST_PAGES; pageIndex += 1) {
      if (signal?.aborted) {
        throw new DomainError("mesh_execution_aborted", "CLI session listing was aborted.");
      }
      const response = await runtime.client.session.list(
        {
          parentID: null,
          order: "desc",
          archived: false,
          limit: 100,
          cursor,
          search: operation.search,
          directory: operation.directory,
        },
        { signal },
      );

      for (const session of response.data) {
        if (seenIds.has(session.id)) continue;
        seenIds.add(session.id);
        if (session.parentID) continue;
        if (isClankyOwnedOpenCodeSession(session)) continue;
        summaries.push(toOpenCodeSummary(session));
      }

      const nextCursor = response.cursor.next ?? undefined;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return paginateSessions(summaries, {
      search: operation.search,
      directory: operation.directory,
      cursor: operation.cursor,
      limit: operation.limit,
    });
  } catch (error) {
    throw mapCliSessionProviderError("opencode", error);
  } finally {
    if (runtime) {
      await runtime.close().catch(() => {});
    }
  }
}

export async function readOpenCodeCliSession(
  operation: Extract<WorkerCliSessionOperation, { operation: "read" }>,
  directory: string,
  signal?: AbortSignal,
): Promise<ReadCliSessionResult> {
  let runtime: OpenCodeRuntime | undefined;
  try {
    const executable = resolveOpenCodeCliExecutable();
    runtime = await OpenCodeRuntime.open(
      { directory, isolateProfile: false, executable },
      signal,
    );

    let session: SessionInfo;
    try {
      session = await runtime.client.session.get(
        { sessionID: operation.sessionId },
        { signal },
      );
    } catch (error) {
      throw new DomainError(
        "cli_session_not_found",
        `OpenCode CLI session "${operation.sessionId}" was not found on this execution host.`,
        { cause: error },
      );
    }

    if (session.parentID) {
      throw new DomainError(
        "cli_session_not_found",
        "Subagent OpenCode sessions cannot be imported directly.",
      );
    }
    if (isClankyOwnedOpenCodeSession(session)) {
      throw new DomainError(
        "cli_session_owned_by_clanky",
        "Sessions created by Clanky cannot be imported as external CLI sessions.",
      );
    }

    const allMessages: SessionMessageInfo[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (;;) {
      if (signal?.aborted) {
        throw new DomainError("mesh_execution_aborted", "CLI session read was aborted.");
      }
      const response = await runtime.client.message.list(
        {
          sessionID: session.id,
          order: "asc",
          limit: 200,
          cursor,
        },
        { signal },
      );

      for (const message of response.data) {
        if (seenIds.has(message.id)) continue;
        seenIds.add(message.id);
        allMessages.push(message);
      }

      const nextCursor = response.cursor.next ?? undefined;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    const summary = toOpenCodeSummary(session);
    const fallbackIso = summary.createdAt ?? summary.updatedAt ?? new Date().toISOString();
    const translated = translateOpenCodeMessages(allMessages, fallbackIso);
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
    throw mapCliSessionProviderError("opencode", error);
  } finally {
    if (runtime) {
      await runtime.close().catch(() => {});
    }
  }
}
