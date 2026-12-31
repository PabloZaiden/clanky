import {
  DEFAULT_WORKSPACE_TYPE,
  normalizeWorkspaceDescription,
  type Workspace,
} from "@/shared/workspace";
import { normalizeServerSettings, parseServerSettings } from "@/shared/settings";
import { RepositoryBasesSchema } from "@/contracts/schemas/repository-group";
import { requireResourcePersistenceUserId } from "../ownership";
import type { SqlExecutor, SqlParameter } from "../sql-connection";
import {
  executionHostBindingFromRow,
  requireExecutionHostBinding,
  resolveExecutionHostBindingId,
} from "../execution-hosts";

export async function workspaceToRow(workspace: Workspace, db: SqlExecutor): Promise<Record<string, SqlParameter>> {
  const userId = await requireResourcePersistenceUserId("workspace", workspace.id, workspace.id, db);
  const executionHostId = await resolveExecutionHostBindingId(
    userId,
    workspace.executionHostBinding,
    db,
  );
  return {
    id: workspace.id,
    user_id: userId,
    name: workspace.name,
    description: normalizeWorkspaceDescription(workspace.description) ?? null,
    directory: workspace.directory,
    scratchpad: workspace.scratchpad,
    agent_instructions: workspace.agentInstructions,
    include_user_instructions: workspace.includeUserInstructions ? 1 : 0,
    workspace_type: workspace.workspaceType,
    repository_bases_json: workspace.repositoryBases ? JSON.stringify(workspace.repositoryBases) : null,
    allow_worktrees: workspace.allowWorktrees !== false ? 1 : 0,
    execution_target_revision: Math.max(1, Math.floor(workspace.executionTargetRevision)),
    server_settings: JSON.stringify(normalizeServerSettings(workspace.serverSettings)),
    created_at: workspace.createdAt,
    updated_at: workspace.updatedAt,
    is_private: workspace.isPrivate ? 1 : 0,
    archived: workspace.archived ? 1 : 0,
    allow_clanky_context: workspace.allowClankyContext === true ? 1 : 0,
    auto_continue_on_provider_limit: workspace.autoContinueOnProviderLimit === true ? 1 : 0,
    source_directory: workspace.sourceDirectory ?? null,
    repo_url: workspace.repoUrl ?? null,
    base_path: workspace.basePath ?? null,
    devcontainer_subpath: workspace.devcontainerSubpath ?? null,
    execution_host_id: executionHostId,
    execution_host_revision: workspace.executionHostBinding.revision,
    provisioning_host_id: workspace.provisioningHostBinding
      ? await resolveExecutionHostBindingId(userId, workspace.provisioningHostBinding, db)
      : null,
    provisioning_host_revision: workspace.provisioningHostBinding?.revision ?? null,
  };
}

export function rowToWorkspace(row: Record<string, unknown>): Workspace {
  const workspaceIcon = rowToWorkspaceIcon(row);
  const provisioningHostBinding = executionHostBindingFromRow(row, "provisioning_host");
  const description = typeof row["description"] === "string"
    ? normalizeWorkspaceDescription(row["description"])
    : undefined;
  return {
    id: row["id"] as string,
    name: row["name"] as string,
    ...(description !== undefined ? { description } : {}),
    directory: row["directory"] as string,
    scratchpad: typeof row["scratchpad"] === "string" ? row["scratchpad"] : "",
    agentInstructions: typeof row["agent_instructions"] === "string" ? row["agent_instructions"] : "",
    includeUserInstructions: row["include_user_instructions"] === 1,
    workspaceType: row["workspace_type"] === "directory" || row["workspace_type"] === "multi-git"
      ? row["workspace_type"]
      : DEFAULT_WORKSPACE_TYPE,
    ...(typeof row["repository_bases_json"] === "string"
      ? { repositoryBases: RepositoryBasesSchema.parse(JSON.parse(row["repository_bases_json"])) }
      : {}),
    allowWorktrees: row["allow_worktrees"] === 0 ? false : true,
    executionTargetRevision: typeof row["execution_target_revision"] === "number"
      ? Math.max(1, Math.floor(row["execution_target_revision"] as number))
      : 1,
    executionHostBinding: requireExecutionHostBinding(row, "Workspace"),
    ...(provisioningHostBinding ? { provisioningHostBinding } : {}),
    serverSettings: parseServerSettings(row["server_settings"] as string | null),
    createdAt: row["created_at"] as string,
    updatedAt: row["updated_at"] as string,
    ...(typeof row["last_used_at"] === "string" && row["last_used_at"].length > 0
      ? { lastUsedAt: row["last_used_at"] }
      : {}),
    isPrivate: row["is_private"] === 1,
    archived: row["archived"] === 1,
    allowClankyContext: row["allow_clanky_context"] === 1,
    autoContinueOnProviderLimit: row["auto_continue_on_provider_limit"] === 1,
    sourceDirectory: (row["source_directory"] as string | null) ?? undefined,
    repoUrl: (row["repo_url"] as string | null) ?? undefined,
    basePath: (row["base_path"] as string | null) ?? undefined,
    devcontainerSubpath: (row["devcontainer_subpath"] as string | null) ?? undefined,
    ...(workspaceIcon ? { workspaceIcon } : {}),
  };
}

function rowToWorkspaceIcon(
  row: Record<string, unknown>,
): Workspace["workspaceIcon"] {
  const mimeType = row["workspace_icon_mime_type"];
  const updatedAt = row["workspace_icon_updated_at"];
  if (
    (mimeType !== "image/svg+xml" && mimeType !== "image/x-icon")
    || typeof updatedAt !== "string"
  ) {
    return undefined;
  }
  return { mimeType, updatedAt };
}
