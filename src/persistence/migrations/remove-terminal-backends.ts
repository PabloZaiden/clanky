import type { Database } from "bun:sqlite";

const TERMINAL_COLUMNS = new Set([
  "id", "user_id", "name", "workspace_id", "task_id", "directory",
  "workspace_execution_target_revision", "execution_host_id", "execution_host_revision",
  "created_at", "updated_at", "is_private", "status", "last_connected_at", "error_message",
  "collaboration_principal_id",
]);

export function removeTerminalBackends(db: Database): void {
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(terminal_sessions)").all();
  const obsoleteColumns = columns.filter(({ name }) => !TERMINAL_COLUMNS.has(name));
  if (!obsoleteColumns.length) return;

  const associations = `
    SELECT api_key_id, user_id FROM clanky_context_api_keys
    WHERE context_type = 'terminal_session'
  `;
  db.run(`DELETE FROM webapp_api_keys WHERE (id, user_id) IN (${associations})`);
  db.run(`UPDATE clanky_context_api_keys SET revoked_at = COALESCE(revoked_at, ?)
    WHERE context_type = 'terminal_session'`, [new Date().toISOString()]);
  db.run("DELETE FROM terminal_sessions");

  for (const { name } of obsoleteColumns) {
    db.run(`ALTER TABLE terminal_sessions DROP COLUMN "${name.replaceAll('"', '""')}"`);
  }
}
