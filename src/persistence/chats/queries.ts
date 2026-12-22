/**
 * Specialized query operations for chats persistence.
 */

import {
  isAutomationRunActiveStatus,
  isChatActiveForWorkerUpdate,
  type AutomationRunStatus,
  type Chat,
  type ChatStatus,
} from "@/shared";
import { createLogger } from "@pablozaiden/webapp/server";
import { getSqlConnection } from "../database";
import type { SqlExecutor } from "../sql-connection";
import { rowToChat } from "./helpers";
import { chatMetadataColumns } from "./crud";
import { requireResourcePersistenceUserId, workspacePersistenceParameters } from "../ownership";
import { chatTranscriptStore } from "../transcripts/chat-store";
import { parseStoredHarnessState } from "../harness-binding";
import { closeOpenQuestions } from "@/shared/harness-questions";
import { projectQuestionMessages } from "@/shared/question-transcript";
import { createTranscriptChangeSet } from "@/shared/chat-transcript";
import { invalidateChatMetadataForUser } from "./metadata-cache";

const log = createLogger("persistence:chats");
const STALE_CHAT_RESET_MESSAGE = "Forcefully stopped by connection reset";
const retainedRemote = (db: SqlExecutor) => db.dialect === "sqlite" ? `
  COALESCE(json_extract(CASE WHEN json_valid(harness_state_json) THEN harness_state_json END, '$.capabilities.remoteContinuity'), 0) = 1
  AND COALESCE(json_extract(CASE WHEN json_valid(session_binding_json) THEN session_binding_json END, '$.executionHost.host.kind'), '') = 'mesh'`
  : `COALESCE((CASE WHEN pg_input_is_valid(harness_state_json, 'jsonb') THEN CAST(harness_state_json AS jsonb) END)
      #> '{capabilities,remoteContinuity}' IN ('true'::jsonb, '1'::jsonb), FALSE)
     AND COALESCE((CASE WHEN pg_input_is_valid(session_binding_json, 'jsonb') THEN CAST(session_binding_json AS jsonb) END)
      #>> '{executionHost,host,kind}', '') = 'mesh'`;

const ACTIVE_CHAT_STATUSES: ChatStatus[] = [
  "idle",
  "starting",
  "streaming",
  "waiting",
  "interrupting",
  "reconnecting",
];

const STALE_CHAT_STATUSES: ChatStatus[] = [
  "starting",
  "streaming",
  "waiting",
  "interrupting",
  "reconnecting",
];

export async function listRecoverableChats(): Promise<Chat[]> {
  const db = getSqlConnection();
  const rows = await db.all<Record<string, unknown>>(`
    SELECT ${chatMetadataColumns(db)} FROM chats
    WHERE user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $3)
      AND scope IN ('workspace', 'subagent') AND deleted_at IS NULL AND status <> 'idle'
    ORDER BY updated_at DESC
  `, [await requireResourcePersistenceUserId("chat"), ...workspacePersistenceParameters()]);
  return rows.map(rowToChat);
}

export async function listPendingRemoteInterruptions(): Promise<Chat[]> {
  const db = getSqlConnection();
  const rows = await db.all<Record<string, unknown>>(`
    SELECT ${chatMetadataColumns(db)} FROM chats
    WHERE user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $3) AND deleted_at IS NULL
      AND interrupt_requested = 1 AND ${retainedRemote(db)}
  `, [await requireResourcePersistenceUserId("chat"), ...workspacePersistenceParameters()]);
  return rows.map(rowToChat);
}

export async function listActiveChatsByMeshWorkerForUser(
  userId: string,
  hasActiveObservation?: (chatId: string) => boolean,
): Promise<Map<string, Chat[]>> {
  const db = getSqlConnection();
  const rows = await db.all<Record<string, unknown>>(`
    SELECT ${chatMetadataColumns(db)},
      (SELECT r.status FROM automation_runs r
       WHERE r.chat_id = chats.id AND r.user_id = chats.user_id
       ORDER BY r.created_at DESC
       LIMIT 1) AS automation_run_status,
      CASE WHEN EXISTS (
        SELECT 1 FROM automations a
        WHERE a.generation_chat_id = chats.id AND a.user_id = chats.user_id
      ) THEN 1 ELSE 0 END AS is_generation_chat
    FROM chats
    WHERE user_id = $1 AND deleted_at IS NULL
    ORDER BY updated_at DESC
  `, [userId]);

  const activeByWorker = new Map<string, Chat[]>();
  for (const row of rows) {
    const chat = rowToChat(row);
    const runStatus = typeof row["automation_run_status"] === "string"
      ? (row["automation_run_status"] as AutomationRunStatus)
      : null;
    const isGenerationChat = Number(row["is_generation_chat"] ?? 0) === 1;
    // RemoteChatRecovery intentionally skips reattaching terminal automation-run chats after a
    // disconnect, so ignore only their stale "reconnecting" status while keeping generation chats
    // and live busy/background work protected.
    const ignoreReconnecting = chat.config.scope === "automation"
      && !isGenerationChat
      && (runStatus === null || !isAutomationRunActiveStatus(runStatus));
    const observed = hasActiveObservation?.(chat.config.id);
    if (!isChatActiveForWorkerUpdate(chat.state, { hasActiveObservation: observed, ignoreReconnecting })) {
      continue;
    }
    const workerNodeIds = new Set<string>();
    const sourceHost = chat.config.source?.kind === "execution_host"
      ? chat.config.source.executionHost.host
      : undefined;
    if (sourceHost?.kind === "mesh") {
      workerNodeIds.add(sourceHost.nodeId);
    }
    const configHost = chat.config.executionHostBinding?.host;
    if (configHost?.kind === "mesh") {
      workerNodeIds.add(configHost.nodeId);
    }
    const sessionHost = chat.state.session?.binding?.executionHost?.host;
    if (sessionHost?.kind === "mesh") {
      workerNodeIds.add(sessionHost.nodeId);
    }
    for (const workerNodeId of workerNodeIds) {
      const existing = activeByWorker.get(workerNodeId);
      if (existing) {
        existing.push(chat);
      } else {
        activeByWorker.set(workerNodeId, [chat]);
      }
    }
  }
  return activeByWorker;
}

export async function getActiveChatByDirectory(directory: string, workspaceId: string): Promise<Chat | null> {
  const placeholders = ACTIVE_CHAT_STATUSES.map((_, index) => `$${index + 4}`).join(", ");
  return getSqlConnection().transaction(async (tx) => {
    const userId = await requireResourcePersistenceUserId("chat", undefined, workspaceId, tx);
    const row = await tx.get<Record<string, unknown>>(`
      SELECT ${chatMetadataColumns(tx)} FROM chats
      WHERE directory = $1 AND workspace_id = $2 AND user_id = $3 AND deleted_at IS NULL AND scope = 'workspace' AND status IN (${placeholders})
      LIMIT 1
    `, [directory, workspaceId, userId, ...ACTIVE_CHAT_STATUSES]);
    if (!row) return null;
    const chat = rowToChat(row);
    const transcript = await chatTranscriptStore.hydrateForUser(chat.config.id, userId, tx);
    return { ...chat, state: { ...chat.state, ...transcript } };
  });
}

export function isStaleChatStatus(status: ChatStatus): boolean {
  return STALE_CHAT_STATUSES.includes(status);
}

async function resetStale(chatId?: string): Promise<number> {
  const now = new Date().toISOString();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const db = getSqlConnection();
  const scope = (offset: number) => `
    user_id = $${offset + 1} AND (CAST($${offset + 2} AS TEXT) IS NULL OR workspace_id = $${offset + 3})
    AND deleted_at IS NULL AND status IN (${STALE_CHAT_STATUSES.map((_, index) => `$${offset + index + 4}`).join(", ")})
    AND NOT (${retainedRemote(db)})
    ${chatId ? `AND id = $${offset + STALE_CHAT_STATUSES.length + 4}` : ""}`;
  const values = [userId, ...workspacePersistenceParameters(), ...STALE_CHAT_STATUSES, ...(chatId ? [chatId] : [])];
  const changed = await db.transaction(async (tx) => {
    const rows = await tx.all<{ id: string; harness_state_json: string | null }>(
      `SELECT id, harness_state_json FROM chats WHERE ${scope(0)}`, values);
    for (const row of rows) {
      const harness = parseStoredHarnessState(row.harness_state_json, row.id);
      if (harness?.questions?.length) {
        const questions = closeOpenQuestions(harness.questions, "expired")!;
        await tx.run("UPDATE chats SET harness_state_json = $1 WHERE id = $2 AND user_id = $3",
          [JSON.stringify({ ...harness, questions }), row.id, userId]);
        if (questions.some((request) => request.transcript)) {
          const transcript = await chatTranscriptStore.hydrateForUser(row.id, userId, tx);
          const updates = projectQuestionMessages(transcript.messages, questions);
          await chatTranscriptStore.applyChangeSetInTransaction(tx, row.id, userId, createTranscriptChangeSet(
            transcript,
            updates.map((message) => ({
              id: message.id, kind: "message", timestamp: message.timestamp, payload: message,
            })),
          ));
        }
      }
    }
    const result = await tx.run(`
    UPDATE chats
    SET status = 'stopped',
        last_status_changed_at = $1,
        state_revision = state_revision + 1,
        error_message = $2,
        error_timestamp = $1,
        completed_at = $1,
        interrupt_requested = 0,
        active_message_id = NULL,
        pending_permission_requests = '[]',
        connection_status = 'disconnected',
        startup_stage = NULL
    WHERE ${scope(2)}
  `, [now, STALE_CHAT_RESET_MESSAGE, ...values]);
    return result.changes;
  });
  invalidateChatMetadataForUser(db, userId, (chat) =>
    (!chatId || chat.config.id === chatId) && isStaleChatStatus(chat.state.status));
  return changed;
}

export async function resetStaleChat(chatId: string): Promise<boolean> {
  const changed = await resetStale(chatId);
  if (changed) log.info("Reset stale chat", { chatId });
  return changed > 0;
}

export async function resetStaleChats(): Promise<number> {
  const resetCount = await resetStale();
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat");
  await db.transaction(async (tx) => {
    await tx.run(`UPDATE chats SET status = 'reconnecting', startup_stage = NULL,
      state_revision = state_revision + 1
      WHERE user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $3) AND deleted_at IS NULL
      AND (status IN ('starting', 'streaming', 'waiting', 'reconnecting')
        OR status = 'idle' AND connection_status IN ('connected', 'connecting'))
      AND ${retainedRemote(db)}`,
    [userId, ...workspacePersistenceParameters()]);
    const rows = await tx.all<{ id: string; harness_state_json: string | null }>(
      "SELECT id, harness_state_json FROM chats WHERE user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $3) AND deleted_at IS NULL",
      [userId, ...workspacePersistenceParameters()]);
    for (const row of rows) {
      const harness = parseStoredHarnessState(row.harness_state_json, row.id);
      if (harness?.activity?.observation !== "available") continue;
      await tx.run(
        "UPDATE chats SET harness_state_json = $1, state_revision = state_revision + 1 WHERE id = $2 AND user_id = $3",
        [JSON.stringify({ ...harness, activity: { observation: "unavailable", reason: "disconnected" } }), row.id, userId],
      );
    }
    await tx.run(
      "UPDATE chats SET connection_status = 'disconnected', state_revision = state_revision + 1 WHERE user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $3) AND deleted_at IS NULL AND connection_status IN ('connected', 'connecting')",
      [userId, ...workspacePersistenceParameters()],
    );
  });
  invalidateChatMetadataForUser(db, userId);
  return resetCount;
}
