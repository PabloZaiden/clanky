/**
 * Database migration bookkeeping for the consolidated Clanky schema.
 *
 * The schema created by `base-schema.ts` is promoted from the consolidated
 * version-56 production baseline. Versions 1-56 remain as no-op markers so a
 * new database has the same history as the existing production database. New
 * schema changes must append a real migration after `BASELINE_SCHEMA_VERSION`.
 * Table names accepted by `getTableColumns` are derived from
 * `schema-inventory.ts`.
 */

import type { Database } from "bun:sqlite";
import { createLogger } from "@pablozaiden/webapp/server";
import { isIntrospectableTableName } from "../schema-inventory";
import { chatRetentionSchema } from "../chat-retention-schema";
import { repairConsolidatedSchema } from "./consolidated-schema-repair";
import { getMessageAttachmentKind } from "@/shared/message-attachments";
import { isPersistedMessage } from "../transcripts/codec";
import { LEGACY_PROMPT_TEMPLATES } from "./legacy-prompt-templates";
import { migrateCollaboration } from "../collaboration-schema";
import { migrateCollaborationAdministration } from "./collaboration-administration";
import { migrateCollaborationDirectRoutes } from "./collaboration-direct-routes";
import { dropRetiredExecutionTables, retireExecutionTransport } from "./retire-execution-transport";
import { dropLegacyAutomationTables, renameAutomations } from "./rename-automations";
import { dropLegacyTaskTables, retireTasks, retireTaskPreferences } from "./retire-tasks";
import { migrateSshKeyAccess } from "./ssh-key-access";
import { removeTerminalBackends } from "./remove-terminal-backends";
import { removeCredentialEncryption } from "./remove-credential-encryption";
import { migrateInstallationIdentity } from "../installation-identity";
import { migrateMeshNodeIdentity } from "../mesh-node-identity";
import { migrateMeshTlsIdentities } from "../mesh-tls-store";
import { migrateServerConfiguration } from "../server-configuration";
import { prependQueuedMessages } from "@/core/chat-queued-messages";
import type { QueuedChatMessage } from "@/shared";

const log = createLogger("persistence:migrations");

export const BASELINE_SCHEMA_VERSION = 56;
const MULTI_RELAY_PAIRING_MIGRATION_VERSION = BASELINE_SCHEMA_VERSION + 7;
const RETIRE_EXECUTION_TRANSPORT_MIGRATION_VERSION = 91;
const RENAME_AUTOMATIONS_MIGRATION_VERSION = 93;
const RETIRE_TASKS_MIGRATION_VERSION = 94;

export interface Migration {
  version: number;
  name: string;
  up: (db: Database) => void;
  transactional?: boolean;
}

const HISTORICAL_MIGRATION_NAMES = [
  "add_chat_source_fields",
  "add_vnc_sessions",
  "add_agents",
  "add_agent_run_chat_id",
  "replace_port_forwards_with_previews",
  "add_private_sidebar_items",
  "add_chat_queued_messages",
  "add_archived_workspaces",
  "add_task_issue_number",
  "normalize_legacy_persisted_formats",
  "add_workspace_clanky_context",
  "add_clanky_context_api_keys",
  "add_agent_code",
  "add_chat_transcript_entries",
  "add_unified_transcript_payloads",
  "optimize_transcript_page_indexes",
  "remove_legacy_transcript_columns",
  "compact_database_after_transcript_cleanup",
  "add_agent_generation_chat",
  "add_mesh_identity_and_membership",
  "add_mesh_pairing_direction",
  "add_mesh_pairing_approvals",
  "add_mesh_sync_state",
  "add_mesh_pairing_member_snapshot",
  "add_mesh_takeover_claims",
  "add_mesh_takeover_signatures",
  "add_mesh_pairing_authority",
  "add_mesh_encryption_keys",
  "add_mesh_pairing_encryption_key",
  "add_mesh_pairing_request_encryption_key",
  "add_mesh_pairing_target_link",
  "add_mesh_instance_names",
  "add_workspace_execution_node",
  "add_chat_startup_stage",
  "simplify_mesh_transport_control_plane",
  "add_workspace_type",
  "add_mesh_endpoint_routing",
  "add_terminal_sessions",
  "normalize_legacy_managed_context_types",
  "add_provisioning_jobs",
  "add_execution_host_registry",
  "add_direct_execution_host_terminal_sessions",
  "make_vnc_sessions_execution_host_backed",
  "add_mesh_enrollment_tokens",
  "mesh_controller_worker_clean_break",
  "canonical_execution_host_bindings",
  "workspace_execution_targets",
  "mesh_worker_kill_nonces",
  "workspace_worker_enrollments",
  "add_mesh_worker_tls_identity",
  "add_workspace_worktree_capability",
  "add_mesh_peer_routes",
  "add_controller_relay_pairing",
  "add_execution_host_runtime_snapshots",
  "add_transcript_message_roles",
  "make_preview_sessions_execution_host_backed",
] as const;

export const migrations: Migration[] = [
  ...HISTORICAL_MIGRATION_NAMES.map(
    (name, index) => ({
      version: index + 1,
      name,
      up: () => {},
    }),
  ),
  {
    version: BASELINE_SCHEMA_VERSION + 1,
    name: "remove_vnc_sessions",
    up: (db) => {
      db.run("DROP TABLE IF EXISTS vnc_sessions");
    },
  },
  {
    version: BASELINE_SCHEMA_VERSION + 2,
    name: "remove_obsolete_mesh_and_ssh_tables",
    transactional: false,
    up: (db) => {
      db.run("PRAGMA foreign_keys = OFF");
      try {
        for (const tableName of [
          "mesh_sync_conflicts",
          "mesh_link_claims",
          "mesh_sync_cursors",
          "mesh_sync_outbox",
          "mesh_sync_checkpoints",
          "mesh_pairing_approvals",
          "mesh_pairing_requests",
          "mesh_links",
          "mesh_link_members",
          "mesh_nodes",
          "ssh_server_sessions",
        ]) {
          db.run(`DROP TABLE IF EXISTS ${tableName}`);
        }
      } finally {
        db.run("PRAGMA foreign_keys = ON");
      }
    },
  },
  {
    version: BASELINE_SCHEMA_VERSION + 3,
    name: "remove_mesh_grants_without_encryption_keys",
    up: (db) => {
      db.run(`
        DELETE FROM mesh_controller_grants
        WHERE controller_encryption_public_key IS NULL
          OR trim(controller_encryption_public_key) = ''
      `);
      db.run(`
        DELETE FROM mesh_worker_registrations
        WHERE worker_encryption_public_key IS NULL
          OR trim(worker_encryption_public_key) = ''
      `);
      db.run(`
        DELETE FROM mesh_node_identity
        WHERE encryption_public_key IS NULL
          OR trim(encryption_public_key) = ''
      `);
    },
  },
  {
    version: BASELINE_SCHEMA_VERSION + 4,
    name: "add_mesh_protocol_v5_metadata",
    up: (db) => {
      const addColumn = (tableName: string, columnName: string, definition: string): void => {
        if (
          tableExists(db, tableName)
          && !getMigrationTableColumns(db, tableName).includes(columnName)
        ) {
          db.run(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
        }
      };

      addColumn("mesh_worker_registrations", "worker_binary_version", "TEXT");
      addColumn(
        "mesh_worker_registrations",
        "worker_supported_protocol_versions_json",
        "TEXT NOT NULL DEFAULT '[1]'",
      );
      addColumn(
        "mesh_worker_registrations",
        "worker_preferred_protocol_version",
        "INTEGER NOT NULL DEFAULT 1",
      );
      addColumn(
        "mesh_worker_registrations",
        "worker_negotiated_protocol_version",
        "INTEGER NOT NULL DEFAULT 1",
      );
      addColumn(
        "mesh_worker_registrations",
        "worker_protocol_updated_at",
        "TEXT",
      );

      addColumn("mesh_controller_grants", "controller_binary_version", "TEXT");
      addColumn(
        "mesh_controller_grants",
        "controller_supported_protocol_versions_json",
        "TEXT NOT NULL DEFAULT '[1]'",
      );
      addColumn(
        "mesh_controller_grants",
        "controller_preferred_protocol_version",
        "INTEGER NOT NULL DEFAULT 1",
      );
      addColumn(
        "mesh_controller_grants",
        "controller_negotiated_protocol_version",
        "INTEGER NOT NULL DEFAULT 1",
      );
      addColumn(
        "mesh_controller_grants",
        "controller_protocol_updated_at",
        "TEXT",
      );

      addColumn("mesh_controller_relay_pairing", "relay_binary_version", "TEXT");
      addColumn(
        "mesh_controller_relay_pairing",
        "relay_supported_protocol_versions_json",
        "TEXT NOT NULL DEFAULT '[1]'",
      );
      addColumn(
        "mesh_controller_relay_pairing",
        "relay_preferred_protocol_version",
        "INTEGER NOT NULL DEFAULT 1",
      );
      addColumn(
        "mesh_controller_relay_pairing",
        "relay_negotiated_protocol_version",
        "INTEGER NOT NULL DEFAULT 1",
      );
      addColumn(
        "mesh_controller_relay_pairing",
        "relay_protocol_updated_at",
        "TEXT",
      );

      const hasRows = (tableName: string): boolean => {
        if (!tableExists(db, tableName)) {
          return false;
        }
        switch (tableName) {
          case "mesh_node_identity":
            return (db.query(
              "SELECT COUNT(*) AS count FROM mesh_node_identity",
            ).get() as { count: number }).count > 0;
          case "mesh_worker_registrations":
            return (db.query(
              "SELECT COUNT(*) AS count FROM mesh_worker_registrations",
            ).get() as { count: number }).count > 0;
          case "mesh_controller_grants":
            return (db.query(
              "SELECT COUNT(*) AS count FROM mesh_controller_grants",
            ).get() as { count: number }).count > 0;
          default:
            throw new Error(`Unknown Mesh state table: "${tableName}"`);
        }
      };
      const hadExistingMeshState = (
        hasRows("mesh_node_identity")
        || hasRows("mesh_worker_registrations")
        || hasRows("mesh_controller_grants")
      );
      db.run(`
        CREATE TABLE IF NOT EXISTS mesh_protocol_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          current_version INTEGER NOT NULL,
          migrated_from_version INTEGER,
          migrated_at TEXT,
          updated_at TEXT NOT NULL
        )
      `);
      const now = new Date().toISOString();
      db.run(`
        INSERT INTO mesh_protocol_state (
          singleton, current_version, migrated_from_version, migrated_at, updated_at
        ) VALUES (1, 5, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          current_version = 5,
          updated_at = excluded.updated_at
      `, [
        hadExistingMeshState ? 1 : null,
        hadExistingMeshState ? now : null,
        now,
      ]);
    },
  },
  {
    version: BASELINE_SCHEMA_VERSION + 5,
    name: "repair_consolidated_schema",
    up: repairConsolidatedSchema,
    transactional: false,
  },
  {
    version: BASELINE_SCHEMA_VERSION + 6,
    name: "normalize_mesh_protocol_v5_metadata",
    up: (db) => {
      const now = new Date().toISOString();
      const addColumn = (
        tableName: string,
        columnName: string,
        definition: string,
      ): void => {
        if (
          tableExists(db, tableName)
          && !getMigrationTableColumns(db, tableName).includes(columnName)
        ) {
          db.run(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
        }
      };
      if (tableExists(db, "mesh_worker_registrations")) {
        addColumn("mesh_worker_registrations", "worker_binary_version", "TEXT");
        addColumn(
          "mesh_worker_registrations",
          "worker_supported_protocol_versions_json",
          "TEXT NOT NULL DEFAULT '[5]'",
        );
        addColumn(
          "mesh_worker_registrations",
          "worker_preferred_protocol_version",
          "INTEGER NOT NULL DEFAULT 5",
        );
        addColumn(
          "mesh_worker_registrations",
          "worker_negotiated_protocol_version",
          "INTEGER NOT NULL DEFAULT 5",
        );
        addColumn(
          "mesh_worker_registrations",
          "worker_protocol_updated_at",
          "TEXT",
        );
        db.run(`
          UPDATE mesh_worker_registrations
          SET worker_supported_protocol_versions_json = '[5]',
              worker_preferred_protocol_version = 5,
              worker_negotiated_protocol_version = 5,
              worker_protocol_updated_at = COALESCE(
                worker_protocol_updated_at,
                ?
              )
        `, [now]);
      }
      if (tableExists(db, "mesh_controller_grants")) {
        addColumn("mesh_controller_grants", "controller_binary_version", "TEXT");
        addColumn(
          "mesh_controller_grants",
          "controller_supported_protocol_versions_json",
          "TEXT NOT NULL DEFAULT '[5]'",
        );
        addColumn(
          "mesh_controller_grants",
          "controller_preferred_protocol_version",
          "INTEGER NOT NULL DEFAULT 5",
        );
        addColumn(
          "mesh_controller_grants",
          "controller_negotiated_protocol_version",
          "INTEGER NOT NULL DEFAULT 5",
        );
        addColumn(
          "mesh_controller_grants",
          "controller_protocol_updated_at",
          "TEXT",
        );
        db.run(`
          UPDATE mesh_controller_grants
          SET controller_supported_protocol_versions_json = '[5]',
              controller_preferred_protocol_version = 5,
              controller_negotiated_protocol_version = 5,
              controller_protocol_updated_at = COALESCE(
                controller_protocol_updated_at,
                ?
              )
        `, [now]);
      }
      if (tableExists(db, "mesh_controller_relay_pairing")) {
        addColumn("mesh_controller_relay_pairing", "relay_binary_version", "TEXT");
        addColumn(
          "mesh_controller_relay_pairing",
          "relay_supported_protocol_versions_json",
          "TEXT NOT NULL DEFAULT '[5]'",
        );
        addColumn(
          "mesh_controller_relay_pairing",
          "relay_preferred_protocol_version",
          "INTEGER NOT NULL DEFAULT 5",
        );
        addColumn(
          "mesh_controller_relay_pairing",
          "relay_negotiated_protocol_version",
          "INTEGER NOT NULL DEFAULT 5",
        );
        addColumn(
          "mesh_controller_relay_pairing",
          "relay_protocol_updated_at",
          "TEXT",
        );
        db.run(`
          UPDATE mesh_controller_relay_pairing
          SET relay_supported_protocol_versions_json = '[5]',
              relay_preferred_protocol_version = 5,
              relay_negotiated_protocol_version = 5,
              relay_protocol_updated_at = COALESCE(
                relay_protocol_updated_at,
                ?
              )
          WHERE singleton = 1
        `, [now]);
      }
      if (tableExists(db, "mesh_protocol_state")) {
        db.run(`
          UPDATE mesh_protocol_state
          SET current_version = 5,
              updated_at = ?
          WHERE singleton = 1
        `, [now]);
      }
    },
  },
  {
    version: MULTI_RELAY_PAIRING_MIGRATION_VERSION,
    name: "add_named_controller_relays",
    up: migrateControllerRelays,
  },
  {
    version: MULTI_RELAY_PAIRING_MIGRATION_VERSION + 1,
    name: "add_owned_harness_conversation_bindings",
    up: (db) => {
      if (tableExists(db, "tasks") && !getMigrationTableColumns(db, "tasks").includes("session_binding_json")) {
        db.run("ALTER TABLE tasks ADD COLUMN session_binding_json TEXT");
      }
      if (tableExists(db, "chats") && !getTableColumns(db, "chats").includes("session_binding_json")) {
        db.run("ALTER TABLE chats ADD COLUMN session_binding_json TEXT");
      }
    },
  },
  {
    version: MULTI_RELAY_PAIRING_MIGRATION_VERSION + 2,
    name: "add_harness_activity_and_input_receipts",
    up: (db) => {
      if (tableExists(db, "tasks") && !getMigrationTableColumns(db, "tasks").includes("harness_state_json")) {
        db.run("ALTER TABLE tasks ADD COLUMN harness_state_json TEXT");
      }
      if (tableExists(db, "chats") && !getTableColumns(db, "chats").includes("harness_state_json")) {
        db.run("ALTER TABLE chats ADD COLUMN harness_state_json TEXT");
      }
    },
  },
  {
    version: MULTI_RELAY_PAIRING_MIGRATION_VERSION + 3,
    name: "add_durable_task_pending_input",
    up: (db) => {
      if (!tableExists(db, "tasks")) return;
      if (!getMigrationTableColumns(db, "tasks").includes("pending_input_json")) {
        db.run("ALTER TABLE tasks ADD COLUMN pending_input_json TEXT");
      }
      if (!getMigrationTableColumns(db, "tasks").includes("pending_prompt")) return;
      const pending = db.query<{ id: string }, []>(
        "SELECT id FROM tasks WHERE pending_prompt IS NOT NULL AND pending_input_json IS NULL",
      ).all();
      const update = db.query("UPDATE tasks SET pending_input_json = ? WHERE id = ? AND pending_input_json IS NULL");
      for (const row of pending) update.run(JSON.stringify({ id: crypto.randomUUID(), attachments: [] }), row.id);
    },
  },
  {
    version: MULTI_RELAY_PAIRING_MIGRATION_VERSION + 4,
    name: "select_explicit_workspace_harness_adapter",
    up: (db) => {
      if (!tableExists(db, "workspaces") || !getTableColumns(db, "workspaces").includes("server_settings")) return;
      const rows = db.query<{ id: string; server_settings: string }, []>("SELECT id, server_settings FROM workspaces").all();
      const update = db.query("UPDATE workspaces SET server_settings = ? WHERE id = ?");
      for (const row of rows) {
        let parsed: unknown;
        try { parsed = JSON.parse(row.server_settings); } catch (error) {
          log.warn("Cannot migrate corrupt workspace harness settings", { workspaceId: row.id, error: String(error) });
          continue;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          log.warn("Cannot migrate invalid workspace harness settings", { workspaceId: row.id });
          continue;
        }
        const settings = parsed as Record<string, unknown>;
        const agent = settings["agent"];
        if (!agent || typeof agent !== "object" || Array.isArray(agent)) {
          log.warn("Cannot migrate invalid workspace harness settings", { workspaceId: row.id });
          continue;
        }
        const record = agent as Record<string, unknown>;
        if (record["adapter"] !== undefined) continue;
        if (!["opencode", "copilot", "codex", "claude", "pi", "grok"].includes(String(record["provider"]))) {
          log.warn("Cannot migrate unknown workspace harness provider", { workspaceId: row.id });
          continue;
        }
        update.run(JSON.stringify({ ...settings, agent: { ...record, adapter: "acp" } }), row.id);
      }
    },
  },
  {
    version: 68,
    name: "add_mesh_harness_conversations",
    up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS mesh_harness_conversations (
        adapter TEXT NOT NULL, native_id TEXT NOT NULL,
        controller_node_id TEXT NOT NULL, workspace_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        binding_json TEXT NOT NULL, PRIMARY KEY(adapter, native_id)
      )`);
    },
  },
  {
    version: 69,
    name: "add_user_message_activity_indexes",
    up: (db) => {
      if (tableExists(db, "chat_transcript_entries")) {
        db.run(`
          CREATE INDEX IF NOT EXISTS idx_chat_transcript_entries_user_message_activity
          ON chat_transcript_entries(user_id, chat_id, timestamp DESC)
          WHERE kind = 'message' AND message_role = 'user'
        `);
      }
      if (tableExists(db, "task_transcript_entries")) {
        db.run(`
          CREATE INDEX IF NOT EXISTS idx_task_transcript_entries_user_message_activity
          ON task_transcript_entries(user_id, task_id, timestamp DESC)
          WHERE kind = 'message' AND message_role = 'user'
        `);
      }
    },
  },
  {
    version: 70,
    name: "add_workspace_scratchpad",
    up: (db) => {
      if (
        tableExists(db, "workspaces")
        && !getTableColumns(db, "workspaces").includes("scratchpad")
      ) {
        db.run("ALTER TABLE workspaces ADD COLUMN scratchpad TEXT NOT NULL DEFAULT ''");
      }
    },
  },
  {
    version: 71,
    name: "add_chat_name_as_branch",
    up: (db) => {
      if (
        tableExists(db, "chats")
        && !getTableColumns(db, "chats").includes("use_chat_name_as_branch")
      ) {
        db.run("ALTER TABLE chats ADD COLUMN use_chat_name_as_branch INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: 72,
    name: "add_workspace_icons",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS workspace_icons (
          workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL,
          mime_type TEXT NOT NULL CHECK (mime_type IN ('image/svg+xml', 'image/x-icon')),
          content BLOB NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);
      db.run(`
        CREATE INDEX IF NOT EXISTS idx_workspace_icons_user_id
        ON workspace_icons(user_id)
      `);
    },
  },
  {
    version: 73,
    name: "add_chat_selected_branch_worktree_mode",
    up: (db) => {
      if (
        tableExists(db, "chats")
        && !getTableColumns(db, "chats").includes("use_selected_branch_for_worktree")
      ) {
        db.run("ALTER TABLE chats ADD COLUMN use_selected_branch_for_worktree INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: 74,
    name: "add_worker_update_jobs",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS worker_update_jobs (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          config_json TEXT NOT NULL,
          state_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'running', 'completed', 'failed', 'interrupted')
          ),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);
      db.run(`
        CREATE TABLE IF NOT EXISTS worker_update_job_logs (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('stdout', 'stderr', 'system')),
          text TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          step TEXT CHECK (step IS NULL OR step IN ('update', 'restart')),
          FOREIGN KEY (job_id) REFERENCES worker_update_jobs(id) ON DELETE CASCADE
        )
      `);
      db.run(`
        CREATE INDEX IF NOT EXISTS idx_worker_update_jobs_user_updated
        ON worker_update_jobs(user_id, updated_at DESC, created_at DESC)
      `);
      db.run(`
        CREATE INDEX IF NOT EXISTS idx_worker_update_job_logs_job_timestamp
        ON worker_update_job_logs(job_id, timestamp ASC)
      `);
    },
  },
  {
    version: 75,
    name: "add_chat_state_revision",
    up: (db) => {
      if (!getTableColumns(db, "chats").includes("state_revision")) {
        db.run("ALTER TABLE chats ADD COLUMN state_revision INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: 76,
    name: "add_chat_trash",
    up: (db) => {
      if (!getTableColumns(db, "chats").includes("deleted_at")) {
        db.run("ALTER TABLE chats ADD COLUMN deleted_at TEXT");
      }
      db.run(`
        CREATE INDEX IF NOT EXISTS idx_chats_trash
        ON chats(user_id, deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL
      `);
    },
  },
  {
    version: 77,
    name: "add_worker_update_execution_outcomes",
    up: (db) => {
      const table = db.query(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get("worker_update_jobs") as { sql: string } | null;
      if (table?.sql.includes("'unconfirmed'")) return;
      db.exec(`
        CREATE TABLE worker_update_jobs_outcomes (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          config_json TEXT NOT NULL,
          state_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'connecting', 'running', 'verifying', 'completed',
              'not_started', 'connection_failed', 'failed', 'interrupted', 'unconfirmed')
          ),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO worker_update_jobs_outcomes
          SELECT id, user_id, config_json, state_json, status, created_at, updated_at
          FROM worker_update_jobs;
        CREATE TABLE worker_update_job_logs_outcomes (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('stdout', 'stderr', 'system')),
          text TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          step TEXT CHECK (step IS NULL OR step IN ('update', 'restart')),
          FOREIGN KEY (job_id) REFERENCES worker_update_jobs_outcomes(id) ON DELETE CASCADE
        );
        INSERT INTO worker_update_job_logs_outcomes
          SELECT id, job_id, source, text, timestamp, step FROM worker_update_job_logs;
        DROP TABLE worker_update_job_logs;
        DROP TABLE worker_update_jobs;
        ALTER TABLE worker_update_jobs_outcomes RENAME TO worker_update_jobs;
        ALTER TABLE worker_update_job_logs_outcomes RENAME TO worker_update_job_logs;
        CREATE INDEX idx_worker_update_jobs_user_updated
          ON worker_update_jobs(user_id, updated_at DESC, created_at DESC);
        CREATE INDEX idx_worker_update_job_logs_job_timestamp
          ON worker_update_job_logs(job_id, timestamp ASC);
      `);
    },
  },
  {
    version: 78,
    name: "add_transcript_image_preview_presence",
    up: (db) => {
      for (const resource of ["chat", "task", "agent_run"] as const) {
        const entriesTable = `${resource}_transcript_entries`;
        if (
          !tableExists(db, entriesTable)
          || getMigrationTableColumns(db, entriesTable).includes("tool_has_image_preview")
        ) {
          continue;
        }
        db.run(`
          ALTER TABLE ${entriesTable}
          ADD COLUMN tool_has_image_preview INTEGER NOT NULL DEFAULT 0
          CHECK (tool_has_image_preview IN (0, 1))
        `);
        db.run(`
          UPDATE ${entriesTable}
          SET tool_has_image_preview = EXISTS (
            SELECT 1 FROM json_each(
              CASE WHEN json_valid(tool_extras) THEN tool_extras ELSE '[]' END
            ) AS extra
            WHERE CASE WHEN extra.type = 'object' THEN
              json_extract(extra.value, '$.type') = 'image_preview'
              AND json_type(extra.value, '$.image.data') = 'text'
              AND length(json_extract(extra.value, '$.image.data')) > 0
            ELSE 0 END
          )
          WHERE kind = 'tool' AND tool_extras IS NOT NULL
        `);
      }
    },
  },
  {
    version: 79,
    name: "add_conversation_attachment_locations",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS conversation_attachment_locations (
          user_id TEXT NOT NULL,
          context_kind TEXT NOT NULL CHECK (context_kind IN ('chat', 'task')),
          context_id TEXT NOT NULL,
          location_id TEXT NOT NULL,
          execution_host_json TEXT NOT NULL,
          directory TEXT NOT NULL,
          PRIMARY KEY (user_id, context_kind, context_id, location_id),
          FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE
        )
      `);
      if (!getMigrationTableColumns(db, "tasks").includes("initial_attachments_json")) {
        db.run("ALTER TABLE tasks ADD COLUMN initial_attachments_json TEXT");
      }
    },
  },
  {
    version: 80,
    name: "index_transcript_file_attachments",
    up: (db) => {
      for (const resource of ["chat", "task", "agent_run"] as const) {
        const entriesTable = `${resource}_transcript_entries`;
        const resourceColumn = `${resource}_id`;
        if (!getMigrationTableColumns(db, entriesTable).includes("message_has_files")) {
          db.run(`ALTER TABLE ${entriesTable} ADD COLUMN message_has_files INTEGER NOT NULL DEFAULT 0 CHECK (message_has_files IN (0, 1))`);
        }
        const read = db.query<{ rowid: number; payload: string }, [number]>(`
          SELECT rowid, payload FROM ${entriesTable}
          WHERE kind = 'message' AND rowid > ? ORDER BY rowid LIMIT 1
        `);
        const write = db.query(`UPDATE ${entriesTable} SET message_has_files = ? WHERE rowid = ?`);
        let after = 0;
        for (let row = read.get(after); row; row = read.get(after)) {
          let hasFiles = true;
          try {
            const message: unknown = JSON.parse(row.payload);
            if (!isPersistedMessage(message)) throw new Error("Invalid saved message.");
            hasFiles = message.attachments?.some((attachment) => getMessageAttachmentKind(attachment) === "file") ?? false;
          } catch (error) {
            log.warn("Could not classify saved attachments; retaining the message for validation", {
              resource, rowid: row.rowid, error: String(error),
            });
          }
          write.run(hasFiles ? 1 : 0, row.rowid);
          after = row.rowid;
        }
        db.run(`
          CREATE INDEX IF NOT EXISTS idx_${entriesTable}_file_attachments
          ON ${entriesTable} (${resourceColumn}, user_id, timestamp, sequence, kind, entry_id)
          WHERE message_has_files = 1
        `);
      }
    },
  },
  {
    version: 81,
    name: "persist_code_preview_cleanup_ownership",
    up: (db) => {
      if (!getTableColumns(db, "preview_sessions").includes("code_cleanup_json")) {
        db.run("ALTER TABLE preview_sessions ADD COLUMN code_cleanup_json TEXT");
      }
    },
  },
  {
    version: 82,
    name: "track_all_unfinished_native_messages",
    up: (db) => {
      db.run(`
        UPDATE chats
        SET harness_state_json = json_remove(
          json_set(harness_state_json, '$.unfinishedMessages', json_object(
            'nativeId', json_extract(harness_state_json, '$.unfinishedMessage.nativeId'),
            'messageIds', json_array(json_extract(harness_state_json, '$.unfinishedMessage.messageId'))
          )),
          '$.unfinishedMessage'
        )
        WHERE CASE WHEN json_valid(harness_state_json) THEN
          json_type(harness_state_json, '$.unfinishedMessage') IS NOT NULL
          AND json_type(harness_state_json, '$.unfinishedMessages') IS NULL
        ELSE 0 END
      `);
    },
  },
  {
    version: 83,
    name: "copy_global_prompt_templates_to_users",
    up: (db) => {
      const users = db.query("SELECT id FROM webapp_users").all() as Array<{ id: string }>;
      const insert = db.prepare(`
        INSERT INTO preferences (key, user_id, value)
        VALUES ('promptTemplates', ?, ?)
        ON CONFLICT(key, user_id) DO NOTHING
      `);
      const templatesJson = JSON.stringify(LEGACY_PROMPT_TEMPLATES);

      for (const user of users) {
        insert.run(user.id, templatesJson);
      }
    },
  },
  {
    version: 84,
    name: "mesh_v7_trusted_tls_rollout",
    up: (db) => {
      db.run(
        "UPDATE mesh_protocol_state SET current_version = 7, updated_at = ? WHERE singleton = 1 AND current_version != 7",
        [new Date().toISOString()],
      );
    },
  },
  {
    version: 85,
    name: "persist_native_token_usage",
    up: (db) => {
      for (const table of ["chats", "tasks", "agent_runs"]) {
        if (!getMigrationTableColumns(db, table).includes("usage_json")) {
          db.run(`ALTER TABLE ${table} ADD COLUMN usage_json TEXT`);
        }
      }
      db.run(`CREATE TABLE IF NOT EXISTS harness_usage (
        user_id TEXT NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE,
        source_key TEXT NOT NULL,
        chat_id TEXT REFERENCES chats(id) ON DELETE SET NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
        snapshot_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('current', 'stale')),
        PRIMARY KEY (user_id, source_key),
        CHECK (chat_id IS NOT NULL OR task_id IS NOT NULL)
      )`);
      db.run("CREATE INDEX IF NOT EXISTS idx_harness_usage_chat ON harness_usage(user_id, chat_id)");
      db.run("CREATE INDEX IF NOT EXISTS idx_harness_usage_task ON harness_usage(user_id, task_id)");
      db.run(`CREATE TRIGGER IF NOT EXISTS delete_standalone_chat_usage
        BEFORE DELETE ON chats BEGIN
          DELETE FROM harness_usage WHERE chat_id = OLD.id AND task_id IS NULL;
        END`);
    },
  },
  {
    version: 86,
    name: "add_workspace_collaboration",
    up: migrateCollaboration,
  },
  {
    version: 87,
    name: "add_collaboration_workspace_permissions",
    up: (db) => {
      if (!getTableColumns(db, "collaboration_memberships").includes("permission")) {
        db.run("ALTER TABLE collaboration_memberships ADD COLUMN permission TEXT NOT NULL DEFAULT 'work' CHECK(permission IN ('read', 'work'))");
      }
      if (!getTableColumns(db, "collaboration_invitation_workspaces").includes("permission")) {
        db.run("ALTER TABLE collaboration_invitation_workspaces ADD COLUMN permission TEXT NOT NULL DEFAULT 'work' CHECK(permission IN ('read', 'work'))");
      }
    },
  },
  {
    version: 88,
    name: "add_collaboration_workspace_administration",
    transactional: false,
    up: migrateCollaborationAdministration,
  },
  {
    version: 89,
    name: "add_direct_collaboration_routes",
    transactional: false,
    up: migrateCollaborationDirectRoutes,
  },
  {
    version: 90,
    name: "persist_harness_subagent_transcripts",
    up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS harness_subagents (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE,
        chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
        task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
        source_key TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(user_id, source_key),
        CHECK ((chat_id IS NOT NULL) != (task_id IS NOT NULL))
      )`);
      db.run("CREATE INDEX IF NOT EXISTS idx_subagents_chat ON harness_subagents(user_id, chat_id, created_at DESC, id DESC)");
      db.run("CREATE INDEX IF NOT EXISTS idx_subagents_task ON harness_subagents(user_id, task_id, created_at DESC, id DESC)");
      db.run(`CREATE TABLE IF NOT EXISTS subagent_transcript_entries (
        subagent_id TEXT NOT NULL REFERENCES harness_subagents(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('message', 'tool', 'log')),
        timestamp TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        payload TEXT NOT NULL,
        message_role TEXT,
        tool_name TEXT,
        tool_status TEXT,
        tool_input TEXT,
        tool_output TEXT,
        tool_extras TEXT,
        tool_has_image_preview INTEGER NOT NULL DEFAULT 0,
        message_has_files INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (subagent_id, entry_id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS subagent_transcript_meta (
        subagent_id TEXT PRIMARY KEY REFERENCES harness_subagents(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        revision TEXT NOT NULL,
        entry_count INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db.run("CREATE INDEX IF NOT EXISTS idx_subagent_entries_page ON subagent_transcript_entries(subagent_id, user_id, timestamp, sequence, entry_id)");
      db.run("CREATE INDEX IF NOT EXISTS idx_subagent_responses ON subagent_transcript_entries(subagent_id, user_id, message_role, timestamp, sequence, entry_id)");
    },
  },
  {
    version: RETIRE_EXECUTION_TRANSPORT_MIGRATION_VERSION,
    name: "retire_legacy_execution_transport",
    transactional: false,
    up: retireExecutionTransport,
  },
  {
    version: 92,
    name: "persist_controller_tls_trust",
    up: (db) => {
      for (const column of ["controller_tls_certificate", "controller_tls_fingerprint"]) {
        if (!getTableColumns(db, "mesh_controller_grants").includes(column)) {
          db.run(`ALTER TABLE mesh_controller_grants ADD COLUMN ${column} TEXT`);
        }
      }
    },
  },
  {
    version: RENAME_AUTOMATIONS_MIGRATION_VERSION,
    name: "rename_agents_to_automations",
    up: renameAutomations,
  },
  {
    version: RETIRE_TASKS_MIGRATION_VERSION,
    name: "retire_tasks",
    transactional: false,
    up: retireTasks,
  },
  {
    version: 95,
    name: "add_chat_planning_kickoff",
    up: (db) => {
      const columns = getTableColumns(db, "chats");
      if (!columns.includes("start_with_plan")) {
        db.run("ALTER TABLE chats ADD COLUMN start_with_plan INTEGER NOT NULL DEFAULT 0");
      }
      if (!columns.includes("planning_kickoff_message_id")) {
        db.run("ALTER TABLE chats ADD COLUMN planning_kickoff_message_id TEXT");
      }
    },
  },
  {
    version: 96,
    name: "retire_task_preferences",
    up: retireTaskPreferences,
  },
  {
    version: 97,
    name: "add_execution_host_chat_adapter",
    up: (db) => {
      db.run("ALTER TABLE chats ADD COLUMN harness_adapter TEXT");
      db.run(`
        UPDATE chats SET harness_adapter = CASE model_provider_id
          WHEN 'copilot' THEN 'copilot'
          WHEN 'codex' THEN 'codex'
          WHEN 'opencode' THEN 'opencode2'
        END WHERE source_kind = 'execution_host'
      `);
    },
  },
  {
    version: 98,
    name: "add_chat_status_transition_timestamp",
    up: (db) => {
      if (!getTableColumns(db, "chats").includes("last_status_changed_at")) {
        db.run("ALTER TABLE chats ADD COLUMN last_status_changed_at TEXT");
      }
    },
  },
  {
    version: 99,
    name: "add_scoped_ssh_agent_key_access",
    up: migrateSshKeyAccess,
  },
  {
    version: 100,
    name: "add_oauth_registered_clients",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS webapp_oauth_clients (
          issuer TEXT NOT NULL, client_id TEXT NOT NULL, data TEXT NOT NULL,
          expires_at REAL NOT NULL, authorized INTEGER NOT NULL DEFAULT 0 CHECK (authorized IN (0, 1)),
          PRIMARY KEY (issuer, client_id)
        );
        CREATE INDEX IF NOT EXISTS webapp_oauth_clients_expiry ON webapp_oauth_clients(expires_at);
        CREATE INDEX IF NOT EXISTS webapp_oauth_clients_pending ON webapp_oauth_clients(issuer, authorized);
      `);
    },
  },
  {
    version: 101,
    name: "add_html_renders",
    up: (db) => {
      db.exec(`
        CREATE TABLE html_renders (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          height INTEGER NOT NULL,
          html TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX html_renders_chat ON html_renders(chat_id, user_id);
      `);
    },
  },
  {
    version: 102,
    name: "persist_pending_worker_revocations",
    up: (db) => {
      db.exec(`
        CREATE TABLE mesh_worker_revocations (
          id TEXT PRIMARY KEY,
          local_user_id TEXT NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE,
          worker_node_id TEXT NOT NULL,
          registration_json TEXT NOT NULL,
          UNIQUE(local_user_id, worker_node_id)
        );
      `);
    },
  },
  {
    version: 103,
    name: "add_repository_groups",
    up: (db) => {
      db.exec(`
        ALTER TABLE workspaces ADD COLUMN repository_bases_json TEXT;
        ALTER TABLE chats ADD COLUMN worktree_group_json TEXT;
        ALTER TABLE automation_runs ADD COLUMN worktree_group_json TEXT;
        ALTER TABLE automations ADD COLUMN repository_bases_json TEXT;
      `);
    },
  },
  {
    version: 104,
    name: "remove_revoked_global_worker_registrations",
    up: (db) => {
      const missing = db.query<{ local_user_id: string; worker_node_id: string }, []>(`
        SELECT registration.* FROM mesh_worker_registrations registration
        JOIN webapp_users owner ON owner.id = registration.local_user_id
        WHERE registration.registration_scope = 'global' AND registration.grant_status = 'revoked'
          AND NOT EXISTS (
            SELECT 1 FROM mesh_worker_revocations pending
            WHERE pending.local_user_id = registration.local_user_id
              AND pending.worker_node_id = registration.worker_node_id
          )
      `).all();
      const insert = db.query(`
        INSERT INTO mesh_worker_revocations (id, local_user_id, worker_node_id, registration_json)
        VALUES (?, ?, ?, ?)
      `);
      for (const row of missing) {
        insert.run(crypto.randomUUID(), row.local_user_id, row.worker_node_id, JSON.stringify(row));
      }
      db.run("DELETE FROM mesh_worker_registrations WHERE registration_scope = 'global' AND grant_status = 'revoked'");
    },
  },
  {
    version: 105,
    name: "remove_terminal_backends",
    up: removeTerminalBackends,
  },
  {
    version: 106,
    name: "record_mesh_protocol_v8",
    up(db) {
      db.run(
        "UPDATE mesh_protocol_state SET current_version = 8, updated_at = ? WHERE singleton = 1 AND current_version = 7",
        [new Date().toISOString()],
      );
    },
  },
  {
    version: 107,
    name: "remove_credential_encryption",
    up: removeCredentialEncryption,
  },
  {
    version: 108,
    name: "persist_installation_and_mesh_identity",
    up(db) {
      migrateInstallationIdentity(db);
      migrateMeshNodeIdentity(db);
    },
  },
  {
    version: 109,
    name: "persist_mesh_tls_identities",
    up: migrateMeshTlsIdentities,
  },
  {
    version: 110,
    name: "persist_server_configuration",
    up: migrateServerConfiguration,
  },
  {
    version: 111,
    name: "add_p384_crypto_migration_columns",
    up(db) {
      if (tableExists(db, "mesh_worker_registrations") && !getTableColumns(db, "mesh_worker_registrations").includes("controller_key_confirmed_fingerprint")) {
        db.run("ALTER TABLE mesh_worker_registrations ADD COLUMN controller_key_confirmed_fingerprint TEXT");
      }
      if (tableExists(db, "mesh_controller_grants") && !getTableColumns(db, "mesh_controller_grants").includes("worker_key_confirmed_fingerprint")) {
        db.run("ALTER TABLE mesh_controller_grants ADD COLUMN worker_key_confirmed_fingerprint TEXT");
      }
      if (tableExists(db, "mesh_controller_relays") && !getTableColumns(db, "mesh_controller_relays").includes("controller_key_confirmed_fingerprint")) {
        db.run("ALTER TABLE mesh_controller_relays ADD COLUMN controller_key_confirmed_fingerprint TEXT");
      }
      if (tableExists(db, "collaboration_guests") && !getTableColumns(db, "collaboration_guests").includes("controller_key_confirmed_fingerprint")) {
        db.run("ALTER TABLE collaboration_guests ADD COLUMN controller_key_confirmed_fingerprint TEXT");
      }
      if (tableExists(db, "collaboration_connections") && !getTableColumns(db, "collaboration_connections").includes("local_key_confirmed_fingerprint")) {
        db.run("ALTER TABLE collaboration_connections ADD COLUMN local_key_confirmed_fingerprint TEXT");
      }
      if (tableExists(db, "mesh_protocol_state")) {
        db.run(
          "UPDATE mesh_protocol_state SET current_version = 9, updated_at = ? WHERE singleton = 1 AND current_version = 8",
          [new Date().toISOString()],
        );
      }
    },
  },
  {
    version: 112,
    name: "add_workspace_mcp_servers",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS workspace_mcp_servers (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          url TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          auth_mode TEXT NOT NULL CHECK (auth_mode IN ('none', 'bearer', 'basic_pat', 'custom_headers', 'oauth')),
          oauth_config_json TEXT,
          credentials_json TEXT,
          token_version INTEGER NOT NULL DEFAULT 0,
          token_expires_at TEXT,
          status TEXT NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected', 'pending_auth', 'connected', 'auth_required', 'error')),
          last_error TEXT,
          last_verified_at TEXT,
          tools_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(workspace_id, name)
        );
        CREATE INDEX IF NOT EXISTS idx_workspace_mcp_servers_workspace
          ON workspace_mcp_servers(workspace_id, user_id, created_at ASC, id ASC);
      `);
    },
  },
  {
    version: 113,
    name: "add_workspace_mcp_stdio",
    up(db) {
      const columns = getTableColumns(db, "workspace_mcp_servers");
      if (!columns.includes("transport")) {
        db.run("ALTER TABLE workspace_mcp_servers ADD COLUMN transport TEXT NOT NULL DEFAULT 'http' CHECK (transport IN ('http', 'stdio'))");
      }
      if (!columns.includes("stdio_config_json")) {
        db.run("ALTER TABLE workspace_mcp_servers ADD COLUMN stdio_config_json TEXT");
      }
    },
  },
  {
    version: 114,
    name: "add_worker_update_skipped_active_status",
    up(db) {
      const table = db.query(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get("worker_update_jobs") as { sql: string } | null;
      if (!table || table.sql.includes("'skipped_active'")) return;
      db.exec(`
        CREATE TABLE worker_update_jobs_skipped_active (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          config_json TEXT NOT NULL,
          state_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'connecting', 'running', 'verifying', 'completed',
              'not_started', 'skipped_active', 'connection_failed', 'failed', 'interrupted', 'unconfirmed')
          ),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO worker_update_jobs_skipped_active
          SELECT id, user_id, config_json, state_json, status, created_at, updated_at
          FROM worker_update_jobs;
        CREATE TABLE worker_update_job_logs_skipped_active (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('stdout', 'stderr', 'system')),
          text TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          step TEXT CHECK (step IS NULL OR step IN ('update', 'restart')),
          FOREIGN KEY (job_id) REFERENCES worker_update_jobs_skipped_active(id) ON DELETE CASCADE
        );
        INSERT INTO worker_update_job_logs_skipped_active
          SELECT id, job_id, source, text, timestamp, step FROM worker_update_job_logs;
        DROP TABLE worker_update_job_logs;
        DROP TABLE worker_update_jobs;
        ALTER TABLE worker_update_jobs_skipped_active RENAME TO worker_update_jobs;
        ALTER TABLE worker_update_job_logs_skipped_active RENAME TO worker_update_job_logs;
        CREATE INDEX idx_worker_update_jobs_user_updated
          ON worker_update_jobs(user_id, updated_at DESC, created_at DESC);
        CREATE INDEX idx_worker_update_job_logs_job_timestamp
          ON worker_update_job_logs(job_id, timestamp ASC);
      `);
    },
  },
  {
    version: 115,
    name: "migrate_provider_limit_pending_input_to_queued_messages",
    up(db) {
      migrateProviderLimitPendingInputs(db);
    },
  },
  {
    version: 116,
    name: "add_attachment_blobs",
    up(db) {
      db.exec(`
        CREATE TABLE attachment_blobs (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE,
          scope_kind TEXT NOT NULL CHECK (scope_kind IN ('chat', 'automation')),
          scope_id TEXT NOT NULL,
          filename TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size INTEGER NOT NULL CHECK (size >= 0),
          bytes_written INTEGER NOT NULL DEFAULT 0 CHECK (bytes_written >= 0),
          chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
          sha256 TEXT,
          state TEXT NOT NULL CHECK (state IN ('uploading', 'staged', 'attached')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          expires_at TEXT
        );

        CREATE INDEX idx_attachment_blobs_user_scope
          ON attachment_blobs(user_id, scope_kind, scope_id, state);

        CREATE INDEX idx_attachment_blobs_expires
          ON attachment_blobs(expires_at) WHERE expires_at IS NOT NULL;

        CREATE TABLE attachment_blob_chunks (
          blob_id TEXT NOT NULL REFERENCES attachment_blobs(id) ON DELETE CASCADE,
          chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
          byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
          data BLOB NOT NULL,
          PRIMARY KEY (blob_id, chunk_index)
        );

        CREATE TABLE attachment_blob_refs (
          blob_id TEXT NOT NULL REFERENCES attachment_blobs(id) ON DELETE CASCADE,
          owner_kind TEXT NOT NULL CHECK (owner_kind IN ('chat', 'automation_run')),
          owner_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (blob_id, owner_kind, owner_id)
        );

        CREATE INDEX idx_attachment_blob_refs_owner
          ON attachment_blob_refs(owner_kind, owner_id);
      `);
    },
  },
  {
    version: 117,
    name: "add_mesh_worker_display_name",
    up(db) {
      if (
        tableExists(db, "mesh_worker_registrations")
        && !getTableColumns(db, "mesh_worker_registrations").includes("display_name")
      ) {
        db.run("ALTER TABLE mesh_worker_registrations ADD COLUMN display_name TEXT");
      }
    },
  },
  {
    version: 118,
    name: "add_worktree_branch_created",
    up(db) {
      if (
        tableExists(db, "chats")
        && !getTableColumns(db, "chats").includes("worktree_working_branch_created")
      ) {
        db.run("ALTER TABLE chats ADD COLUMN worktree_working_branch_created INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: 119,
    name: "add_chat_live_voice_global",
    up(db) {
      if (
        tableExists(db, "chats")
        && !getTableColumns(db, "chats").includes("is_live_voice_global")
      ) {
        db.run("ALTER TABLE chats ADD COLUMN is_live_voice_global INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: 120,
    name: "add_chat_parent_chat_id",
    up(db) {
      if (
        tableExists(db, "chats")
        && !getTableColumns(db, "chats").includes("parent_chat_id")
      ) {
        db.run("ALTER TABLE chats ADD COLUMN parent_chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE");
      }
      if (tableExists(db, "chats")) {
        db.run(`
          CREATE INDEX IF NOT EXISTS idx_chats_parent_chat_id
          ON chats(user_id, parent_chat_id) WHERE parent_chat_id IS NOT NULL
        `);
      }
    },
  },
  {
    version: 121,
    name: "add_workspace_agent_instructions",
    up(db) {
      if (!tableExists(db, "workspaces")) {
        return;
      }
      const columns = getTableColumns(db, "workspaces");
      if (!columns.includes("agent_instructions")) {
        db.run("ALTER TABLE workspaces ADD COLUMN agent_instructions TEXT NOT NULL DEFAULT ''");
      }
      if (!columns.includes("include_user_instructions")) {
        db.run("ALTER TABLE workspaces ADD COLUMN include_user_instructions INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: 122,
    name: "add_workspace_secrets",
    up(db) {
      db.run(`
        CREATE TABLE IF NOT EXISTS workspace_secrets (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL,
          name TEXT NOT NULL,
          value TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(workspace_id, name)
        )
      `);
      db.run(`
        CREATE INDEX IF NOT EXISTS idx_workspace_secrets_workspace
        ON workspace_secrets(workspace_id, user_id, name ASC, id ASC)
      `);
    },
  },
  {
    version: 123,
    name: "retain_compact_chat_history_and_turn_stats",
    up(db) {
      for (const statement of chatRetentionSchema("sqlite")) db.run(statement);
    },
  },
];

function parseLegacyPendingInput(value: unknown): QueuedChatMessage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const id = typeof record["id"] === "string" && record["id"].length > 0 ? record["id"] : null;
  const content = typeof record["content"] === "string" ? record["content"] : null;
  if (!id || content === null) {
    return null;
  }
  const createdAt = typeof record["createdAt"] === "string" && record["createdAt"].length > 0
    ? record["createdAt"]
    : new Date().toISOString();
  const attachments = Array.isArray(record["attachments"])
    ? record["attachments"] as QueuedChatMessage["attachments"]
    : undefined;
  const clientId = typeof record["clientId"] === "string" && record["clientId"].length > 0
    ? record["clientId"]
    : undefined;
  if (content.trim().length === 0 && (!attachments || attachments.length === 0)) {
    return null;
  }
  return {
    id,
    content,
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    createdAt,
    ...(clientId ? { clientId } : {}),
  };
}

function migrateProviderLimitPendingInputs(db: Database): void {
  if (!tableExists(db, "chats")) {
    return;
  }
  const columns = getTableColumns(db, "chats");
  if (!columns.includes("harness_state_json") || !columns.includes("queued_messages")) {
    return;
  }
  const rows = db.query(
    "SELECT id, harness_state_json, queued_messages FROM chats WHERE harness_state_json IS NOT NULL",
  ).all() as Array<{ id: string; harness_state_json: string; queued_messages: string | null }>;

  for (const row of rows) {
    let harness: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.harness_state_json) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      harness = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    let harnessChanged = false;
    let queueChanged = false;
    let existingQueue: QueuedChatMessage[] = [];
    if (row.queued_messages) {
      try {
        const parsedQueue = JSON.parse(row.queued_messages) as unknown;
        if (Array.isArray(parsedQueue)) {
          existingQueue = parsedQueue as QueuedChatMessage[];
        }
      } catch {
        existingQueue = [];
      }
    }

    const providerLimit = harness["providerLimit"];
    if (providerLimit && typeof providerLimit === "object" && !Array.isArray(providerLimit)) {
      const limitRecord = providerLimit as Record<string, unknown>;
      if ("pendingInput" in limitRecord) {
        const migrated = parseLegacyPendingInput(limitRecord["pendingInput"]);
        delete limitRecord["pendingInput"];
        harnessChanged = true;
        if (migrated) {
          existingQueue = prependQueuedMessages(existingQueue, [migrated]) ?? existingQueue;
          queueChanged = true;
        }
      }
    }

    const deferredTurn = harness["deferredTurn"];
    if (deferredTurn && typeof deferredTurn === "object" && !Array.isArray(deferredTurn)) {
      const deferredRecord = deferredTurn as Record<string, unknown>;
      if ("pendingInput" in deferredRecord || "preserveContinuation" in deferredRecord) {
        const migrated = parseLegacyPendingInput(deferredRecord["pendingInput"]);
        const currentRequeue = Array.isArray(deferredRecord["requeueOnLimit"])
          ? deferredRecord["requeueOnLimit"] as QueuedChatMessage[]
          : [];
        if (migrated && currentRequeue.length === 0) {
          deferredRecord["requeueOnLimit"] = [migrated];
        }
        delete deferredRecord["pendingInput"];
        delete deferredRecord["preserveContinuation"];
        harnessChanged = true;
      }
    }

    if (harnessChanged || queueChanged) {
      db.run(
        "UPDATE chats SET harness_state_json = ?, queued_messages = ? WHERE id = ?",
        [
          JSON.stringify(harness),
          queueChanged ? JSON.stringify(existingQueue) : row.queued_messages,
          row.id,
        ],
      );
    }
  }
}

function getMigrationTableColumns(db: Database, tableName: string): string[] {
  for (const legacyTable of [
    "mesh_controller_relay_pairing",
    "agents", "agent_runs", "agent_run_transcript_entries", "agent_run_transcript_meta",
    "tasks", "task_transcript_entries", "task_transcript_meta", "review_comments", "sessions",
  ] as const) {
    if (tableName === legacyTable) {
      // Historical migrations run against the immutable baseline's legacy names.
      const rows = db.query(`PRAGMA table_info(${legacyTable})`).all() as Array<{ name: string }>;
      return rows.map((row) => row.name);
    }
  }
  return getTableColumns(db, tableName);
}

function migrateControllerRelays(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS mesh_controller_relays (
      name TEXT PRIMARY KEY COLLATE NOCASE NOT NULL CHECK (length(trim(name)) > 0),
      is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
      relay_url TEXT NOT NULL UNIQUE,
      relay_public_key TEXT NOT NULL,
      relay_fingerprint TEXT NOT NULL UNIQUE,
      controller_node_id TEXT NOT NULL,
      controller_fingerprint TEXT NOT NULL,
      paired_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      relay_binary_version TEXT,
      relay_supported_protocol_versions_json TEXT NOT NULL DEFAULT '[7]',
      relay_preferred_protocol_version INTEGER NOT NULL DEFAULT 7,
      relay_negotiated_protocol_version INTEGER NOT NULL DEFAULT 7,
      relay_protocol_updated_at TEXT
    )
  `);
  db.run(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mesh_controller_relays_primary
      ON mesh_controller_relays(is_primary) WHERE is_primary = 1
  `);

  if (tableExists(db, "mesh_controller_relay_pairing")) {
    if (db.query("SELECT 1 FROM mesh_controller_relay_pairing LIMIT 1").get()) {
      const columns = getMigrationTableColumns(db, "mesh_controller_relay_pairing");
      for (const [columnName, definition] of [
        ["relay_binary_version", "TEXT"],
        ["relay_supported_protocol_versions_json", "TEXT NOT NULL DEFAULT '[7]'"],
        ["relay_preferred_protocol_version", "INTEGER NOT NULL DEFAULT 7"],
        ["relay_negotiated_protocol_version", "INTEGER NOT NULL DEFAULT 7"],
        ["relay_protocol_updated_at", "TEXT"],
      ] as const) {
        if (!columns.includes(columnName)) {
          db.run(`ALTER TABLE mesh_controller_relay_pairing ADD COLUMN ${columnName} ${definition}`);
        }
      }
      db.run(`
        INSERT INTO mesh_controller_relays (
          name, is_primary, relay_url, relay_public_key, relay_fingerprint,
          controller_node_id, controller_fingerprint, paired_at, updated_at,
          relay_binary_version, relay_supported_protocol_versions_json,
          relay_preferred_protocol_version, relay_negotiated_protocol_version,
          relay_protocol_updated_at
        )
        SELECT
          'default', 1, relay_url, relay_public_key, relay_fingerprint,
          controller_node_id, controller_fingerprint, paired_at, updated_at,
          relay_binary_version, relay_supported_protocol_versions_json,
          relay_preferred_protocol_version, relay_negotiated_protocol_version,
          relay_protocol_updated_at
        FROM mesh_controller_relay_pairing
      `);
    }
    db.run("DROP TABLE mesh_controller_relay_pairing");
  }

  if (tableExists(db, "mesh_enrollment_tokens")) {
    const columns = getTableColumns(db, "mesh_enrollment_tokens");
    if (!columns.includes("relay_url")) {
      db.run("ALTER TABLE mesh_enrollment_tokens ADD COLUMN relay_url TEXT");
    }
    if (!columns.includes("relay_fingerprint")) {
      db.run("ALTER TABLE mesh_enrollment_tokens ADD COLUMN relay_fingerprint TEXT");
    }
  }
}

export function tableExists(db: Database, tableName: string): boolean {
  const result = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | null;
  return result !== null;
}

export function getTableColumns(db: Database, tableName: string): string[] {
  if (!isIntrospectableTableName(tableName)) {
    throw new Error(`Unknown table name: "${tableName}"`);
  }
  const rows = db.query(`PRAGMA table_info(${tableName})`).all() as Array<{
    name: string;
  }>;
  return rows.map((row) => row.name);
}

export function ensureMigrationsTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);
}

function getAppliedVersions(db: Database): Set<number> {
  const rows = db
    .query("SELECT version FROM schema_migrations")
    .all() as Array<{ version: number }>;
  return new Set(rows.map((row) => row.version));
}

function getKnownMaximumVersion(): number {
  return migrations.reduce(
    (maximum, migration) => Math.max(maximum, migration.version),
    BASELINE_SCHEMA_VERSION,
  );
}

function assertMigrationDefinitions(): void {
  const versions = new Set<number>();
  for (const migration of migrations) {
    if (versions.has(migration.version)) {
      throw new Error(`Duplicate database migration version: ${migration.version}`);
    }
    versions.add(migration.version);
  }
  if (getKnownMaximumVersion() < BASELINE_SCHEMA_VERSION) {
    throw new Error("The migration list is below the consolidated schema baseline");
  }
}

/**
 * Rejects databases that cannot safely be treated as the consolidated
 * production baseline.
 */
export function assertSchemaBaseline(db: Database): void {
  if (!tableExists(db, "schema_migrations")) {
    const applicationTableCount = db
      .query(`
        SELECT COUNT(*) AS count
        FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
      `)
      .get() as { count: number };
    if (applicationTableCount.count > 0) {
      throw new Error(
        "Database has application tables but no schema_migrations table; " +
          "it predates the consolidated schema baseline and must be upgraded separately",
      );
    }
    return;
  }

  const version = getSchemaVersion(db);
  if (version > getKnownMaximumVersion()) {
    throw new Error(
      `Database schema version ${version} is newer than this application supports`,
    );
  }
  if (version > 0 && version < BASELINE_SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${version} is below the consolidated baseline ` +
        `${BASELINE_SCHEMA_VERSION}; refusing to mark an incomplete schema as current`,
    );
  }
}

function recordMigration(db: Database, migration: Migration): void {
  db.run(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
    [migration.version, migration.name, new Date().toISOString()],
  );
}

export function runMigrations(
  db: Database,
): number {
  assertMigrationDefinitions();
  assertSchemaBaseline(db);
  ensureMigrationsTable(db);

  const appliedVersions = getAppliedVersions(db);
  if (appliedVersions.has(RETIRE_TASKS_MIGRATION_VERSION)) {
    db.transaction(() => dropLegacyTaskTables(db))();
  }
  if (appliedVersions.has(RENAME_AUTOMATIONS_MIGRATION_VERSION)) {
    // The immutable baseline recreates the old empty tables on every startup.
    db.transaction(() => dropLegacyAutomationTables(db))();
  }
  if (appliedVersions.has(RETIRE_EXECUTION_TRANSPORT_MIGRATION_VERSION)) {
    // The immutable baseline recreates retired empty tables on startup.
    db.transaction(() => dropRetiredExecutionTables(db))();
  }
  if (
    appliedVersions.has(MULTI_RELAY_PAIRING_MIGRATION_VERSION)
    && tableExists(db, "mesh_controller_relay_pairing")
  ) {
    // The unchanged baseline schema recreates the retired table on startup.
    db.transaction(() => migrateControllerRelays(db))();
  }
  const pendingMigrations = migrations
    .filter((migration) => !appliedVersions.has(migration.version))
    .sort((left, right) => left.version - right.version);

  if (pendingMigrations.length === 0) {
    log.debug("No pending migrations");
    return 0;
  }

  log.info(`Running ${pendingMigrations.length} pending migration(s)...`);
  let appliedCount = 0;

  for (const migration of pendingMigrations) {
    log.info(`Applying migration ${migration.version}: ${migration.name}`);
    try {
      if (migration.transactional === false) {
        migration.up(db);
        recordMigration(db, migration);
      } else {
        const runMigration = db.transaction(() => {
          migration.up(db);
          recordMigration(db, migration);
        });
        runMigration();
      }
      appliedCount++;
      log.info(`Migration ${migration.version} applied successfully`);
    } catch (error) {
      log.error(`Failed to apply migration ${migration.version}: ${String(error)}`);
      throw error;
    }
  }

  log.info(`Applied ${appliedCount} migration(s)`);
  return appliedCount;
}

export function getSchemaVersion(db: Database): number {
  if (!tableExists(db, "schema_migrations")) {
    return 0;
  }
  const result = db
    .query("SELECT MAX(version) AS version FROM schema_migrations")
    .get() as { version: number | null };
  return result.version ?? 0;
}
