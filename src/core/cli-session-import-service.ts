/**
 * Controller-side orchestration for listing external provider CLI sessions on
 * any authorized execution host (local or Mesh) and importing them into any
 * workspace via Clanky's Continue-from-history recovery flow.
 */

import {
  CLI_SESSION_IMPORT_BASE_VERSION,
  executionHostRefFromParts,
  executionHostRefsEqual,
  supportsExecutionHostCapability,
  type ExecutionHostRef,
} from "@/shared/execution-host";
import {
  CLI_SESSION_IMPORT_MAX_ENTRIES,
  CLI_SESSION_READ_DEFAULT_LIMIT,
  type CliSessionSummary,
  type CliSessionTranscriptEntry,
  type ListCliSessionsResult,
  type ReadCliSessionResult,
} from "@/shared/cli-session-import";
import type {
  Chat,
  HarnessHistoryRecovery,
  PersistedMessage,
  ToolCallRecord,
} from "@/shared";
import { createTimestamp } from "@/shared/events";
import type { ImportCliSessionRequest, ListCliSessionsQuery } from "@/contracts/schemas/cli-session-import";
import { DomainError } from "../domain/domain-error";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { getWorkspace } from "../persistence/workspaces";
import { closeCommandExecutor, type CommandExecutor } from "./command-executor";
import { executionHostService, type ExecutionHostScope } from "./execution-host-service";
import { meshHealthService } from "./mesh-health-service";
import type { ChatHistoryExportService } from "./chat-history-export-service";
import type {
  ChatLifecyclePort,
  ChatStatePort,
  ChatWorktreePort,
} from "./chat-service-contracts";
import { ensureMonotonicTimestamps } from "./cli-sessions/shared";

export interface CliSessionImportServiceDependencies {
  state: ChatStatePort;
  lifecycle: ChatLifecyclePort;
  worktree: ChatWorktreePort;
  historyExport: Pick<ChatHistoryExportService, "create" | "cleanup">;
  executionHost?: Pick<
    typeof executionHostService,
    "listHosts" | "requireCapability" | "getCommandExecutorForRef"
  >;
  refreshMeshWorker?: (userId: string, nodeId: string) => Promise<unknown>;
  now?: () => number;
}

export interface ListCliSessionsOptions {
  userId?: string;
  signal?: AbortSignal;
}

export interface ImportCliSessionOptions {
  userId?: string;
  signal?: AbortSignal;
}

export function buildImportedTranscriptCollections(
  entries: readonly CliSessionTranscriptEntry[],
): {
  messages: PersistedMessage[];
  toolCalls: ToolCallRecord[];
} {
  const normalized = ensureMonotonicTimestamps(entries);
  const messages: PersistedMessage[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const usedMessageIds = new Set<string>();
  const usedToolCallIds = new Set<string>();

  const claimUniqueId = (preferred: string, prefix: string, used: Set<string>): string => {
    const base = preferred.trim() || `${prefix}-${crypto.randomUUID()}`;
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    let suffix = 2;
    while (used.has(`${base}:${suffix}`)) {
      suffix += 1;
    }
    const unique = `${base}:${suffix}`;
    used.add(unique);
    return unique;
  };

  for (const entry of normalized) {
    if (entry.kind === "message") {
      messages.push({
        id: claimUniqueId(entry.id, "imported-msg", usedMessageIds),
        role: entry.role,
        content: entry.content,
        timestamp: entry.timestamp,
      });
      continue;
    }

    toolCalls.push({
      id: claimUniqueId(entry.id, "imported-tool", usedToolCallIds),
      name: entry.name,
      ...(entry.input !== undefined ? { input: entry.input } : {}),
      ...(entry.output !== undefined ? { output: entry.output } : {}),
      status: entry.status,
      timestamp: entry.timestamp,
    });
  }

  return { messages, toolCalls };
}

function deriveImportedChatName(
  requestedName: string | undefined,
  session: CliSessionSummary,
): string {
  const raw = requestedName?.trim() || session.title.trim() || "Imported CLI session";
  if (raw.length <= 100) {
    return raw;
  }
  return `${raw.slice(0, 99).trimEnd()}…`;
}

export class CliSessionImportService {
  private readonly state: ChatStatePort;
  private readonly lifecycle: ChatLifecyclePort;
  private readonly worktree: ChatWorktreePort;
  private readonly historyExport: Pick<ChatHistoryExportService, "create" | "cleanup">;
  private readonly executionHost: Pick<
    typeof executionHostService,
    "listHosts" | "requireCapability" | "getCommandExecutorForRef"
  >;
  private readonly refreshMeshWorker: (userId: string, nodeId: string) => Promise<unknown>;

  constructor(dependencies: CliSessionImportServiceDependencies) {
    this.state = dependencies.state;
    this.lifecycle = dependencies.lifecycle;
    this.worktree = dependencies.worktree;
    this.historyExport = dependencies.historyExport;
    this.executionHost = dependencies.executionHost ?? executionHostService;
    this.refreshMeshWorker =
      dependencies.refreshMeshWorker
      ?? ((userId, nodeId) => meshHealthService.refreshWorker(userId, nodeId));
  }

  private async resolveHostCapability(
    ref: ExecutionHostRef,
    userId: string,
  ): Promise<void> {
    const isWorkspaceScopedPrivate =
      ref.kind === "mesh" && "scope" in ref && ref.scope === "workspace";
    const scope: ExecutionHostScope = isWorkspaceScopedPrivate ? "private" : "global";

    if (isWorkspaceScopedPrivate) {
      const workspace = await getWorkspace(ref.workspaceId);
      if (!workspace || !executionHostRefsEqual(workspace.executionHostBinding.host, ref)) {
        throw new DomainError(
          "execution_host_unavailable",
          "The selected execution host is unavailable.",
        );
      }
    }

    const descriptors = await this.executionHost.listHosts(scope, { userId });
    const descriptor = descriptors.find((entry) => executionHostRefsEqual(entry.ref, ref));
    if (!descriptor) {
      throw new DomainError(
        "execution_host_unavailable",
        "The selected execution host is unavailable.",
      );
    }

    const hasCapability = supportsExecutionHostCapability(
      descriptor.capabilities,
      "cliSessionImport",
      CLI_SESSION_IMPORT_BASE_VERSION,
    );
    if (!hasCapability && ref.kind === "mesh") {
      try {
        await this.refreshMeshWorker(userId, ref.nodeId);
      } catch {
        // Proceed to requireCapability with the last known capability snapshot.
      }
    }

    await this.executionHost.requireCapability(
      ref,
      "cliSessionImport",
      scope,
      userId,
      CLI_SESSION_IMPORT_BASE_VERSION,
    );
  }

  private async runOnHost<T>(
    ref: ExecutionHostRef,
    userId: string,
    operationId: string,
    callback: (executor: CommandExecutor) => Promise<T>,
  ): Promise<T> {
    const executor = await this.executionHost.getCommandExecutorForRef(ref, {
      operationId,
      directory: ".",
      localUserId: userId,
    });
    try {
      return await callback(executor);
    } finally {
      closeCommandExecutor(executor);
    }
  }

  async listSessions(
    ref: ExecutionHostRef,
    query: ListCliSessionsQuery,
    options: ListCliSessionsOptions = {},
  ): Promise<ListCliSessionsResult> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    await this.resolveHostCapability(ref, userId);

    return await this.runOnHost(
      ref,
      userId,
      `cli-session-list:${ref.kind}:${ref.nodeId}:${query.provider}`,
      async (executor) =>
        await executor.executeCliSessionOperation(
          {
            operation: "list",
            provider: query.provider,
            ...(query.search !== undefined ? { search: query.search } : {}),
            ...(query.directory !== undefined ? { directory: query.directory } : {}),
            ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
            ...(query.limit !== undefined ? { limit: query.limit } : {}),
          },
          options.signal,
        ) as ListCliSessionsResult,
    );
  }

  private async readFullSession(
    ref: ExecutionHostRef,
    request: ImportCliSessionRequest["source"],
    userId: string,
    signal?: AbortSignal,
  ): Promise<{ session: CliSessionSummary; entries: CliSessionTranscriptEntry[] }> {
    await this.resolveHostCapability(ref, userId);

    return await this.runOnHost(
      ref,
      userId,
      `cli-session-read:${ref.kind}:${ref.nodeId}:${request.provider}:${request.sessionId}`,
      async (executor) => {
        let session: CliSessionSummary | undefined;
        const entries: CliSessionTranscriptEntry[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;

        for (;;) {
          signal?.throwIfAborted();
          const page = await executor.executeCliSessionOperation(
            {
              operation: "read",
              provider: request.provider,
              sessionId: request.sessionId,
              ...(request.directory !== undefined ? { directory: request.directory } : {}),
              ...(cursor !== undefined ? { cursor } : {}),
              limit: CLI_SESSION_READ_DEFAULT_LIMIT,
            },
            signal,
          ) as ReadCliSessionResult;

          session ??= page.session;
          entries.push(...page.entries);

          if (entries.length > CLI_SESSION_IMPORT_MAX_ENTRIES) {
            throw new DomainError(
              "cli_session_too_large",
              `The selected CLI session exceeds the ${CLI_SESSION_IMPORT_MAX_ENTRIES.toLocaleString()} entry import limit.`,
            );
          }

          if (!page.nextCursor) {
            break;
          }
          if (seenCursors.has(page.nextCursor)) {
            throw new DomainError(
              "cli_session_read_failed",
              "CLI session pagination made no progress.",
            );
          }
          seenCursors.add(page.nextCursor);
          cursor = page.nextCursor;
        }

        if (!session) {
          throw new DomainError(
            "cli_session_not_found",
            "The selected CLI session could not be read.",
          );
        }

        return { session, entries };
      },
    );
  }

  async importSession(
    request: ImportCliSessionRequest,
    options: ImportCliSessionOptions = {},
  ): Promise<Chat> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    const workspace = await this.state.getWorkspace(request.workspaceId);
    if (!workspace) {
      throw new DomainError(
        "workspace_not_found",
        `Workspace not found: ${request.workspaceId}`,
      );
    }

    const sourceRef = executionHostRefFromParts(
      request.source.hostKind,
      request.source.hostId,
    );
    if (!sourceRef) {
      throw new DomainError(
        "execution_host_kind_invalid",
        "Execution host kind must be local or mesh.",
      );
    }

    const { session, entries } = await this.readFullSession(
      sourceRef,
      request.source,
      userId,
      options.signal,
    );

    if (entries.length === 0) {
      throw new DomainError(
        "cli_session_empty",
        "The selected CLI session has no conversation messages or tool calls to import.",
      );
    }

    const { messages, toolCalls } = buildImportedTranscriptCollections(entries);
    const chatName = deriveImportedChatName(request.name, session);

    let createdChat: Chat | undefined;
    let allocatedRecovery: HarnessHistoryRecovery | undefined;

    try {
      options.signal?.throwIfAborted();
      createdChat = await this.lifecycle.createChat({
        name: chatName,
        workspaceId: workspace.id,
        directory: request.directory,
        modelProviderID: request.model.providerID,
        modelID: request.model.modelID,
        modelVariant: request.model.variant,
        useWorktree: request.useWorktree,
        useSelectedBranchForWorktree: request.useSelectedBranchForWorktree,
        useChatNameAsBranch: request.useChatNameAsBranch,
        baseBranch: request.baseBranch,
        repositoryBases: request.repositoryBases,
        prepareWorktreeOnCreate: true,
      });

      if (request.isPrivate === true) {
        const updated = await this.lifecycle.updateChat(createdChat.config.id, {
          isPrivate: true,
        });
        if (updated) {
          createdChat = updated;
        }
      }

      const hydratedChat = await this.state.mutateState(
        createdChat.config.id,
        (current) => ({
          ...current.state,
          messages,
          toolCalls,
          lastActivityAt: createTimestamp(),
        }),
      );

      const { directory: workingDirectory } = await this.worktree.resolveWorkingDirectory(
        hydratedChat,
        {
          prepareWorkspace: false,
          signal: options.signal,
        },
      );

      const recovery = await this.historyExport.create(hydratedChat, {
        executionHost: workspace.executionHostBinding,
        directory: workingDirectory,
        signal: options.signal,
        onAllocated: async (allocated) => {
          allocatedRecovery = allocated;
          await this.state.mutateState(hydratedChat.config.id, (current) => ({
            ...current.state,
            harness: {
              ...current.state.harness,
              historyRecovery: allocated,
            },
          }));
        },
      });
      allocatedRecovery = recovery;

      const readyChat = await this.state.mutateState(
        hydratedChat.config.id,
        (current) => ({
          ...current.state,
          status: "idle",
          error: undefined,
          lastActivityAt: createTimestamp(),
          harness: {
            ...current.state.harness,
            historyRecovery: { ...recovery, status: "pending" },
          },
        }),
      );

      return readyChat;
    } catch (error) {
      if (createdChat) {
        if (allocatedRecovery) {
          await this.historyExport.cleanup(createdChat, allocatedRecovery).catch(() => {});
        }
        await this.lifecycle.deleteChat(createdChat.config.id).catch(() => {});
      }
      throw error;
    }
  }
}
