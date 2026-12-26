import type { Workspace } from "@/shared/workspace";
import { getSqlExecutor } from "../database";
import { createLogger } from "@pablozaiden/webapp/server";
import { rowToWorkspace } from "./helpers";
import { getPersistenceWorkspaceId, requireResourcePersistenceUserId } from "../ownership";
import {
  EXECUTION_HOST_JOIN_COLUMNS,
  PROVISIONING_HOST_JOIN_COLUMNS,
} from "../execution-hosts";

const log = createLogger("persistence:workspaces");

// Expects parameters [$1 = userId, $2 = workspaceId | null].
export const SELECT_WORKSPACES = `
  WITH workspace_last_used AS (
    SELECT workspace_id, MAX(used_at) AS last_used_at
    FROM (
      SELECT
        workspace_id,
        MAX(
          CASE
            WHEN last_status_changed_at IS NOT NULL
              AND (deleted_at IS NULL OR last_status_changed_at <> deleted_at)
              AND last_status_changed_at > created_at
              THEN last_status_changed_at
            ELSE created_at
          END
        ) AS used_at
      FROM chats
      WHERE user_id = $1
        AND source_kind = 'workspace'
        AND scope = 'workspace'
        AND workspace_id IS NOT NULL
        AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $2)
      GROUP BY workspace_id

      UNION ALL

      SELECT
        chat.workspace_id,
        MAX(entry.timestamp) AS used_at
      FROM chats chat
      JOIN chat_transcript_entries entry
        ON entry.chat_id = chat.id
      WHERE chat.user_id = $1
        AND chat.source_kind = 'workspace'
        AND chat.scope = 'workspace'
        AND chat.workspace_id IS NOT NULL
        AND (CAST($2 AS TEXT) IS NULL OR chat.workspace_id = $2)
        AND entry.kind = 'message'
        AND entry.message_role = 'user'
      GROUP BY chat.workspace_id

      UNION ALL

      SELECT
        workspace_id,
        MAX(
          CASE
            WHEN last_status_changed_at IS NOT NULL AND last_status_changed_at > created_at
              THEN last_status_changed_at
            ELSE created_at
          END
        ) AS used_at
      FROM retained_chats
      WHERE user_id = $1
        AND source_kind = 'workspace'
        AND scope = 'workspace'
        AND workspace_id IS NOT NULL
        AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $2)
      GROUP BY workspace_id

      UNION ALL

      SELECT
        retained.workspace_id,
        MAX(entry.timestamp) AS used_at
      FROM retained_chats retained
      JOIN retained_chat_entries entry
        ON entry.user_id = retained.user_id
       AND entry.chat_id = retained.chat_id
      WHERE retained.user_id = $1
        AND retained.source_kind = 'workspace'
        AND retained.scope = 'workspace'
        AND retained.workspace_id IS NOT NULL
        AND (CAST($2 AS TEXT) IS NULL OR retained.workspace_id = $2)
        AND entry.subagent_id = ''
      GROUP BY retained.workspace_id

      UNION ALL

      SELECT
        workspace_id,
        MAX(finished_at) AS used_at
      FROM chat_turn_stats
      WHERE user_id = $1
        AND source_kind = 'workspace'
        AND scope = 'workspace'
        AND workspace_id IS NOT NULL
        AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $2)
      GROUP BY workspace_id

      UNION ALL

      SELECT
        workspace_id,
        MAX(COALESCE(last_connected_at, created_at)) AS used_at
      FROM terminal_sessions
      WHERE user_id = $1
        AND workspace_id IS NOT NULL
        AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $2)
      GROUP BY workspace_id
    ) workspace_usage
    GROUP BY workspace_id
  )
  SELECT workspace.*, ${EXECUTION_HOST_JOIN_COLUMNS},
    ${PROVISIONING_HOST_JOIN_COLUMNS},
    workspace_icon.mime_type AS workspace_icon_mime_type,
    workspace_icon.updated_at AS workspace_icon_updated_at,
    workspace_last_used.last_used_at AS last_used_at
  FROM workspaces workspace
  LEFT JOIN execution_hosts execution_host
    ON execution_host.id = workspace.execution_host_id
    AND execution_host.user_id = workspace.user_id
  LEFT JOIN execution_hosts provisioning_host
    ON provisioning_host.id = workspace.provisioning_host_id
    AND provisioning_host.user_id = workspace.user_id
  LEFT JOIN workspace_icons workspace_icon
    ON workspace_icon.workspace_id = workspace.id
    AND workspace_icon.user_id = workspace.user_id
  LEFT JOIN workspace_last_used
    ON workspace_last_used.workspace_id = workspace.id
`;

/**
 * List all workspaces sorted by most recent usage first, with alphabetical tie-breaking.
 */
export async function listWorkspaces(): Promise<Workspace[]> {
  log.debug("Listing all workspaces");
  const userId = await requireResourcePersistenceUserId("workspace");
  const select = `${SELECT_WORKSPACES}
    WHERE workspace.user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace.id = $2)`;
  const rows = await getSqlExecutor().all<Record<string, unknown>>({
    sqlite: `${select} ORDER BY CASE WHEN workspace_last_used.last_used_at IS NULL THEN 1 ELSE 0 END ASC, workspace_last_used.last_used_at DESC, workspace.name COLLATE NOCASE ASC, workspace.id ASC`,
    postgres: `${select} ORDER BY workspace_last_used.last_used_at DESC NULLS LAST, lower(workspace.name COLLATE "C") ASC, workspace.id ASC`,
  }, [userId, getPersistenceWorkspaceId() ?? null]);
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
