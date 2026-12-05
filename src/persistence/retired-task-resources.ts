/**
 * One-shot cleanup inventory retained until retired resources are confirmed gone.
 */
import { z } from "zod";
import { getSqlExecutor } from "./database";

const SessionSchema = z.object({
  contextId: z.string(),
  directory: z.string(),
  nativeId: z.string(),
  bindingJson: z.string().nullable(),
  harnessStateJson: z.string().nullable(),
  settled: z.boolean().default(false),
  deleted: z.boolean().default(false),
});

export const RetiredTaskInventorySchema = z.object({
  version: z.literal(1),
  writersSettled: z.boolean(),
  sessions: z.array(SessionSchema),
  terminals: z.array(z.object({
    id: z.string(),
    directory: z.string(),
    executionHost: z.unknown(),
  })),
  attachments: z.array(z.object({
    contextKind: z.enum(["chat", "task"]),
    contextId: z.string(),
    directory: z.string(),
    executionHost: z.unknown(),
  })),
  worktrees: z.array(z.object({
    taskId: z.string(),
    repositoryDirectory: z.string(),
    path: z.string().nullable(),
    workingBranch: z.string().nullable(),
    originalBranch: z.string().nullable(),
    executionHost: z.unknown(),
  })),
});

export type RetiredTaskInventory = z.infer<typeof RetiredTaskInventorySchema>;

export function listRetiredTaskResources(): Promise<Array<{ userId: string; inventoryJson: string }>> {
  return getSqlExecutor().all<{ userId: string; inventoryJson: string }>(
    `SELECT user_id AS "userId", inventory_json AS "inventoryJson" FROM retired_task_resources ORDER BY user_id`,
  );
}

export async function saveRetiredTaskResources(userId: string, inventory: RetiredTaskInventory): Promise<void> {
  await getSqlExecutor().run(
    "UPDATE retired_task_resources SET inventory_json = $1, last_error = NULL WHERE user_id = $2",
    [JSON.stringify(RetiredTaskInventorySchema.parse(inventory)), userId],
  );
}

export async function recordRetiredTaskCleanupFailure(userId: string, error: string): Promise<void> {
  await getSqlExecutor().run("UPDATE retired_task_resources SET last_error = $1 WHERE user_id = $2", [error, userId]);
}

export async function completeRetiredTaskCleanup(userId: string): Promise<void> {
  await getSqlExecutor().run("DELETE FROM retired_task_resources WHERE user_id = $1", [userId]);
}

export async function getRetirementProtectedDirectories(targetKey: string): Promise<string[]> {
  const rows = await getSqlExecutor().all<{ directory: string }>(`
    WITH protected AS (
      SELECT directory, execution_host_id FROM workspaces
      UNION SELECT directory, execution_host_id FROM chats
      UNION SELECT worktree_path AS directory, execution_host_id FROM chats WHERE worktree_path IS NOT NULL
      UNION SELECT directory, execution_host_id FROM terminal_sessions
    )
    SELECT DISTINCT protected.directory FROM protected
      JOIN execution_hosts host ON host.id = protected.execution_host_id
    WHERE host.target_key = $1
  `, [targetKey]);
  return rows.map((row) => row.directory);
}
