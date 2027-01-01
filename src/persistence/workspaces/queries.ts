import type { Workspace } from "@/shared/workspace";
import { getSqlExecutor } from "../database";
import type { SqlStatement } from "../sql-connection";
import { createLogger } from "@pablozaiden/webapp/server";
import { rowToWorkspace } from "./helpers";
import { getPersistenceWorkspaceId, requireResourcePersistenceUserId } from "../ownership";
import {
  EXECUTION_HOST_JOIN_COLUMNS,
  PROVISIONING_HOST_JOIN_COLUMNS,
} from "../execution-hosts";

const log = createLogger("persistence:workspaces");

// Correlated per-workspace activity branches keep every source on index seeks.
const WORKSPACE_LAST_USED_UNION = `
  SELECT MAX(
    CASE
      WHEN last_status_changed_at IS NOT NULL
        AND (deleted_at IS NULL OR last_status_changed_at <> deleted_at)
        AND last_status_changed_at > created_at
        THEN last_status_changed_at
      ELSE created_at
    END
  ) AS used_at
  FROM chats
  WHERE user_id = workspace.user_id
    AND source_kind = 'workspace'
    AND scope = 'workspace'
    AND workspace_id = workspace.id

  UNION ALL

  SELECT MAX(
    (
      SELECT MAX(entry.timestamp)
      FROM chat_transcript_entries entry
      WHERE entry.user_id = chat.user_id
        AND entry.chat_id = chat.id
        AND entry.kind = 'message'
        AND entry.message_role = 'user'
    )
  ) AS used_at
  FROM chats chat
  WHERE chat.user_id = workspace.user_id
    AND chat.source_kind = 'workspace'
    AND chat.scope = 'workspace'
    AND chat.workspace_id = workspace.id

  UNION ALL

  SELECT MAX(
    CASE
      WHEN last_status_changed_at IS NOT NULL AND last_status_changed_at > created_at
        THEN last_status_changed_at
      ELSE created_at
    END
  ) AS used_at
  FROM retained_chats
  WHERE user_id = workspace.user_id
    AND source_kind = 'workspace'
    AND scope = 'workspace'
    AND workspace_id = workspace.id

  UNION ALL

  SELECT MAX(
    (
      SELECT MAX(entry.timestamp)
      FROM retained_chat_entries entry
      WHERE entry.user_id = retained.user_id
        AND entry.chat_id = retained.chat_id
        AND entry.subagent_id = ''
    )
  ) AS used_at
  FROM retained_chats retained
  WHERE retained.user_id = workspace.user_id
    AND retained.source_kind = 'workspace'
    AND retained.scope = 'workspace'
    AND retained.workspace_id = workspace.id

  UNION ALL

  SELECT MAX(finished_at) AS used_at
  FROM chat_turn_stats
  WHERE user_id = workspace.user_id
    AND source_kind = 'workspace'
    AND scope = 'workspace'
    AND workspace_id = workspace.id

  UNION ALL

  SELECT MAX(COALESCE(last_connected_at, created_at)) AS used_at
  FROM terminal_sessions
  WHERE user_id = workspace.user_id
    AND workspace_id = workspace.id
`;

const WORKSPACE_SELECT_COLUMNS = `
  workspace.*, ${EXECUTION_HOST_JOIN_COLUMNS},
  ${PROVISIONING_HOST_JOIN_COLUMNS},
  workspace_icon.mime_type AS workspace_icon_mime_type,
  workspace_icon.updated_at AS workspace_icon_updated_at
`;

const WORKSPACE_METADATA_JOINS = `
  LEFT JOIN execution_hosts execution_host
    ON execution_host.id = workspace.execution_host_id
    AND execution_host.user_id = workspace.user_id
  LEFT JOIN execution_hosts provisioning_host
    ON provisioning_host.id = workspace.provisioning_host_id
    AND provisioning_host.user_id = workspace.user_id
  LEFT JOIN workspace_icons workspace_icon
    ON workspace_icon.workspace_id = workspace.id
    AND workspace_icon.user_id = workspace.user_id
`;

export function selectWorkspacesSql(
  whereClause: string,
  orderBy?: { sqlite: string; postgres: string },
): SqlStatement {
  // SQLite evaluates correlated FROM subqueries inside a scalar select; PostgreSQL requires LATERAL.
  return {
    sqlite: `
      SELECT ${WORKSPACE_SELECT_COLUMNS},
        (
          SELECT MAX(used_at)
          FROM (${WORKSPACE_LAST_USED_UNION}) workspace_usage
        ) AS last_used_at
      FROM workspaces workspace
      ${WORKSPACE_METADATA_JOINS}
      ${whereClause}
      ${orderBy?.sqlite ?? ""}
    `,
    postgres: `
      SELECT ${WORKSPACE_SELECT_COLUMNS},
        workspace_last_used.last_used_at AS last_used_at
      FROM workspaces workspace
      ${WORKSPACE_METADATA_JOINS}
      LEFT JOIN LATERAL (
        SELECT MAX(used_at) AS last_used_at
        FROM (${WORKSPACE_LAST_USED_UNION}) workspace_usage
      ) workspace_last_used ON TRUE
      ${whereClause}
      ${orderBy?.postgres ?? ""}
    `,
  };
}

/**
 * List all workspaces sorted by most recent usage first, with alphabetical tie-breaking.
 */
export async function listWorkspaces(): Promise<Workspace[]> {
  log.debug("Listing all workspaces");
  const userId = await requireResourcePersistenceUserId("workspace");
  const scopedWorkspaceId = getPersistenceWorkspaceId();
  const whereClause = scopedWorkspaceId
    ? "WHERE workspace.user_id = $1 AND workspace.id = $2"
    : "WHERE workspace.user_id = $1";
  const params = scopedWorkspaceId ? [userId, scopedWorkspaceId] : [userId];
  const rows = await getSqlExecutor().all<Record<string, unknown>>(
    selectWorkspacesSql(whereClause, {
      sqlite: "ORDER BY CASE WHEN last_used_at IS NULL THEN 1 ELSE 0 END ASC, last_used_at DESC, workspace.name COLLATE NOCASE ASC, workspace.id ASC",
      postgres: 'ORDER BY workspace_last_used.last_used_at DESC NULLS LAST, lower(workspace.name COLLATE "C") ASC, workspace.id ASC',
    }),
    params,
  );
  const workspaces = rows.map(rowToWorkspace);
  log.debug("Workspaces listed", { count: workspaces.length });
  return workspaces;
}

/**
 * Touch a workspace to update its updated_at timestamp.
 */
export async function touchWorkspace(id: string): Promise<void> {
  log.debug("Touching workspace", { id });
  const userId = await requireResourcePersistenceUserId("workspace", id, id);
  await getSqlExecutor().run("UPDATE workspaces SET updated_at = $1 WHERE id = $2 AND user_id = $3", [
    new Date().toISOString(),
    id,
    userId,
  ]);
}
