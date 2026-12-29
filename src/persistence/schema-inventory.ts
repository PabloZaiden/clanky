/**
 * Authoritative metadata for tables that Clanky creates, inspects, or resets.
 *
 * This module deliberately describes table ownership and lifecycle capabilities
 * without copying their schema definitions. Account tables retain their physical
 * webapp_ names to preserve existing data and credentials.
 * A new table added by a base schema or migration must be classified here.
 */

import type { Database } from "bun:sqlite";

export type SchemaTableCategory =
  | "clanky"
  | "metadata";

export type SchemaTranscriptResource = "chat" | "automation_run" | "subagent";
export type SchemaTranscriptTableRole = "entries" | "meta";

export interface SchemaTranscriptTableMetadata {
  readonly resource: SchemaTranscriptResource;
  readonly role: SchemaTranscriptTableRole;
  readonly parentTable: "chats" | "automation_runs" | "harness_subagents";
  readonly resourceColumn: "chat_id" | "automation_run_id" | "subagent_id";
}

export interface SchemaTableDefinition {
  readonly name: string;
  readonly category: SchemaTableCategory;
  readonly expectedInFreshSchema: boolean;
  readonly introspectable: boolean;
  readonly resettable: boolean;
  readonly transcript?: SchemaTranscriptTableMetadata;
}

function currentTable(
  name: string,
  category: "clanky" | "metadata",
  transcript?: SchemaTranscriptTableMetadata,
): SchemaTableDefinition {
  return {
    name,
    category,
    expectedInFreshSchema: true,
    introspectable: true,
    resettable: true,
    ...(transcript ? { transcript } : {}),
  };
}

function resetOnlyTable(
  name: string,
  category: "clanky",
): SchemaTableDefinition {
  return {
    name,
    category,
    expectedInFreshSchema: false,
    introspectable: false,
    resettable: true,
  };
}

function internalAccountTable(name: string): SchemaTableDefinition {
  return { ...currentTable(name, "clanky"), introspectable: false };
}

export const SCHEMA_TABLE_INVENTORY: readonly SchemaTableDefinition[] = [
  internalAccountTable("webapp_oauth_clients"),
  internalAccountTable("webapp_oauth_authorizations"),
  internalAccountTable("webapp_oauth_sessions"),
  internalAccountTable("webapp_audit_events"),
  internalAccountTable("webapp_user_setup_links"),
  internalAccountTable("webapp_preferences"),
  currentTable("webapp_refresh_sessions", "clanky"),
  currentTable("webapp_device_auth_requests", "clanky"),
  currentTable("webapp_api_keys", "clanky"),
  currentTable("webapp_passkeys", "clanky"),
  internalAccountTable("webapp_signing_keys"),
  internalAccountTable("webapp_passwords"),
  currentTable("webapp_users", "clanky"),

  currentTable("collaboration_interactive_resources", "clanky"),
  currentTable("collaboration_authorship", "clanky"),
  currentTable("collaboration_memberships", "clanky"),
  currentTable("collaboration_invitation_workspaces", "clanky"),
  currentTable("collaboration_guests", "clanky"),
  currentTable("collaboration_invitations", "clanky"),
  currentTable("collaboration_connections", "clanky"),
  currentTable("mesh_enrollment_tokens", "clanky"),
  currentTable("mesh_worker_kill_nonces", "clanky"),
  currentTable("mesh_worker_registrations", "clanky"),
  currentTable("mesh_worker_revocations", "clanky"),
  currentTable("mesh_controller_grants", "clanky"),
  currentTable("mesh_harness_conversations", "clanky"),
  currentTable("harness_usage", "clanky"),
  { ...currentTable("retained_chat_entries", "clanky"), introspectable: false },
  { ...currentTable("retained_chats", "clanky"), introspectable: false },
  { ...currentTable("chat_turn_stats", "clanky"), introspectable: false },
  currentTable("subagent_transcript_meta", "clanky", {
    resource: "subagent", role: "meta", parentTable: "harness_subagents", resourceColumn: "subagent_id",
  }),
  currentTable("subagent_transcript_entries", "clanky", {
    resource: "subagent", role: "entries", parentTable: "harness_subagents", resourceColumn: "subagent_id",
  }),
  currentTable("harness_subagents", "clanky"),
  // The immutable baseline can recreate this table; reset must discard it.
  resetOnlyTable("mesh_controller_relay_pairing", "clanky"),
  currentTable("mesh_controller_relays", "clanky"),
  currentTable("mesh_protocol_state", "clanky"),
  { ...currentTable("mesh_node_identity", "clanky"), introspectable: false },
  { ...currentTable("mesh_tls_identities", "clanky"), introspectable: false, resettable: false },
  { ...currentTable("installation_identity", "clanky"), introspectable: false, resettable: false },
  { ...currentTable("server_configuration", "clanky"), introspectable: false, resettable: false },

  currentTable("workspace_worker_enrollments", "clanky"),
  currentTable("ssh_workspace_key_grants", "clanky"),
  currentTable("ssh_public_keys", "clanky"),
  currentTable("ssh_key_sources", "clanky"),
  resetOnlyTable("workspace_execution_targets", "clanky"),
  currentTable("clanky_context_api_keys", "clanky"),
  currentTable("preview_sessions", "clanky"),
  currentTable("automation_run_transcript_meta", "clanky", {
    resource: "automation_run",
    role: "meta",
    parentTable: "automation_runs",
    resourceColumn: "automation_run_id",
  }),
  currentTable("automation_run_transcript_entries", "clanky", {
    resource: "automation_run",
    role: "entries",
    parentTable: "automation_runs",
    resourceColumn: "automation_run_id",
  }),
  currentTable("automation_run_chats", "clanky"),
  currentTable("automation_runs", "clanky"),
  currentTable("automations", "clanky"),
  currentTable("automation_snapshots", "clanky"),
  resetOnlyTable("agent_run_transcript_meta", "clanky"),
  resetOnlyTable("agent_run_transcript_entries", "clanky"),
  resetOnlyTable("agent_runs", "clanky"),
  resetOnlyTable("agents", "clanky"),
  resetOnlyTable("review_comments", "clanky"),
  resetOnlyTable("sessions", "clanky"),
  currentTable("terminal_sessions", "clanky"),
  currentTable("worker_update_job_logs", "clanky"),
  currentTable("worker_update_jobs", "clanky"),
  currentTable("provisioning_job_logs", "clanky"),
  currentTable("provisioning_jobs", "clanky"),
  resetOnlyTable("task_transcript_meta", "clanky"),
  resetOnlyTable("task_transcript_entries", "clanky"),
  resetOnlyTable("tasks", "clanky"),
  currentTable("retired_task_resources", "clanky"),
  currentTable("attachment_blob_refs", "clanky"),
  currentTable("attachment_blob_chunks", "clanky"),
  currentTable("attachment_blobs", "clanky"),
  currentTable("conversation_attachment_locations", "clanky"),
  { ...currentTable("html_renders", "clanky"), introspectable: false },
  currentTable("home_dispatches", "clanky"),
  currentTable("live_voice_contexts", "clanky"),
  currentTable("chat_agent_bundles", "clanky"),
  currentTable("chat_transcript_meta", "clanky", {
    resource: "chat",
    role: "meta",
    parentTable: "chats",
    resourceColumn: "chat_id",
  }),
  currentTable("chat_transcript_entries", "clanky", {
    resource: "chat",
    role: "entries",
    parentTable: "chats",
    resourceColumn: "chat_id",
  }),
  currentTable("chats", "clanky"),
  resetOnlyTable("ssh_servers", "clanky"),
  currentTable("workspace_icons", "clanky"),
  currentTable("workspace_mcp_servers", "clanky"),
  currentTable("workspace_secrets", "clanky"),
  currentTable("workspaces", "clanky"),
  currentTable("execution_hosts", "clanky"),
  currentTable("preferences", "clanky"),
  currentTable("schema_migrations", "metadata"),
] as const;

const inventoryNames = new Set<string>();
for (const table of SCHEMA_TABLE_INVENTORY) {
  if (inventoryNames.has(table.name)) {
    throw new Error(`Duplicate schema table inventory entry: ${table.name}`);
  }
  inventoryNames.add(table.name);
}

const FRESH_SCHEMA_TABLE_NAMES = Object.freeze(
  SCHEMA_TABLE_INVENTORY.filter(
    (table) => table.expectedInFreshSchema,
  ).map((table) => table.name),
);
const FRESH_SCHEMA_TABLE_NAME_SET = new Set(FRESH_SCHEMA_TABLE_NAMES);
const INTROSPECTABLE_TABLE_NAMES = Object.freeze(
  SCHEMA_TABLE_INVENTORY.filter((table) => table.introspectable).map(
    (table) => table.name,
  ),
);
const RESETTABLE_TABLE_NAMES = Object.freeze(
  SCHEMA_TABLE_INVENTORY.filter((table) => table.resettable).map(
    (table) => table.name,
  ),
);
const INTROSPECTABLE_TABLE_NAME_SET = new Set(INTROSPECTABLE_TABLE_NAMES);

export function getFreshSchemaTableNames(): readonly string[] {
  return FRESH_SCHEMA_TABLE_NAMES;
}

export function getResettableTableNames(): readonly string[] {
  return RESETTABLE_TABLE_NAMES;
}

export function isIntrospectableTableName(tableName: string): boolean {
  return INTROSPECTABLE_TABLE_NAME_SET.has(tableName);
}

/**
 * Verifies that all current tables exist and that no unknown user table has
 * been introduced. Reset-only tables are retired and must not survive startup.
 */
export function assertSchemaInventory(db: Database): void {
  const actualTableNames = (
    db
      .query("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
  )
    .map((row) => row.name)
    .filter((name) => !name.startsWith("sqlite_"));
  const actualTableNameSet = new Set(actualTableNames);
  const expectedTableNames = getFreshSchemaTableNames();

  const missingTableNames = expectedTableNames.filter(
    (tableName) => !actualTableNameSet.has(tableName),
  );
  const unexpectedTableNames = actualTableNames.filter(
    (tableName) =>
      !FRESH_SCHEMA_TABLE_NAME_SET.has(tableName),
  );

  if (missingTableNames.length === 0 && unexpectedTableNames.length === 0) {
    return;
  }

  const details: string[] = [];
  if (missingTableNames.length > 0) {
    details.push(`missing tables: ${missingTableNames.join(", ")}`);
  }
  if (unexpectedTableNames.length > 0) {
    details.push(`unexpected tables: ${unexpectedTableNames.join(", ")}`);
  }
  throw new Error(`Database schema inventory mismatch (${details.join("; ")})`);
}
