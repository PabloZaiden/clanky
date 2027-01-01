import type { SqlExecutor } from "./sql-connection";

export const CHAT_TURN_STATS_WORKSPACE_FINISHED_INDEX =
  `CREATE INDEX IF NOT EXISTS idx_chat_turn_stats_workspace_finished ON chat_turn_stats(user_id, workspace_id, finished_at DESC) WHERE source_kind = 'workspace' AND scope = 'workspace' AND workspace_id IS NOT NULL`;

export function chatRetentionIndexes(): string[] {
  return [
    `CREATE INDEX IF NOT EXISTS idx_retained_chats_user_deleted ON retained_chats(user_id, deleted_at DESC, chat_id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_retained_chats_user_created ON retained_chats(user_id, created_at DESC, chat_id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_retained_chats_user_workspace_deleted ON retained_chats(user_id, workspace_id, deleted_at DESC, chat_id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_retained_chats_user_parent ON retained_chats(user_id, parent_chat_id) WHERE parent_chat_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_retained_chat_entries_chat_order ON retained_chat_entries(user_id, chat_id, subagent_id, timestamp, sequence, entry_id)`,
    `CREATE INDEX IF NOT EXISTS idx_chat_turn_stats_chat_time ON chat_turn_stats(user_id, chat_id, started_at, turn_id)`,
  ];
}

// These records belong to the account, not to the removable workspace or chat.
export function chatRetentionSchema(dialect: SqlExecutor["dialect"]): string[] {
  const text = dialect === "postgres" ? 'TEXT COLLATE "C"' : "TEXT";
  const owner = `${text} NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE`;
  return [
    `CREATE TABLE IF NOT EXISTS retained_chats (
      user_id ${owner},
      chat_id ${text} NOT NULL,
      parent_chat_id ${text},
      workspace_id ${text},
      workspace_name ${text},
      execution_host_id ${text} NOT NULL,
      name ${text} NOT NULL,
      source_kind ${text} NOT NULL,
      scope ${text} NOT NULL,
      is_private INTEGER NOT NULL,
      created_at ${text} NOT NULL,
      deleted_at ${text} NOT NULL,
      last_status_changed_at ${text},
      harness_adapter ${text},
      model_provider_id ${text},
      model_model_id ${text},
      model_variant ${text},
      usage_json ${text},
      PRIMARY KEY (user_id, chat_id)
    )`,
    `CREATE TABLE IF NOT EXISTS retained_chat_entries (
      user_id ${text} NOT NULL,
      chat_id ${text} NOT NULL,
      subagent_id ${text} NOT NULL,
      entry_id ${text} NOT NULL,
      sequence BIGINT NOT NULL,
      timestamp ${text} NOT NULL,
      kind ${text} NOT NULL CHECK (kind IN ('message', 'tool')),
      message_role ${text},
      content_json ${text},
      tool_name ${text},
      tool_category ${text},
      tool_status ${text},
      PRIMARY KEY (user_id, chat_id, subagent_id, entry_id),
      FOREIGN KEY (user_id, chat_id) REFERENCES retained_chats(user_id, chat_id)
        ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
    )`,
    `CREATE TABLE IF NOT EXISTS chat_turn_stats (
      user_id ${owner},
      chat_id ${text} NOT NULL,
      turn_id ${text} NOT NULL,
      workspace_id ${text},
      source_kind ${text} NOT NULL,
      scope ${text} NOT NULL,
      harness_adapter ${text} NOT NULL,
      model_provider_id ${text},
      model_model_id ${text},
      model_variant ${text},
      started_at ${text} NOT NULL,
      finished_at ${text} NOT NULL,
      first_response_at ${text},
      question_wait_ms BIGINT,
      permission_wait_ms BIGINT,
      outcome ${text} NOT NULL CHECK (outcome IN ('completed','interrupted','failed')),
      tool_counts_json ${text} NOT NULL,
      usage_json ${text},
      PRIMARY KEY (user_id, chat_id, turn_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_chat_turn_stats_time ON chat_turn_stats(user_id, started_at)`,
    ...chatRetentionIndexes(),
  ];
}
