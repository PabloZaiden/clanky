/**
 * Recoverable standalone chat deletion; Automation cleanup stays permanent.
 */
import { createLogger } from "@pablozaiden/webapp/server";
import {
  shouldIncludeConversationTranscriptLog,
  type PersistedMessage,
  type ToolCallRecord,
  type TranscriptSnapshotOptions,
} from "@/shared";
import { CHAT_TRASH_RETENTION_MS, isStandaloneChat, hasRemoteChatContinuity, type Chat } from "@/shared/chat";
import { createTimestamp } from "@/shared/events";
import type { ChatTrashQuery, ChatTrashResult, TrashedChatSnapshot } from "@/contracts/schemas/chat-trash";
import { HarnessError } from "../backends/harness-errors";
import { DomainError } from "../domain/domain-error";
import { requireExecutionOwnerUser, runWithExecutionOwner } from "../context/user-context";
import { isPersistenceError, PersistenceError } from "../persistence/errors";
import {
  getChatMessageFromTranscript,
  getChatToolCallFromTranscript,
  getChatTranscriptMeta,
  listDescendantChats,
} from "../persistence/chats";
import {
  deleteTrashedChat,
  listChatTrash,
  listTrashCleanupCandidates,
  loadTrashedChat,
  loadTrashedChatDetails,
  markChatTrashed,
  restoreTrashedChat,
} from "../persistence/chats/trash";
import { readHtmlRender } from "../persistence/html-renders";
import { chatTranscriptStore } from "../persistence/transcripts/chat-store";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { createTranscriptFromStoragePage, getTranscriptSnapshotEtag } from "./transcript-service";
import { withWorkspaceExecutionLock, withWorkspaceTrashMove } from "./workspace-execution-lock";
import type { ChatConversationPort, ChatStatePort } from "./chat-service-contracts";
import type { ChatLifecycleService } from "./chat-lifecycle-service";

const log = createLogger("chat-trash");
const TRASH_CLEANUP_CONCURRENCY = 6;

interface EmptyTrashOptions {
  cutoff?: string;
  workspaceId?: string;
  bestEffort?: boolean;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (!items.length) return;
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex++]!;
      await worker(item);
    }
  }));
}

export class ChatTrashService {
  private readonly operations = new KeyedOperationQueue();
  private readonly pending = new Set<Promise<unknown>>();
  private shuttingDown = false;

  constructor(
    private readonly state: ChatStatePort,
    private readonly lifecycle: Pick<
      ChatLifecycleService,
      "cleanupTrashResources" | "cleanupTrashArtifacts" | "withPermanentChatRemoval"
    >,
    private readonly conversation: Pick<ChatConversationPort, "checkpointForDeletion" | "interruptChat">,
    private readonly parentLifecycleOperations = new KeyedOperationQueue(),
  ) {}

  list(options: ChatTrashQuery) {
    return listChatTrash(options);
  }

  async getSnapshotHeaderRevision(
    chatId: string,
    options?: TranscriptSnapshotOptions,
  ): Promise<string | null> {
    const details = await loadTrashedChatDetails(chatId);
    if (!details) return null;
    const transcriptMeta = await getChatTranscriptMeta(chatId);
    if (!transcriptMeta) {
      throw new Error(`Chat transcript metadata is unavailable: ${chatId}`);
    }
    const { messages: _messages, logs: _logs, toolCalls: _toolCalls, ...state } = details.chat.state;
    return getTranscriptSnapshotEtag(
      transcriptMeta.revision,
      {
        config: details.chat.config,
        state,
        origin: details.origin,
        isPrivate: details.isPrivate,
        deletedAt: details.deletedAt,
        expiresAt: details.expiresAt,
      },
      options,
    );
  }

  async getSnapshot(
    chatId: string,
    options: TranscriptSnapshotOptions = {},
  ): Promise<TrashedChatSnapshot | null> {
    const details = await loadTrashedChatDetails(chatId);
    if (!details) return null;
    const stored = await chatTranscriptStore.getSnapshot(chatId, options);
    if (!stored) {
      throw new Error(`Chat transcript metadata is unavailable: ${chatId}`);
    }
    const { meta, page } = stored;
    const { messages: _messages, logs: _logs, toolCalls: _toolCalls, ...state } = details.chat.state;
    return {
      config: details.chat.config,
      state,
      transcript: createTranscriptFromStoragePage(page, {
        revision: meta.revision,
        totalEntries: meta.entryCount,
      }, shouldIncludeConversationTranscriptLog),
      origin: details.origin,
      isPrivate: details.isPrivate,
      deletedAt: details.deletedAt,
      expiresAt: details.expiresAt,
    };
  }

  async getToolCall(chatId: string, toolCallId: string): Promise<ToolCallRecord | null> {
    if (!await loadTrashedChat(chatId)) return null;
    return getChatToolCallFromTranscript(chatId, toolCallId);
  }

  async getMessage(chatId: string, messageId: string): Promise<PersistedMessage | null> {
    if (!await loadTrashedChat(chatId)) return null;
    return getChatMessageFromTranscript(chatId, messageId);
  }

  async getHtmlRender(chatId: string, artifactId: string): Promise<string | null> {
    if (!await loadTrashedChat(chatId)) return null;
    return readHtmlRender(chatId, artifactId);
  }

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async drain(): Promise<void> {
    this.beginShutdown();
    await Promise.allSettled(this.pending);
  }

  // Track admission before the workspace lock, not just the per-chat queue behind it.
  private async track<T>(operation: () => Promise<T>): Promise<T> {
    if (this.shuttingDown) throw new HarnessError("harness_transport_closed", "Chat Trash is shutting down.");
    const pending = operation();
    this.pending.add(pending);
    try {
      return await pending;
    } finally {
      this.pending.delete(pending);
    }
  }

  move(chatId: string): Promise<void> {
    const moved = Promise.withResolvers<void>();
    const operation = this.run(chatId, async () => {
      await this.parentLifecycleOperations.run(chatId, async () => {
        if (await loadTrashedChat(chatId)) return;
        const chat = await this.state.getChatSummary(chatId);
        if (!chat || !isStandaloneChat(chat)) throw this.notFound();
        const owner = requireExecutionOwnerUser();
        if (chat.state.harness?.providerLimit?.continuation) {
          await this.state.mutateMetadata(chatId, (current) => ({
            ...current.state,
            harness: {
              ...current.state.harness,
              providerLimit: current.state.harness?.providerLimit
                ? { ...current.state.harness.providerLimit, continuation: undefined } : undefined,
            },
          }));
        }
        if (hasRemoteChatContinuity(chat)) await this.conversation.interruptChat(chatId);
        const descendants = await listDescendantChats(chatId);
        const trashed = await this.conversation.checkpointForDeletion(chatId, markChatTrashed);
        if (!trashed?.config.deletedAt) throw this.notFound();
        const deletedAt = trashed.config.deletedAt;
        this.state.emitChatDeleted(chat, createTimestamp());
        this.changed(chatId, chat.config.workspaceId);
        const parentCleanup = runWithExecutionOwner(owner, () => this.disconnectTrashedChat(trashed));
        const children: Chat[] = [];
        const failures: unknown[] = [];
        for (const descendant of descendants) {
          const childId = descendant.config.id;
          if (hasRemoteChatContinuity(descendant)) {
            try {
              await this.conversation.interruptChat(childId, "Parent chat moved to Trash");
            } catch (error) {
              log.warn("Failed to interrupt subagent chat while moving parent to Trash", {
                parentChatId: chatId,
                childId,
                error: String(error),
              });
            }
          }
          try {
            const trashedChild = await this.conversation.checkpointForDeletion(
              childId,
              (id, checkpoint) => markChatTrashed(id, checkpoint, { allowSubagent: true, deletedAt }),
            );
            if (!trashedChild) throw this.notFound();
            children.push(trashedChild);
            this.state.emitChatDeleted(descendant, createTimestamp());
          } catch (error) {
            failures.push(error);
            log.warn("Failed to persist Trash fence for subagent chat", {
              parentChatId: chatId,
              childId,
              error: String(error),
            });
          }
        }
        // Acknowledge the durable move now. The queue owns cleanup until the old
        // sessions disconnect, so restore, purge and server shutdown wait for it.
        if (failures.length) {
          moved.reject(new AggregateError(failures, "Failed to move dependent chats to Trash."));
        } else {
          log.info("Chat moved to Trash", { chatId });
          moved.resolve();
        }
        await Promise.all([
          parentCleanup,
          runWithExecutionOwner(owner, () => runWithConcurrency(children, TRASH_CLEANUP_CONCURRENCY,
            (child) => this.disconnectTrashedChat(child))),
        ]);
      });
    }, withWorkspaceTrashMove);
    void operation.then(moved.resolve, moved.reject);
    return moved.promise;
  }

  private async disconnectTrashedChat(chat: Chat): Promise<void> {
    const chatId = chat.config.id;
    try {
      const complete = await this.lifecycle.cleanupTrashResources(chat, { preserveWorktree: true });
      if (!complete) log.warn("Chat is in Trash with incomplete external cleanup", { chatId });
    } catch (error) {
      log.warn("Chat is in Trash with incomplete runtime cleanup", { chatId, error: String(error) });
    }
  }

  async restore(chatId: string): Promise<void> {
    await this.run(chatId, async () => {
      await this.parentLifecycleOperations.run(chatId, async () => {
        const chat = await loadTrashedChat(chatId);
        if (!chat?.config.deletedAt) throw this.notFound();
        const deletedAt = chat.config.deletedAt;
        if (chat.config.workspaceId && !await this.state.getWorkspace(chat.config.workspaceId)) {
          throw this.notFound();
        }
        const complete = await this.lifecycle.cleanupTrashResources(chat, { preserveWorktree: true });
        if (!complete) throw new DomainError("trash_cleanup_failed", "The chat could not be safely disconnected. Try restoring it again.");
        const descendants = await listDescendantChats(chatId, { trashedAt: deletedAt });
        const topDownDescendants = [...descendants].reverse();
        const orphanedIds = new Set<string>();
        const orphanedDescendants: typeof descendants = [];
        const restorableDescendants: typeof descendants = [];
        for (const descendant of topDownDescendants) {
          const parentOrphaned = Boolean(descendant.config.parentChatId && orphanedIds.has(descendant.config.parentChatId));
          const missingWorkspace = Boolean(descendant.config.workspaceId && !await this.state.getWorkspace(descendant.config.workspaceId));
          if (parentOrphaned || missingWorkspace) {
            orphanedIds.add(descendant.config.id);
            orphanedDescendants.push(descendant);
          } else {
            restorableDescendants.push(descendant);
          }
        }
        for (const descendant of restorableDescendants) {
          const childComplete = await this.lifecycle.cleanupTrashResources(descendant, { preserveWorktree: true });
          if (!childComplete) {
            throw new DomainError(
              "trash_cleanup_failed",
              "A subagent chat could not be safely disconnected. Try restoring the chat again.",
            );
          }
        }
        for (const descendant of [...orphanedDescendants].reverse()) {
          await deleteTrashedChat(descendant.config.id, deletedAt, { allowSubagent: true });
        }
        if (!await restoreTrashedChat(chatId, deletedAt)) throw this.notFound();
        this.changed(chatId, chat.config.workspaceId);
        this.state.emitChatUpdated({ ...chat, config: { ...chat.config, deletedAt: undefined } });
        for (const descendant of restorableDescendants) {
          const childId = descendant.config.id;
          if (await restoreTrashedChat(childId, deletedAt, { allowSubagent: true })) {
            this.state.emitChatUpdated({ ...descendant, config: { ...descendant.config, deletedAt: undefined } });
          }
        }
        log.info("Chat restored from Trash", { chatId });
      });
    });
  }

  purge(chatId: string, options: {
    deletedAt?: string; bestEffort?: boolean;
  } = {}): Promise<boolean> {
    return this.track(async () => {
      const outcome = await this.purgeChat(chatId, options);
      if (outcome.deleted) this.changed(chatId, outcome.workspaceId);
      return outcome.deleted;
    });
  }

  private async purgeChat(chatId: string, options: {
    deletedAt?: string; bestEffort?: boolean;
  } = {}): Promise<{ deleted: boolean; workspaceId?: string }> {
    return await this.operations.run(chatId, async () => {
      return await this.parentLifecycleOperations.run(chatId, async () => {
        const chat = await loadTrashedChat(chatId);
        const deletedAt = chat?.config.deletedAt;
        if (!chat || !deletedAt || (options.deletedAt && deletedAt !== options.deletedAt)) {
          return { deleted: false };
        }
        const descendants = await listDescendantChats(chatId, { includeTrashed: true });
        return await this.lifecycle.withPermanentChatRemoval([...descendants, chat], async () => {
          for (const descendant of descendants) {
            const childId = descendant.config.id;
            let childComplete = false;
            try {
              childComplete = await this.lifecycle.cleanupTrashResources(descendant, { preserveWorktree: true });
              if (childComplete) {
                const latestChild = await loadTrashedChat(childId, { allowSubagent: true })
                  ?? await this.state.getChatSummary(childId);
                if (latestChild) {
                  childComplete = await this.lifecycle.cleanupTrashArtifacts(latestChild);
                }
              }
            } catch (error) {
              log.warn("Trashed subagent child external cleanup failed", { parentChatId: chatId, childId, error: String(error) });
            }
            if (!childComplete && (!options.bestEffort || descendant.state.worktree?.group && descendant.config.useWorktree)) {
              throw new DomainError("trash_cleanup_failed", "The chat remains in Trash because external cleanup of a subagent chat failed. Try again when its host is available.");
            }
            if (!childComplete) {
              log.warn("Permanently deleting trashed subagent child with incomplete external cleanup", { parentChatId: chatId, childId });
            }
            // A failed child Trash fence must not let the parent's cascade drop its history.
            const childDeletedAt = descendant.config.deletedAt
              ?? (await markChatTrashed(childId, undefined, { allowSubagent: true, deletedAt }))?.config.deletedAt;
            if (!childDeletedAt || !await deleteTrashedChat(childId, childDeletedAt, { allowSubagent: true })) {
              throw new PersistenceError("persistence_failed", "Could not retain a subagent chat. Try deleting again.");
            }
          }
          let complete = false;
          try {
            complete = await this.lifecycle.cleanupTrashResources(chat, { preserveWorktree: true });
            if (complete) {
              const latest = await loadTrashedChat(chatId);
              if (!latest) return { deleted: false };
              complete = await this.lifecycle.cleanupTrashArtifacts(latest);
            }
          } catch (error) {
            log.warn("Trashed chat external cleanup failed", { chatId, error: String(error) });
          }
          if (!complete && (!options.bestEffort || chat.state.worktree?.group && chat.config.useWorktree)) {
            throw new DomainError("trash_cleanup_failed", "The chat remains in Trash because external cleanup failed. Try again when its host is available.");
          }
          if (!complete) log.warn("Permanently deleting trashed chat with incomplete external cleanup", { chatId });
          const deleted = await deleteTrashedChat(chatId, deletedAt);
          return { deleted, workspaceId: chat.config.workspaceId };
        });
      });
    });
  }

  empty(options: EmptyTrashOptions = {}): Promise<ChatTrashResult> {
    return this.track(() => this.emptyTrash(options));
  }

  private async emptyTrash(options: EmptyTrashOptions): Promise<ChatTrashResult> {
    const cutoff = options.cutoff ?? createTimestamp();
    const result: ChatTrashResult = { deletedCount: 0, failedCount: 0, failures: [] };
    let retentionFailure: PersistenceError | undefined;
    const changedWorkspaces = new Map<string, { chatId: string; workspaceId?: string }>();
    let after: Awaited<ReturnType<typeof listTrashCleanupCandidates>>[number] | undefined;
    const processCandidate = async (candidate: NonNullable<typeof after>) => {
      try {
        const outcome = await this.purgeChat(candidate.id, { ...options, deletedAt: candidate.deletedAt });
        if (outcome.deleted) {
          result.deletedCount++;
          const key = outcome.workspaceId ?? "";
          if (!changedWorkspaces.has(key)) {
            changedWorkspaces.set(key, { chatId: candidate.id, workspaceId: outcome.workspaceId });
          }
        }
      } catch (error) {
        if (options.workspaceId && isPersistenceError(error)) retentionFailure = error;
        result.failedCount++;
        log.warn("Failed to permanently delete trashed chat", { chatId: candidate.id, error: String(error) });
        if (result.failures.length < 100) result.failures.push({
          chatId: candidate.id, message: "The chat could not be permanently deleted; it remains in Trash.",
        });
      }
    };
    try {
      for (;;) {
        const candidates = await listTrashCleanupCandidates({ cutoff, after, workspaceId: options.workspaceId });
        if (!candidates.length) {
          // A workspace cascade must not discard a source that failed to copy.
          if (retentionFailure) throw retentionFailure;
          return result;
        }
        // Dependents (ownsGroup === 0) must finish before repository group owners (ownsGroup === 1).
        const nonOwners = candidates.filter((candidate) => candidate.ownsGroup === 0);
        const owners = candidates.filter((candidate) => candidate.ownsGroup !== 0);
        await runWithConcurrency(nonOwners, TRASH_CLEANUP_CONCURRENCY, processCandidate);
        await runWithConcurrency(owners, TRASH_CLEANUP_CONCURRENCY, processCandidate);
        after = candidates.at(-1)!;
      }
    } finally {
      for (const entry of changedWorkspaces.values()) {
        this.changed(entry.chatId, entry.workspaceId);
      }
    }
  }

  async expire(): Promise<void> {
    const result = await this.empty({ cutoff: new Date(Date.now() - CHAT_TRASH_RETENTION_MS).toISOString() });
    if (result.deletedCount) log.info("Expired chats removed from Trash", { deletedCount: result.deletedCount });
  }

  async runLiveOperation<T>(chatId: string, operation: () => Promise<T>): Promise<T> {
    const chat = await this.state.getChatSummary(chatId);
    if (!chat || !isStandaloneChat(chat)) return await operation();
    return await this.run(chatId, async () => {
      if (!await this.state.getChatSummary(chatId)) throw this.notFound();
      return await operation();
    });
  }

  private run<T>(chatId: string, operation: () => Promise<T>, lock = withWorkspaceExecutionLock): Promise<T> {
    return this.track(async () => {
      const chat = await this.state.getChatSummary(chatId) ?? await loadTrashedChat(chatId);
      const run = () => this.operations.run(chatId, operation);
      return chat?.config.workspaceId ? await lock(chat.config.workspaceId, run) : await run();
    });
  }

  private changed(chatId: string, workspaceId?: string): void {
    this.state.emit({ type: "chat.trash.changed", chatId, workspaceId, timestamp: createTimestamp() });
  }

  private notFound(): DomainError {
    return new DomainError("trashed_chat_not_found", "Chat not found in Trash");
  }
}
