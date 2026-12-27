import type { SqlExecutor } from "../sql-connection";

type Table = "workspaces" | "automations" | "automation_runs" | "chats";

export function automationWorkflowSchema(
  dialect: SqlExecutor["dialect"],
  existingColumns?: (table: Table) => string[],
): string[] {
  const text = dialect === "postgres" ? 'TEXT COLLATE "C"' : "TEXT";
  const guard = dialect === "postgres" ? "IF NOT EXISTS " : "";
  const columns = (table: Table, additions: Record<string, string>) => {
    const existing = existingColumns?.(table) ?? [];
    return Object.entries(additions)
      .filter(([name]) => !existing.includes(name))
      .map(([name, type]) => `ALTER TABLE ${table} ADD COLUMN ${guard}${name} ${type}`);
  };
  const snapshot = `${text} REFERENCES automation_snapshots(id) DEFERRABLE INITIALLY IMMEDIATE`;
  const source = `${text} CHECK (source_kind IN ('git', 'folder', 'chat', 'branch'))`;
  return [
    `CREATE TABLE IF NOT EXISTS automation_snapshots (
      id ${text} PRIMARY KEY,
      user_id ${text} NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
      files_json ${text} NOT NULL
    )`,
    ...columns("workspaces", {
      automations_enabled: "INTEGER NOT NULL DEFAULT 0 CHECK (automations_enabled IN (0, 1))",
    }),
    ...columns("chats", { automation_context_json: text }),
    ...columns("automations", { source_kind: source, source_json: text, snapshot_id: snapshot }),
    ...columns("automation_runs", {
      source_kind: source, trace_json: text, trace_summary_json: text, request_key: text, snapshot_id: snapshot,
    }),
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_runs_request
      ON automation_runs(automation_id, request_key) WHERE request_key IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_automations_snapshot ON automations(snapshot_id)`,
    `CREATE INDEX IF NOT EXISTS idx_automation_runs_snapshot ON automation_runs(snapshot_id)`,
    // A managed chat ID can be reserved before its native session or chat row exists.
    `CREATE TABLE IF NOT EXISTS automation_run_chats (
      chat_id ${text} PRIMARY KEY,
      user_id ${text} NOT NULL,
      run_id ${text} NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
      step_key ${text},
      submission_digest ${text},
      UNIQUE (run_id, step_key)
    )`,
  ];
}
