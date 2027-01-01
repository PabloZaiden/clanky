import { normalizeWorkspaceDescription, type Workspace } from "@/shared/workspace";
import { getSqlConnection } from "../database";
import type { SqlExecutor, SqlParameter } from "../sql-connection";
import { createLogger } from "@pablozaiden/webapp/server";
import { normalizeServerSettings } from "@/shared/settings";
import {
  rowToWorkspace,
  workspaceToRow,
} from "./helpers";
import { requireResourcePersistenceUserId, requireWorkspaceUpdateUserId } from "../ownership";
import { pruneOrphanedAttachmentBlobsInExecutor } from "../attachment-blobs";
import { pruneAutomationFiles } from "../automations/snapshots";
import { getCollaborationActor } from "../../context/user-context";
import { DomainError } from "../../domain/domain-error";
import { invalidateChatMetadataForUser } from "../chats/metadata-cache";
import { resolveExecutionHostBindingId } from "../execution-hosts";
import { selectWorkspacesSql } from "./queries";

const log = createLogger("persistence:workspaces");

export async function createWorkspace(workspace: Workspace): Promise<void> {
  log.debug("Creating workspace", { id: workspace.id, name: workspace.name, directory: workspace.directory });
  await getSqlConnection().transaction(async (db) => {
    const row = await workspaceToRow(workspace, db);
    const columns = Object.keys(row);
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(", ");
    await db.run(`INSERT INTO workspaces (${columns.join(", ")}) VALUES (${placeholders})`, Object.values(row));
  });
  log.info("Workspace created", { id: workspace.id, name: workspace.name });
}

export async function getWorkspace(id: string, db: SqlExecutor = getSqlConnection()): Promise<Workspace | null> {
  log.debug("Getting workspace", { id });
  const userId = await requireResourcePersistenceUserId("workspace", id, id, db);
  const row = await db.get<Record<string, unknown>>(
    selectWorkspacesSql("WHERE workspace.user_id = $1 AND workspace.id = $2"),
    [userId, id],
  );
  if (!row) {
    log.debug("Workspace not found", { id });
    return null;
  }
  const workspace = rowToWorkspace(row);
  log.debug("Workspace retrieved", { id, name: workspace.name });
  return workspace;
}

export async function updateWorkspace(
  id: string,
  updates: Partial<Pick<
    Workspace,
    "name" | "directory" | "scratchpad" | "agentInstructions" | "includeUserInstructions" | "serverSettings" | "executionTargetRevision" | "executionHostBinding" | "provisioningHostBinding" | "devcontainerSubpath" | "isPrivate" | "archived" | "allowClankyContext" | "autoContinueOnProviderLimit" | "allowWorktrees" | "repositoryBases"
  >> & { description?: string | null }
): Promise<Workspace | null> {
  log.debug("Updating workspace", {
    id,
    hasNameUpdate: updates.name !== undefined,
    hasDescriptionUpdate: updates.description !== undefined,
    hasDirectoryUpdate: updates.directory !== undefined,
    hasScratchpadUpdate: updates.scratchpad !== undefined,
    hasAgentInstructionsUpdate: updates.agentInstructions !== undefined,
    hasIncludeUserInstructionsUpdate: updates.includeUserInstructions !== undefined,
    hasSettingsUpdate: updates.serverSettings !== undefined,
    hasExecutionTargetRevisionUpdate: updates.executionTargetRevision !== undefined,
    hasDevcontainerSubpathUpdate: updates.devcontainerSubpath !== undefined,
    hasPrivateUpdate: updates.isPrivate !== undefined,
    hasArchivedUpdate: updates.archived !== undefined,
    hasClankyContextUpdate: updates.allowClankyContext !== undefined,
    hasWorktreesUpdate: updates.allowWorktrees !== undefined,
  });
  return getSqlConnection().transaction(async (db) => {
    const userId = await requireWorkspaceUpdateUserId(id, updates, db);
    return updateWorkspaceFields(id, userId, updates, db);
  });
}

async function updateWorkspaceFields(
  id: string, userId: string,
  updates: Partial<Omit<Workspace, "description">> & { description?: string | null }, db: SqlExecutor,
): Promise<Workspace | null> {
  const setClauses: string[] = [];
  const values: SqlParameter[] = [];
  const set = (column: string, value: SqlParameter) => {
    setClauses.push(`${column} = $${values.push(value)}`);
  };

  if (updates.name !== undefined) {
    set("name", updates.name);
  }

  if (updates.description !== undefined) {
    set("description", normalizeWorkspaceDescription(updates.description) ?? null);
  }

  if (updates.directory !== undefined) {
    set("directory", updates.directory);
  }

  if (updates.scratchpad !== undefined) {
    set("scratchpad", updates.scratchpad);
  }
  if (updates.agentInstructions !== undefined) {
    set("agent_instructions", updates.agentInstructions);
  }
  if (updates.includeUserInstructions !== undefined) {
    set("include_user_instructions", updates.includeUserInstructions ? 1 : 0);
  }
  if (updates.repositoryBases !== undefined) {
    set("repository_bases_json", JSON.stringify(updates.repositoryBases));
  }

  if (updates.serverSettings !== undefined) {
    set("server_settings", JSON.stringify(normalizeServerSettings(updates.serverSettings)));
  }

  if (updates.executionTargetRevision !== undefined) {
    set("execution_target_revision", Math.max(1, Math.floor(updates.executionTargetRevision)));
  }

  if (updates.executionHostBinding !== undefined) {
    set("execution_host_id", await resolveExecutionHostBindingId(userId, updates.executionHostBinding, db));
    set("execution_host_revision", updates.executionHostBinding.revision);
  }

  if (updates.provisioningHostBinding !== undefined) {
    set("provisioning_host_id", updates.provisioningHostBinding
      ? await resolveExecutionHostBindingId(userId, updates.provisioningHostBinding, db)
      : null);
    set("provisioning_host_revision", updates.provisioningHostBinding?.revision ?? null);
  }

  if (updates.devcontainerSubpath !== undefined) {
    set("devcontainer_subpath", updates.devcontainerSubpath || null);
  }

  if (updates.isPrivate !== undefined) {
    set("is_private", updates.isPrivate ? 1 : 0);
  }

  if (updates.archived !== undefined) {
    set("archived", updates.archived ? 1 : 0);
  }

  if (updates.allowClankyContext !== undefined) {
    set("allow_clanky_context", updates.allowClankyContext ? 1 : 0);
  }

  if (updates.autoContinueOnProviderLimit !== undefined) {
    set("auto_continue_on_provider_limit", updates.autoContinueOnProviderLimit ? 1 : 0);
  }

  if (updates.allowWorktrees !== undefined) {
    set("allow_worktrees", updates.allowWorktrees ? 1 : 0);
  }

  if (setClauses.length === 0) {
    log.debug("No updates provided, returning existing workspace", { id });
    return getWorkspace(id, db);
  }

  set("updated_at", new Date().toISOString());
  const idIndex = values.length + 1;
  values.push(id, userId);
  await db.run(`UPDATE workspaces SET ${setClauses.join(", ")} WHERE id = $${idIndex} AND user_id = $${idIndex + 1}`, values);

  const updated = await getWorkspace(id, db);
  log.info("Workspace updated", { id });
  return updated;
}

export async function deleteWorkspace(id: string): Promise<boolean> {
  if (getCollaborationActor()?.kind === "guest") {
    throw new DomainError("collaboration_admin_forbidden", "Collaborators cannot delete workspaces.");
  }
  log.debug("Deleting workspace", { id });
  const connection = getSqlConnection();

  return connection.transaction(async (db) => {
    const workspaceUserId = await requireResourcePersistenceUserId("workspace", id, id, db);
    invalidateChatMetadataForUser(connection, workspaceUserId, (chat) => chat.config.workspaceId === id);
    const deleted = await db.get<{ is_private: number }>(
      "DELETE FROM workspaces WHERE id = $1 AND user_id = $2 RETURNING is_private", [id, workspaceUserId],
    );
    if (!deleted) return false;
    if (deleted.is_private) {
      // Chats purged before the workspace became private still inherit its final visibility.
      await db.run("UPDATE retained_chats SET is_private = 1 WHERE workspace_id = $1 AND user_id = $2", [id, workspaceUserId]);
    }
    await pruneOrphanedAttachmentBlobsInExecutor(db);
    await pruneAutomationFiles(db, workspaceUserId);
    log.info("Workspace deleted", { id });
    return true;
  });
}
