/**
 * Resource-fixed transcript adapters over the shared SQL implementation.
 *
 * Callers select the conversation resource at this boundary so SQL remains
 * shared without making resource identifiers part of higher-level contracts.
 */
import type { SqlExecutor } from "../sql-connection";
import type {
  ChatTranscriptStorageEntry,
  PersistedMessage,
  ConversationLogEntry,
  ToolCallRecord,
  TranscriptChangeSet,
  TranscriptSnapshotOptions,
} from "@/shared";
import {
  applyTranscriptChangeSetInTransaction,
  getTranscriptMeta,
  getTranscriptMetaForUser,
  getTranscriptSnapshot,
  getTranscriptMessageForUser,
  getTranscriptToolCall,
  getTranscriptToolCallForUser,
  hydrateTranscriptState,
  hydrateTranscriptStateForUser,
  listTranscriptEntries,
  listTranscriptEntriesAfterForUser,
  listTranscriptEntriesForUser,
  listTranscriptEntriesPage,
  listTranscriptEntriesPageForUser,
  replaceTranscriptEntries,
  replaceTranscriptEntriesForUser,
  replaceTranscriptEntriesForUserInTransaction,
  syncTranscriptEntries,
  syncTranscriptEntriesInTransaction,
} from "./sql-store";
import type {
  TranscriptEntriesPage,
  TranscriptMeta,
  TranscriptResource,
  TranscriptStorageCursor,
  TranscriptStoragePage,
  TranscriptStateLike,
} from "./types";

export interface TranscriptResourceStore {
  readonly resource: TranscriptResource;
  getMetaForUser(resourceId: string, userId: string, db?: SqlExecutor): Promise<TranscriptMeta | null>;
  getMeta(resourceId: string): Promise<TranscriptMeta | null>;
  replaceForUserInTransaction(
    db: SqlExecutor,
    resourceId: string,
    userId: string,
    state: TranscriptStateLike,
    shouldIncludeLog?: (entry: ConversationLogEntry) => boolean,
  ): Promise<void>;
  replaceForUser(
    resourceId: string,
    userId: string,
    state: TranscriptStateLike,
    shouldIncludeLog?: (entry: ConversationLogEntry) => boolean,
  ): Promise<void>;
  replace(
    resourceId: string,
    state: TranscriptStateLike,
    shouldIncludeLog?: (entry: ConversationLogEntry) => boolean,
  ): Promise<void>;
  syncInTransaction(
    db: SqlExecutor,
    resourceId: string,
    userId: string,
    previousState: TranscriptStateLike,
    nextState: TranscriptStateLike,
    shouldIncludeLog?: (entry: ConversationLogEntry) => boolean,
  ): Promise<void>;
  sync(
    resourceId: string,
    previousState: TranscriptStateLike,
    nextState: TranscriptStateLike,
    shouldIncludeLog?: (entry: ConversationLogEntry) => boolean,
  ): Promise<void>;
  applyChangeSetInTransaction(
    db: SqlExecutor,
    resourceId: string,
    userId: string,
    changes: TranscriptChangeSet,
  ): Promise<void>;
  listForUser(
    resourceId: string,
    userId: string,
    includeToolPayload?: boolean,
  ): Promise<ChatTranscriptStorageEntry[]>;
  list(
    resourceId: string,
    includeToolPayload?: boolean,
  ): Promise<ChatTranscriptStorageEntry[]>;
  listPageForUser(
    resourceId: string,
    userId: string,
    options?: TranscriptSnapshotOptions,
  ): Promise<TranscriptEntriesPage>;
  listPage(
    resourceId: string,
    options?: TranscriptSnapshotOptions,
  ): Promise<TranscriptEntriesPage>;
  getSnapshot(resourceId: string, options: TranscriptSnapshotOptions): Promise<{
    meta: TranscriptMeta; page: TranscriptEntriesPage;
  } | null>;
  listEntriesAfterForUser(
    resourceId: string,
    userId: string,
    options: {
      after?: TranscriptStorageCursor;
      limit: number;
      includeToolPayload?: boolean;
      fileAttachmentsOnly?: boolean;
    },
  ): Promise<TranscriptStoragePage>;
  getMessageForUser(
    resourceId: string,
    userId: string,
    messageId: string,
  ): Promise<PersistedMessage | null>;
  getToolCallForUser(
    resourceId: string,
    userId: string,
    toolCallId: string,
  ): Promise<ToolCallRecord | null>;
  getToolCall(resourceId: string, toolCallId: string): Promise<ToolCallRecord | null>;
  hydrateForUser(resourceId: string, userId: string, db?: SqlExecutor): Promise<TranscriptStateLike>;
  hydrate(resourceId: string): Promise<TranscriptStateLike>;
}

export function createTranscriptResourceStore(
  resource: TranscriptResource,
): TranscriptResourceStore {
  return {
    resource,
    getMetaForUser: (resourceId, userId, db) =>
      getTranscriptMetaForUser(resource, resourceId, userId, db),
    getMeta: (resourceId) => getTranscriptMeta(resource, resourceId),
    replaceForUserInTransaction: (
      db,
      resourceId,
      userId,
      state,
      shouldIncludeLog,
    ) => replaceTranscriptEntriesForUserInTransaction(
      db,
      resource,
      resourceId,
      userId,
      state,
      shouldIncludeLog,
    ),
    replaceForUser: (resourceId, userId, state, shouldIncludeLog) =>
      replaceTranscriptEntriesForUser(
        resource,
        resourceId,
        userId,
        state,
        shouldIncludeLog,
      ),
    replace: (resourceId, state, shouldIncludeLog) =>
      replaceTranscriptEntries(resource, resourceId, state, shouldIncludeLog),
    syncInTransaction: (
      db,
      resourceId,
      userId,
      previousState,
      nextState,
      shouldIncludeLog,
    ) => syncTranscriptEntriesInTransaction(
      db,
      resource,
      resourceId,
      userId,
      previousState,
      nextState,
      shouldIncludeLog,
    ),
    sync: (resourceId, previousState, nextState, shouldIncludeLog) =>
      syncTranscriptEntries(
        resource,
        resourceId,
        previousState,
        nextState,
        shouldIncludeLog,
      ),
    applyChangeSetInTransaction: (db, resourceId, userId, changes) =>
      applyTranscriptChangeSetInTransaction(
        db,
        resource,
        resourceId,
        userId,
        changes,
      ),
    listForUser: (resourceId, userId, includeToolPayload) =>
      listTranscriptEntriesForUser(
        resource,
        resourceId,
        userId,
        includeToolPayload,
      ),
    list: (resourceId, includeToolPayload) =>
      listTranscriptEntries(resource, resourceId, includeToolPayload),
    listPageForUser: (resourceId, userId, options) =>
      listTranscriptEntriesPageForUser(
        resource,
        resourceId,
        userId,
        options,
      ),
    listPage: (resourceId, options) =>
      listTranscriptEntriesPage(resource, resourceId, options),
    getSnapshot: (resourceId, options) => getTranscriptSnapshot(resource, resourceId, options),
    listEntriesAfterForUser: (resourceId, userId, options) =>
      listTranscriptEntriesAfterForUser(
        resource,
        resourceId,
        userId,
        options,
      ),
    getMessageForUser: (resourceId, userId, messageId) =>
      getTranscriptMessageForUser(resource, resourceId, userId, messageId),
    getToolCallForUser: (resourceId, userId, toolCallId) =>
      getTranscriptToolCallForUser(
        resource,
        resourceId,
        userId,
        toolCallId,
      ),
    getToolCall: (resourceId, toolCallId) =>
      getTranscriptToolCall(resource, resourceId, toolCallId),
    hydrateForUser: (resourceId, userId, db) =>
      hydrateTranscriptStateForUser(resource, resourceId, userId, db),
    hydrate: (resourceId) => hydrateTranscriptState(resource, resourceId),
  };
}
