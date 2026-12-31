/**
 * Ownership index used before a delegated operation establishes workspace scope.
 */
import { getSqlExecutor } from "./database";

interface WorkspaceResourceRow {
  workspaceId: string;
}

const RESOURCE_QUERIES: Readonly<Record<string, string>> = {
  workspace: `SELECT id AS "workspaceId" FROM workspaces WHERE id = $1 AND user_id = $2`,
  chat: `SELECT workspace_id AS "workspaceId" FROM chats WHERE id = $1 AND user_id = $2 AND source_kind = 'workspace'`,
  "retained-chat": `SELECT workspace_id AS "workspaceId" FROM retained_chats WHERE chat_id = $1 AND user_id = $2 AND workspace_id IS NOT NULL`,
  subagent: `SELECT c.workspace_id AS "workspaceId"
    FROM harness_subagents s
    JOIN chats c ON c.id = s.chat_id AND c.user_id = s.user_id AND c.deleted_at IS NULL
    WHERE s.id = $1 AND s.user_id = $2`,
  automation: `SELECT workspace_id AS "workspaceId" FROM automations WHERE id = $1 AND user_id = $2 AND source_json IS NOT NULL`,
  "automation-run": `SELECT a.workspace_id AS "workspaceId"
    FROM automation_runs r JOIN automations a ON a.id = r.automation_id AND a.user_id = r.user_id
    WHERE r.id = $1 AND r.user_id = $2 AND r.trace_json IS NOT NULL`,
  terminal: `SELECT workspace_id AS "workspaceId" FROM terminal_sessions WHERE id = $1 AND user_id = $2 AND workspace_id IS NOT NULL`,
  preview: `SELECT workspace_id AS "workspaceId" FROM preview_sessions WHERE id = $1 AND user_id = $2 AND target_kind = 'workspace'`,
};

export async function findResourceWorkspace(input: {
  resource: string;
  id: string;
  ownerUserId: string;
}): Promise<string | undefined> {
  const query = Object.hasOwn(RESOURCE_QUERIES, input.resource)
    ? RESOURCE_QUERIES[input.resource] : undefined;
  if (!query) return undefined;
  return (await getSqlExecutor().get<WorkspaceResourceRow>(query, [input.id, input.ownerUserId]))?.workspaceId;
}

export async function workspaceUsesExecutionHost(input: {
  workspaceId: string;
  ownerUserId: string;
  executionHostId: string;
}): Promise<boolean> {
  return await getSqlExecutor().get(
    "SELECT id FROM workspaces WHERE id = $1 AND user_id = $2 AND execution_host_id = $3",
    [input.workspaceId, input.ownerUserId, input.executionHostId],
  ) !== null;
}
