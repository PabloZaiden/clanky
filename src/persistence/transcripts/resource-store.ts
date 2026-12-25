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
  hydrateTranscriptStateForUser,
  listTranscriptEntries,
  listTranscriptEntriesAfterForUser,
  listTranscriptEntriesPage,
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
  getMetaForUser(resourceId: string, userId: string, db?: SqlExecutor): Promise<TranscriptMeta | null>;
  getMeta(resourceId: string): Promise<TranscriptMeta | null>;
  replaceForUserInTransaction(
    db: SqlExecutor,
    resourceId: string,
    userId: string,
    state: TranscriptStateLike,
  ): Promise<void>;
  replaceForUser(
    resourceId: string,
    userId: string,
    state: TranscriptStateLike,
  ): Promise<void>;
  replace(
    resourceId: string,
    state: TranscriptStateLike,
  ): Promise<void>;
  syncInTransaction(
    db: SqlExecutor,
    resourceId: string,
    userId: string,
    previousState: TranscriptStateLike,
    nextState: TranscriptStateLike,
  ): Promise<void>;
  sync(
    resourceId: string,
    previousState: TranscriptStateLike,
    nextState: TranscriptStateLike,
  ): Promise<void>;
  applyChangeSetInTransaction(
    db: SqlExecutor,
    resourceId: string,
    userId: string,
    changes: TranscriptChangeSet,
  ): Promise<void>;
  list(
    resourceId: string,
    includeToolPayload?: boolean,
  ): Promise<ChatTranscriptStorageEntry[]>;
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
}

export function createTranscriptResourceStore(
  resource: TranscriptResource,
): TranscriptResourceStore {
  return {
    getMetaForUser: (resourceId, userId, db) =>
      getTranscriptMetaForUser(resource, resourceId, userId, db),
    getMeta: (resourceId) => getTranscriptMeta(resource, resourceId),
    replaceForUserInTransaction: (
      db,
      resourceId,
      userId,
      state,
    ) => replaceTranscriptEntriesForUserInTransaction(
      db,
      resource,
      resourceId,
      userId,
      state,
    ),
    replaceForUser: (resourceId, userId, state) =>
      replaceTranscriptEntriesForUser(resource, resourceId, userId, state),
    replace: (resourceId, state) =>
      replaceTranscriptEntries(resource, resourceId, state),
    syncInTransaction: (
      db,
      resourceId,
      userId,
      previousState,
      nextState,
    ) => syncTranscriptEntriesInTransaction(
      db,
      resource,
      resourceId,
      userId,
      previousState,
      nextState,
    ),
    sync: (resourceId, previousState, nextState) =>
      syncTranscriptEntries(resource, resourceId, previousState, nextState),
    applyChangeSetInTransaction: (db, resourceId, userId, changes) =>
      applyTranscriptChangeSetInTransaction(
        db,
        resource,
        resourceId,
        userId,
        changes,
      ),
    list: (resourceId, includeToolPayload) =>
      listTranscriptEntries(resource, resourceId, includeToolPayload),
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
  };
}
