import type { ChatAgentBundle } from "@/shared/agent-profile";
import { ChatAgentBundleSchema } from "@/contracts/schemas/agent-profile";
import { getSqlConnection } from "./database";
import { requireResourcePersistenceUserId } from "./ownership";
import type { SqlExecutor } from "./sql-connection";

export function chatAgentProfileSchema(
  dialect: SqlExecutor["dialect"],
  existingColumns?: (table: "chats") => string[],
): string[] {
  const text = dialect === "postgres" ? 'TEXT COLLATE "C"' : "TEXT";
  const guard = dialect === "postgres" ? "IF NOT EXISTS " : "";
  const statements: string[] = [];
  if (!existingColumns || !existingColumns("chats").includes("agent_profile_json")) {
    statements.push(`ALTER TABLE chats ADD COLUMN ${guard}agent_profile_json ${text}`);
  }
  statements.push(`CREATE TABLE IF NOT EXISTS chat_agent_bundles (
    chat_id ${text} PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    user_id ${text} NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    bundle_json ${text} NOT NULL
  )`);
  statements.push(`CREATE INDEX IF NOT EXISTS idx_chat_agent_bundles_user ON chat_agent_bundles(user_id)`);
  return statements;
}

export async function saveChatAgentBundleInTransaction(
  chatId: string,
  userId: string,
  bundle: ChatAgentBundle,
  tx: SqlExecutor,
): Promise<void> {
  const validated = ChatAgentBundleSchema.parse(bundle);
  await tx.run(`
    INSERT INTO chat_agent_bundles (chat_id, user_id, bundle_json)
    VALUES ($1, $2, $3)
    ON CONFLICT (chat_id) DO UPDATE SET user_id = excluded.user_id, bundle_json = excluded.bundle_json
  `, [chatId, userId, JSON.stringify(validated)]);
}

export async function saveChatAgentBundle(
  chatId: string,
  bundle: ChatAgentBundle,
  workspaceId?: string | null,
  db: SqlExecutor = getSqlConnection(),
): Promise<void> {
  const validated = ChatAgentBundleSchema.parse(bundle);
  const userId = await requireResourcePersistenceUserId("chat", chatId, workspaceId, db);
  await saveChatAgentBundleInTransaction(chatId, userId, validated, db);
}

export async function loadChatAgentBundle(
  chatId: string,
  workspaceId?: string | null,
  db: SqlExecutor = getSqlConnection(),
): Promise<ChatAgentBundle | undefined> {
  const userId = await requireResourcePersistenceUserId("chat", chatId, workspaceId, db);
  const row = await db.get<{ bundle_json: string }>(`
    SELECT bundle_json FROM chat_agent_bundles WHERE chat_id = $1 AND user_id = $2
  `, [chatId, userId]);
  if (!row) return undefined;
  return ChatAgentBundleSchema.parse(JSON.parse(row.bundle_json));
}

export async function deleteChatAgentBundle(
  chatId: string,
  workspaceId?: string | null,
  db: SqlExecutor = getSqlConnection(),
): Promise<void> {
  const userId = await requireResourcePersistenceUserId("chat", chatId, workspaceId, db);
  await db.run(`DELETE FROM chat_agent_bundles WHERE chat_id = $1 AND user_id = $2`, [chatId, userId]);
}
