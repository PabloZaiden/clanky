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

export const SELECT_WORKSPACES = `
  SELECT workspace.*, ${EXECUTION_HOST_JOIN_COLUMNS},
    ${PROVISIONING_HOST_JOIN_COLUMNS},
    workspace_icon.mime_type AS workspace_icon_mime_type,
    workspace_icon.updated_at AS workspace_icon_updated_at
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
`;

/**
 * List all workspaces sorted by name alphabetically.
 */
export async function listWorkspaces(): Promise<Workspace[]> {
  log.debug("Listing all workspaces");
  const userId = await requireResourcePersistenceUserId("workspace");
  const select = `${SELECT_WORKSPACES}
    WHERE workspace.user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace.id = $2)`;
  const rows = await getSqlExecutor().all<Record<string, unknown>>({
    sqlite: `${select} ORDER BY workspace.name COLLATE NOCASE ASC`,
    postgres: `${select} ORDER BY lower(workspace.name COLLATE "C") ASC`,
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
