/**
 * Durable native ownership on the worker, independent of controller claims.
 */
import { getSqlConnection, getSqlExecutor } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { HarnessConversationBindingSchema } from "@/contracts/schemas/harness";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import { requireMatchingHarnessBinding } from "../backends/harness-binding";
import { DomainError } from "../domain/domain-error";

export interface MeshHarnessConversationOwner {
  callerNodeId: string;
  workspaceId: string;
  ownerId: string;
}

export async function requireMeshHarnessConversation(
  owner: MeshHarnessConversationOwner,
  binding: HarnessConversationBinding,
  executor: SqlExecutor = getSqlExecutor(),
): Promise<void> {
  const row = await executor.get<{
    controller_node_id: string; workspace_id: string; owner_id: string; binding_json: string;
  }>(`
    SELECT controller_node_id, workspace_id, owner_id, binding_json
    FROM mesh_harness_conversations WHERE adapter = $1 AND native_id = $2
  `, [binding.adapter, binding.nativeId]);
  if (!row || row.controller_node_id !== owner.callerNodeId || row.workspace_id !== owner.workspaceId || row.owner_id !== owner.ownerId) {
    throw new DomainError("harness_session_not_owned", "The native conversation is not owned by this Mesh controller, user and workspace.");
  }
  requireMatchingHarnessBinding(row.binding_json, binding);
}

export async function saveMeshHarnessConversation(owner: MeshHarnessConversationOwner, binding: HarnessConversationBinding): Promise<void> {
  const validated = HarnessConversationBindingSchema.parse(binding);
  await getSqlConnection().transaction(async (transaction) => {
    await transaction.run(`
      INSERT INTO mesh_harness_conversations(adapter, native_id, controller_node_id, workspace_id, owner_id, binding_json)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT(adapter, native_id) DO NOTHING
    `, [validated.adapter, validated.nativeId, owner.callerNodeId, owner.workspaceId, owner.ownerId, JSON.stringify(validated)]);
    await requireMeshHarnessConversation(owner, validated, transaction);
  });
}

export async function deleteMeshHarnessConversation(owner: MeshHarnessConversationOwner, binding: HarnessConversationBinding): Promise<void> {
  await getSqlConnection().transaction(async (transaction) => {
    await requireMeshHarnessConversation(owner, binding, transaction);
    await transaction.run(
      "DELETE FROM mesh_harness_conversations WHERE adapter = $1 AND native_id = $2", [binding.adapter, binding.nativeId],
    );
  });
}
