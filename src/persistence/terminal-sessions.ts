/**
 * Workspace terminal session persistence layer.
 */

import type { TerminalSession } from "@/shared";
import { getSqlConnection } from "./database";
import type { SqlExecutor, SqlParameter } from "./sql-connection";
import { createLogger } from "@pablozaiden/webapp/server";
import { filterWorkspacePersistenceRows, requireResourcePersistenceUserId, workspacePersistenceParameters } from "./ownership";
import { recordWorkspaceResourceCreation } from "./collaboration-creation";
import { getWorkspaceAccessAuthority } from "../context/user-context";
import {
  EXECUTION_HOST_JOIN_COLUMNS,
  executionHostBindingFromRow,
  resolveExecutionHostBindingId,
} from "./execution-hosts";

const log = createLogger("persistence:terminal-sessions");

export async function resetTerminalConnections(): Promise<number> {
  const result = await getSqlConnection().run(
    `UPDATE terminal_sessions SET status = 'disconnected'
     WHERE user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $3) AND status IN ('connected', 'connecting')
       AND NOT EXISTS (
         SELECT 1 FROM execution_hosts
         WHERE execution_hosts.id = terminal_sessions.execution_host_id
           AND execution_hosts.user_id = terminal_sessions.user_id AND execution_hosts.kind = 'mesh'
       )`,
    [await requireResourcePersistenceUserId("terminal"), ...workspacePersistenceParameters()],
  );
  return result.changes;
}

const ALLOWED_TERMINAL_SESSION_COLUMNS = new Set([
  "id",
  "user_id",
  "name",
  "workspace_id",
  "collaboration_principal_id",
  "directory",
  "workspace_execution_target_revision",
  "created_at",
  "updated_at",
  "is_private",
  "status",
  "last_connected_at",
  "error_message",
  "execution_host_id",
  "execution_host_revision",
]);

const TERMINAL_SESSION_SELECT = `
  SELECT terminal_session.*, ${EXECUTION_HOST_JOIN_COLUMNS}
  FROM terminal_sessions terminal_session
  LEFT JOIN execution_hosts execution_host
    ON execution_host.id = terminal_session.execution_host_id
    AND execution_host.user_id = terminal_session.user_id
`;

function validateColumnNames(columns: string[]): void {
  for (const column of columns) {
    if (!ALLOWED_TERMINAL_SESSION_COLUMNS.has(column)) {
      throw new Error(`Invalid terminal session column name: ${column}`);
    }
  }
}

async function terminalSessionToRow(session: TerminalSession, db: SqlExecutor): Promise<Record<string, SqlParameter>> {
  const userId = await requireResourcePersistenceUserId("terminal", session.config.id, session.config.workspaceId ?? null, db);
  const existing = await db.get<{ collaboration_principal_id: string }>(
    "SELECT collaboration_principal_id FROM terminal_sessions WHERE id = $1 AND user_id = $2", [session.config.id, userId]);
  return {
    id: session.config.id,
    user_id: userId,
    name: session.config.name,
    workspace_id: session.config.workspaceId ?? null,
    collaboration_principal_id: existing?.collaboration_principal_id ?? getWorkspaceAccessAuthority()?.guestId ?? "owner",
    directory: session.config.directory,
    workspace_execution_target_revision:
      session.config.workspaceExecutionTargetRevision ?? null,
    created_at: session.config.createdAt,
    updated_at: session.config.updatedAt,
    is_private: session.config.isPrivate ? 1 : 0,
    status: session.state.status,
    last_connected_at: session.state.lastConnectedAt ?? null,
    error_message: session.state.error ?? null,
    execution_host_id: await resolveExecutionHostBindingId(
      userId,
      session.config.executionHostBinding,
      db,
    ),
    execution_host_revision: session.config.executionHostBinding.revision,
  };
}

function rowToTerminalSession(row: Record<string, unknown>): TerminalSession {
  return {
    config: {
      id: row["id"] as string,
      name: row["name"] as string,
      workspaceId: (row["workspace_id"] as string | null) ?? undefined,
      directory: row["directory"] as string,
      workspaceExecutionTargetRevision:
        (row["workspace_execution_target_revision"] as number | null) ?? undefined,
      executionHostBinding: requireExecutionHostBinding(row),
      createdAt: row["created_at"] as string,
      updatedAt: row["updated_at"] as string,
      isPrivate: row["is_private"] === 1,
    },
    state: {
      status: row["status"] as TerminalSession["state"]["status"],
      lastConnectedAt: (row["last_connected_at"] as string | null) ?? undefined,
      error: (row["error_message"] as string | null) ?? undefined,
    },
  };
}

function requireExecutionHostBinding(
  row: Record<string, unknown>,
): TerminalSession["config"]["executionHostBinding"] {
  const binding = executionHostBindingFromRow(row);
  if (!binding) {
    throw new Error(`Terminal session ${String(row["id"])} has no execution-host binding`);
  }
  return binding;
}

export async function saveTerminalSession(session: TerminalSession): Promise<void> {
  await getSqlConnection().transaction(async (db) => {
    const row = await terminalSessionToRow(session, db);
    const columns = Object.keys(row);
    validateColumnNames(columns);
    const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");
    const updateClause = columns.filter((column) => column !== "id")
      .map((column) => `${column} = excluded.${column}`).join(", ");
    const exists = await db.get("SELECT 1 FROM terminal_sessions WHERE id = $1", [session.config.id]);
    await db.run(
      `INSERT INTO terminal_sessions (${columns.join(", ")}) VALUES (${placeholders})
       ON CONFLICT(id) DO UPDATE SET ${updateClause}
       WHERE terminal_sessions.user_id = excluded.user_id`,
      Object.values(row),
    );
    if (!exists) await recordWorkspaceResourceCreation({ kind: "terminal", id: session.config.id,
      ownerUserId: String(row["user_id"]), workspaceId: session.config.workspaceId }, db);
  });
  log.debug("Saved terminal session", {
    id: session.config.id,
    workspaceId: session.config.workspaceId,
    status: session.state.status,
  });
}

export async function getTerminalSession(id: string): Promise<TerminalSession | null> {
  const row = await getSqlConnection().get<Record<string, unknown>>(
    `${TERMINAL_SESSION_SELECT}
     WHERE terminal_session.id = $1 AND terminal_session.user_id = $2`,
    [id, await requireResourcePersistenceUserId("terminal", id)],
  );
  return row ? rowToTerminalSession(row) : null;
}

export async function listTerminalSessions(): Promise<TerminalSession[]> {
  const rows = await getSqlConnection().all<Record<string, unknown>>(
    `${TERMINAL_SESSION_SELECT}
     WHERE terminal_session.user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR terminal_session.workspace_id = $3)
     ORDER BY terminal_session.created_at DESC`,
    [await requireResourcePersistenceUserId("terminal"), ...workspacePersistenceParameters()],
  );
  return (await filterWorkspacePersistenceRows(rows, "terminal")).map(rowToTerminalSession);
}

export async function listTerminalSessionsByWorkspace(workspaceId: string): Promise<TerminalSession[]> {
  const rows = await getSqlConnection().all<Record<string, unknown>>(
    `${TERMINAL_SESSION_SELECT}
     WHERE terminal_session.workspace_id = $1 AND terminal_session.user_id = $2
     ORDER BY terminal_session.created_at DESC`,
    [workspaceId, await requireResourcePersistenceUserId("terminal", undefined, workspaceId)],
  );
  return (await filterWorkspacePersistenceRows(rows, "terminal")).map(rowToTerminalSession);
}

export async function countTerminalSessionsByWorkspace(workspaceId: string): Promise<number> {
  const row = await getSqlConnection().get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM terminal_sessions WHERE workspace_id = $1 AND user_id = $2",
    [workspaceId, await requireResourcePersistenceUserId("terminal", undefined, workspaceId)],
  );
  return row?.count ?? 0;
}

export async function deleteTerminalSession(id: string): Promise<boolean> {
  return getSqlConnection().transaction(async (db) => {
    const userId = await requireResourcePersistenceUserId("terminal", id, undefined, db);
    const result = await db.run("DELETE FROM terminal_sessions WHERE id = $1 AND user_id = $2", [id, userId]);
    return result.changes > 0;
  });
}
