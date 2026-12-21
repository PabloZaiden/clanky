/**
 * Partial update operations for chats persistence.
 */

import type { Chat, ChatConfig, ChatState, ChatStatus, TranscriptChangeSet } from "@/shared";
import { createLogger } from "@pablozaiden/webapp/server";
import { getSqlConnection } from "../database";
import { chatStateToRow, chatToRow, rowToChat, validateChatColumnNames } from "./helpers";
import type { PersistedChatStateField } from "./helpers";
import { requireResourcePersistenceUserId } from "../ownership";
import { syncChatTranscriptEntriesInTransaction } from "./transcript";
import { chatTranscriptStore } from "../transcripts/chat-store";
import { chatMetadataColumns } from "./crud";
import { beginChatMetadataWrite, invalidateChatMetadata } from "./metadata-cache";
import { parseStoredHarnessState } from "../harness-binding";
import { revertClaimedAttachmentBlobsInTransaction } from "../attachment-blobs";

const log = createLogger("persistence:chats");
const STREAM_STATE_FIELDS = new Set<PersistedChatStateField>(["lastActivityAt"]);

export interface UpdateChatStateOptions {
  preserveQueuedMessages?: boolean;
  preserveHarnessState?: boolean;
  previousState?: ChatState;
  transcriptChanges?: TranscriptChangeSet;
  expectedStatus?: ChatStatus;
  statusChangedAt?: string | null;
  revertAttachmentBlobs?: {
    blobIds: readonly string[];
    expiresAt: string;
  };
}

interface PersistedChatState {
  chat: Chat;
  previousStatus: ChatStatus;
}

/**
 * Persist a live stream mutation without rebuilding the full chat row.
 *
 * Tool events already have the current transcript in memory and only own
 * last_activity_at in the chat metadata. Keeping this path separate prevents
 * a stream event from overwriting metadata changed by another operation.
 */
export async function updateChatStreamState(
  chatId: string,
  lastActivityAt: string | undefined,
  options: Pick<UpdateChatStateOptions, "transcriptChanges" | "expectedStatus"> = {},
): Promise<PersistedChatState | null> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const commitCache = beginChatMetadataWrite(db, userId, chatId);
  const statusCondition = options.expectedStatus === undefined ? "" : " AND status = $4";
  const updateSql = `
    UPDATE chats
    SET last_activity_at = $1, state_revision = state_revision + 1
    WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL${statusCondition}
    RETURNING status, state_revision
  `;
  const selectSql = `SELECT ${chatMetadataColumns(db)} FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`;

  const saved = await db.transaction(async (tx) => {
    const values: (string | null)[] = [lastActivityAt ?? null, chatId, userId];
    if (options.expectedStatus !== undefined) {
      values.push(options.expectedStatus);
    }
    const result = await tx.get<{ status: ChatStatus; state_revision: number }>(updateSql, values);
    if (!result) return null;

    if (options.transcriptChanges) {
      await chatTranscriptStore.applyChangeSetInTransaction(
        tx,
        chatId,
        userId,
        options.transcriptChanges,
      );
    }
    return {
      chat: rowToChat((await tx.get<Record<string, unknown>>(selectSql, [chatId, userId]))!),
      previousStatus: result.status,
      previousRevision: result.state_revision - 1,
    };
  });
  if (saved) commitCache(saved.chat, saved.previousRevision, STREAM_STATE_FIELDS);
  return saved;
}

export async function updateChatState(chatId: string, state: ChatState, options: UpdateChatStateOptions = {}): Promise<PersistedChatState | null> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const writesHarness = !options.preserveHarnessState
    && (!options.previousState || state.harness !== options.previousState.harness);
  const mergeHarness = writesHarness && Boolean(state.harness && options.previousState);
  const needsCurrentState = state.status !== options.previousState?.status || mergeHarness;
  const commitCache = beginChatMetadataWrite(db, userId, chatId);
  const selectSql = `SELECT ${chatMetadataColumns(db)} FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`;
  const saved = await db.transaction(async (tx) => {
    const row = needsCurrentState ? await tx.get<{ status: ChatStatus; harness_state_json?: string | null }>(
      `SELECT status${mergeHarness ? ", harness_state_json" : ""} FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [chatId, userId],
    ) : undefined;
    if (needsCurrentState && !row) return null;
    if (row && options.expectedStatus !== undefined && row.status !== options.expectedStatus) return null;
    let nextState = state;
    if (mergeHarness && state.harness && options.previousState) {
      const previousHarness = parseStoredHarnessState(row!.harness_state_json, chatId);
      nextState = {
        ...state,
        harness: {
          ...state.harness,
          lastFailure: state.harness.lastFailure === options.previousState.harness?.lastFailure ? previousHarness?.lastFailure : state.harness.lastFailure,
          providerLimit: state.harness.providerLimit === options.previousState.harness?.providerLimit ? previousHarness?.providerLimit : state.harness.providerLimit,
          deferredTurn: state.harness.deferredTurn === options.previousState.harness?.deferredTurn ? previousHarness?.deferredTurn : state.harness.deferredTurn,
          activity: state.harness.activity === options.previousState.harness?.activity ? previousHarness?.activity : state.harness.activity,
          cleanup: state.harness.cleanup === options.previousState.harness?.cleanup ? previousHarness?.cleanup : state.harness.cleanup,
          capabilities: state.harness.capabilities === options.previousState.harness?.capabilities ? previousHarness?.capabilities : state.harness.capabilities,
          gitSafety: state.harness.gitSafety === options.previousState.harness?.gitSafety ? previousHarness?.gitSafety : state.harness.gitSafety,
          gitOutcome: state.harness.gitOutcome === options.previousState.harness?.gitOutcome ? previousHarness?.gitOutcome : state.harness.gitOutcome,
          inputs: state.harness.inputs === options.previousState.harness?.inputs ? previousHarness?.inputs : state.harness.inputs,
          historyRecoveryCleanup: state.harness.historyRecoveryCleanup === options.previousState.harness?.historyRecoveryCleanup ? previousHarness?.historyRecoveryCleanup : state.harness.historyRecoveryCleanup,
          questions: state.harness.questions === options.previousState.harness?.questions ? previousHarness?.questions : state.harness.questions,
          integrity: previousHarness?.integrity ?? state.harness.integrity,
        },
      };
    }
    const write = chatStateToRow(nextState, options);
    const columns = Object.keys(write.row);
    validateChatColumnNames(columns);
    const assignments = columns.map((column, index) => `${column} = $${index + 1}`);
    const values = Object.values(write.row);
    if (typeof options.statusChangedAt === "string") {
      const timestamp = new Date(options.statusChangedAt).toISOString();
      assignments.push(`last_status_changed_at = CASE WHEN COALESCE(last_status_changed_at, '') < $${values.length + 1} THEN $${values.length + 1} ELSE last_status_changed_at END`);
      values.push(timestamp);
    } else if (options.statusChangedAt === undefined && write.fields.has("status")) {
      assignments.push(`last_status_changed_at = CASE WHEN status <> $${values.length + 1} THEN $${values.length + 2} ELSE last_status_changed_at END`);
      values.push(nextState.status, new Date().toISOString());
    }
    assignments.push("state_revision = state_revision + 1");
    const setClause = assignments.join(", ");
    const id = values.length + 1;
    values.push(chatId, userId);
    const statusCondition = options.expectedStatus === undefined ? "" : ` AND status = $${values.length + 1}`;
    if (options.expectedStatus !== undefined) {
      values.push(options.expectedStatus);
    }

    const result = await tx.get<{ status: ChatStatus; state_revision: number }>(
      `UPDATE chats SET ${setClause} WHERE id = $${id} AND user_id = $${id + 1} AND deleted_at IS NULL${statusCondition} RETURNING status, state_revision`,
      values,
    );
    if (!result) return null;
    if (options.transcriptChanges) {
      await chatTranscriptStore.applyChangeSetInTransaction(
        tx,
        chatId,
        userId,
        options.transcriptChanges,
      );
    } else {
      const previousState = options.previousState ?? {
        ...state, ...await chatTranscriptStore.hydrateForUser(chatId, userId, tx),
      };
      await syncChatTranscriptEntriesInTransaction(tx, chatId, previousState, state);
    }
    if (options.revertAttachmentBlobs && options.revertAttachmentBlobs.blobIds.length > 0) {
      await revertClaimedAttachmentBlobsInTransaction(tx, {
        userId,
        ownerKind: "chat",
        ownerId: chatId,
        blobIds: options.revertAttachmentBlobs.blobIds,
        expiresAt: options.revertAttachmentBlobs.expiresAt,
      });
    }
    log.debug("Chat state updated", { chatId, status: state.status });
    return {
      chat: rowToChat((await tx.get<Record<string, unknown>>(selectSql, [chatId, userId]))!),
      previousStatus: row?.status ?? result.status,
      previousRevision: result.state_revision - 1,
      fields: write.fields,
    };
  });
  if (saved) commitCache(saved.chat, saved.previousRevision, saved.fields);
  return saved;
}

export async function updateChatConfig(
  chatId: string,
  config: ChatConfig,
  options: { expectedName?: string } = {},
): Promise<boolean> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId, config.workspaceId ?? null);
  const commitCache = beginChatMetadataWrite(db, userId, chatId);
  const selectSql = `SELECT ${chatMetadataColumns(db)} FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`;

  const saved = await db.transaction(async (tx) => {
    const row = await tx.get<Record<string, unknown>>(selectSql, [chatId, userId]);
    if (!row) {
      return null;
    }

    const chat = rowToChat(row);
    config.creator = chat.config.creator;
    config.startWithPlan = chat.config.startWithPlan;
    config.planningKickoffMessageId = chat.config.planningKickoffMessageId;
    chat.config = config;
    const newRow = await chatToRow(chat, tx);
    const columns = Object.keys(newRow).filter((column) => column !== "id" && column !== "state_revision");
    validateChatColumnNames(columns);
    const setClause = [...columns.map((column, index) => `${column} = $${index + 1}`), "state_revision = state_revision + 1"].join(", ");
    const values = columns.map((column) => newRow[column as keyof typeof newRow]) as (string | number | null | Uint8Array)[];
    values.push(chatId, userId);
    const nameCondition = options.expectedName === undefined ? "" : ` AND name = $${values.length + 1}`;
    if (options.expectedName !== undefined) {
      values.push(options.expectedName);
    }

    const result = await tx.run(`UPDATE chats SET ${setClause} WHERE id = $${columns.length + 1}
      AND user_id = $${columns.length + 2} AND deleted_at IS NULL${nameCondition}`, values);
    if (result.changes === 0) {
      log.debug("Chat config update did not modify a row", {
        chatId,
        expectedNameGuarded: options.expectedName !== undefined,
      });
      return null;
    }
    log.debug("Chat config updated", { chatId, name: config.name });
    return rowToChat((await tx.get<Record<string, unknown>>(selectSql, [chatId, userId]))!);
  });
  if (saved) commitCache(saved);
  return saved !== null;
}

export async function claimChatPlanningKickoff(chatId: string, messageId: string): Promise<boolean> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const result = await db.run(`
    UPDATE chats
    SET planning_kickoff_message_id = $1, state_revision = state_revision + 1
    WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL
      AND start_with_plan = 1 AND planning_kickoff_message_id IS NULL
  `, [messageId, chatId, userId]);
  if (result.changes > 0) invalidateChatMetadata(db, userId, chatId);
  return result.changes > 0;
}
