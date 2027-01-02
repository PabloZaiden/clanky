import type { SqlExecutor } from "./sql-connection";
import {
  CHAT_TURN_STATS_WORKSPACE_FINISHED_INDEX,
  chatRetentionIndexes,
  chatRetentionSchema,
} from "./chat-retention-schema";
import { automationWorkflowSchema } from "./automations/schema";
import { chatAgentProfileSchema } from "./chat-agent-bundles";
import {
  homeDispatchesSchema,
  migrateHomeDispatchDraftPostgres,
  migrateHomeDispatchPendingRemoteReleasePostgres,
  migrateHomeDispatchesPostgres,
} from "./home-dispatches";
import { liveVoiceContextsSchema, migrateLiveVoiceContextsPostgres } from "./live-voice-contexts";

export const CONTROLLER_POSTGRES_SCHEMA_VERSION = 134;

const attachmentSchemaV115 = (guard: "" | " IF NOT EXISTS") => ({
  blobs: `CREATE TABLE${guard} attachment_blobs (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL
      REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    scope_kind TEXT COLLATE "C" NOT NULL CHECK (scope_kind IN ('chat', 'automation', 'home_dispatch')),
    scope_id TEXT COLLATE "C" NOT NULL,
    filename TEXT COLLATE "C" NOT NULL,
    mime_type TEXT COLLATE "C" NOT NULL,
    size BIGINT NOT NULL CHECK (size >= 0),
    bytes_written BIGINT NOT NULL DEFAULT 0 CHECK (bytes_written >= 0),
    chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
    sha256 TEXT COLLATE "C",
    state TEXT COLLATE "C" NOT NULL CHECK (state IN ('uploading', 'staged', 'attached')),
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    expires_at TEXT COLLATE "C"
  )`,
  chunks: `CREATE TABLE${guard} attachment_blob_chunks (
    blob_id TEXT COLLATE "C" NOT NULL
      REFERENCES attachment_blobs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    byte_offset BIGINT NOT NULL CHECK (byte_offset >= 0),
    data BYTEA NOT NULL,
    PRIMARY KEY (blob_id, chunk_index)
  )`,
  refs: `CREATE TABLE${guard} attachment_blob_refs (
    blob_id TEXT COLLATE "C" NOT NULL
      REFERENCES attachment_blobs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    owner_kind TEXT COLLATE "C" NOT NULL CHECK (owner_kind IN ('chat', 'automation_run', 'home_dispatch')),
    owner_id TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY (blob_id, owner_kind, owner_id)
  )`,
  byScope: `CREATE INDEX${guard} idx_attachment_blobs_user_scope
    ON attachment_blobs(user_id, scope_kind, scope_id, state)`,
  byExpiry: `CREATE INDEX${guard} idx_attachment_blobs_expires
    ON attachment_blobs(expires_at) WHERE expires_at IS NOT NULL`,
  byOwner: `CREATE INDEX${guard} idx_attachment_blob_refs_owner
    ON attachment_blob_refs(owner_kind, owner_id)`,
});

const workspaceSecretsSchemaV121 = (guard: "" | " IF NOT EXISTS") => ({
  secrets: `CREATE TABLE${guard} workspace_secrets (
    id TEXT COLLATE "C" PRIMARY KEY,
    workspace_id TEXT COLLATE "C" NOT NULL
      REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    user_id TEXT COLLATE "C" NOT NULL
      REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    name TEXT COLLATE "C" NOT NULL,
    value TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    UNIQUE(workspace_id, name)
  )`,
  byWorkspace: `CREATE INDEX${guard} idx_workspace_secrets_workspace
    ON workspace_secrets(workspace_id, user_id, name ASC, id ASC)`,
});

const attachments = attachmentSchemaV115("");
const workspaceSecrets = workspaceSecretsSchemaV121("");

// Captured from an empty SQLite Controller database upgraded through version 112
// and initialized by the account store. No historical SQLite DDL runs here.
// Binary text collation keeps SQLite's ordinary comparisons and ordering;
// timestamps and JSON stay text, and flags remain integer 0/1.
const schema = [
  `CREATE TABLE webapp_users (
    id TEXT COLLATE "C" PRIMARY KEY,
    username TEXT COLLATE "C" NOT NULL UNIQUE,
    role TEXT COLLATE "C" NOT NULL,
    auth_version BIGINT NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    last_login_at TEXT COLLATE "C",
    disabled_at TEXT COLLATE "C",
    auth_initialized INTEGER NOT NULL DEFAULT 0
  )`,

  `CREATE TABLE webapp_passkeys (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL UNIQUE,
    name TEXT COLLATE "C" NOT NULL,
    credential_id TEXT COLLATE "C" NOT NULL UNIQUE,
    public_key BYTEA NOT NULL,
    counter BIGINT NOT NULL,
    device_type TEXT COLLATE "C" NOT NULL,
    backed_up INTEGER NOT NULL,
    transports TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    last_used_at TEXT COLLATE "C",
    FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE webapp_api_keys (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    name TEXT COLLATE "C" NOT NULL,
    prefix TEXT COLLATE "C" NOT NULL,
    token_hash TEXT COLLATE "C" NOT NULL UNIQUE,
    scopes TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    last_used_at TEXT COLLATE "C",
    expires_at TEXT COLLATE "C",
    kind TEXT COLLATE "C" NOT NULL DEFAULT 'user',
    managed_by TEXT COLLATE "C",
    FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    rowid BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE
  )`,

  `CREATE TABLE webapp_device_auth_requests (
    device_code_hash TEXT COLLATE "C" PRIMARY KEY,
    user_code TEXT COLLATE "C" NOT NULL UNIQUE,
    client_id TEXT COLLATE "C" NOT NULL,
    scope TEXT COLLATE "C" NOT NULL,
    status TEXT COLLATE "C" NOT NULL,
    approved_by_user_id TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    expires_at TEXT COLLATE "C" NOT NULL,
    FOREIGN KEY (approved_by_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE webapp_refresh_sessions (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    family_id TEXT COLLATE "C" NOT NULL,
    client_id TEXT COLLATE "C" NOT NULL,
    scope TEXT COLLATE "C" NOT NULL,
    refresh_token_hash TEXT COLLATE "C" NOT NULL UNIQUE,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    expires_at TEXT COLLATE "C" NOT NULL,
    last_used_at TEXT COLLATE "C",
    revoked_at TEXT COLLATE "C",
    FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE clanky_context_api_keys (
    user_id TEXT COLLATE "C" NOT NULL,
    workspace_id TEXT COLLATE "C" NOT NULL,
    context_type TEXT COLLATE "C" NOT NULL,
    context_id TEXT COLLATE "C" NOT NULL,
    api_key_id TEXT COLLATE "C" NOT NULL UNIQUE,
    generation BIGINT NOT NULL CHECK (generation > 0),
    created_at TEXT COLLATE "C" NOT NULL,
    revoked_at TEXT COLLATE "C",
    PRIMARY KEY (user_id, workspace_id, context_type, context_id, generation)
  )`,

  `CREATE TABLE preferences (
    key TEXT COLLATE "C" NOT NULL,
    user_id TEXT COLLATE "C" NOT NULL,
    value TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY (key, user_id)
  )`,

  `CREATE TABLE workspace_worker_enrollments (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    token_id TEXT COLLATE "C" NOT NULL UNIQUE,
    name TEXT COLLATE "C" NOT NULL,
    status TEXT COLLATE "C" NOT NULL CHECK (
      status IN ('pending', 'connected', 'claimed', 'attached', 'cancelled', 'expired', 'failed')
    ),
    worker_node_id TEXT COLLATE "C",
    workspace_id TEXT COLLATE "C" UNIQUE,
    claimed_by TEXT COLLATE "C",
    error_code TEXT COLLATE "C",
    error_message TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    expires_at TEXT COLLATE "C" NOT NULL,
    connected_at TEXT COLLATE "C",
    attached_at TEXT COLLATE "C",
    updated_at TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE mesh_controller_grants (
    controller_node_id TEXT COLLATE "C" NOT NULL,
    controller_instance_name TEXT COLLATE "C",
    controller_public_key TEXT COLLATE "C" NOT NULL,
    controller_fingerprint TEXT COLLATE "C" NOT NULL,
    controller_encryption_public_key TEXT COLLATE "C" NOT NULL,
    grant_status TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (grant_status IN ('active', 'revoked')),
    created_at TEXT COLLATE "C" NOT NULL DEFAULT to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
    updated_at TEXT COLLATE "C" NOT NULL DEFAULT to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
    controller_endpoint TEXT COLLATE "C",
    controller_tls_certificate TEXT COLLATE "C",
    controller_tls_fingerprint TEXT COLLATE "C",
    route_kind TEXT COLLATE "C" NOT NULL DEFAULT 'direct',
    relay_url TEXT COLLATE "C",
    relay_fingerprint TEXT COLLATE "C",
    controller_binary_version TEXT COLLATE "C",
    controller_supported_protocol_versions_json TEXT COLLATE "C" NOT NULL DEFAULT '[1]',
    controller_preferred_protocol_version INTEGER NOT NULL DEFAULT 1,
    controller_negotiated_protocol_version INTEGER NOT NULL DEFAULT 1,
    controller_protocol_updated_at TEXT COLLATE "C",
    worker_key_confirmed_fingerprint TEXT COLLATE "C",
    PRIMARY KEY (controller_node_id)
  )`,

  `CREATE TABLE mesh_enrollment_tokens (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    token_hash TEXT COLLATE "C" NOT NULL UNIQUE,
    name TEXT COLLATE "C" NOT NULL,
    controller_node_id TEXT COLLATE "C" NOT NULL,
    controller_fingerprint TEXT COLLATE "C" NOT NULL,
    purpose TEXT COLLATE "C" NOT NULL DEFAULT 'global',
    workspace_worker_enrollment_id TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    expires_at TEXT COLLATE "C" NOT NULL,
    consumed_at TEXT COLLATE "C",
    relay_url TEXT COLLATE "C",
    relay_fingerprint TEXT COLLATE "C"
  )`,

  `CREATE TABLE mesh_node_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    node_id TEXT COLLATE "C" NOT NULL UNIQUE,
    public_key TEXT COLLATE "C" NOT NULL,
    fingerprint TEXT COLLATE "C" NOT NULL UNIQUE,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    encryption_public_key TEXT COLLATE "C" NOT NULL,
    instance_name TEXT COLLATE "C",
    mesh_endpoint TEXT COLLATE "C",
    execution_config_json TEXT COLLATE "C",
    identity_document TEXT COLLATE "C"
  )`,

  `CREATE TABLE mesh_worker_kill_nonces (
    nonce TEXT COLLATE "C" PRIMARY KEY,
    expires_at TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE mesh_worker_registrations (
    worker_node_id TEXT COLLATE "C" NOT NULL,
    local_user_id TEXT COLLATE "C" NOT NULL,
    worker_instance_name TEXT COLLATE "C",
    display_name TEXT COLLATE "C",
    worker_endpoint TEXT COLLATE "C" NOT NULL,
    worker_transport TEXT COLLATE "C" NOT NULL DEFAULT 'https',
    worker_public_key TEXT COLLATE "C" NOT NULL,
    worker_fingerprint TEXT COLLATE "C" NOT NULL,
    worker_encryption_public_key TEXT COLLATE "C" NOT NULL,
    worker_directory TEXT COLLATE "C",
    worker_capabilities_json TEXT COLLATE "C",
    worker_accept_remote_execution INTEGER NOT NULL DEFAULT 1,
    worker_config_revision BIGINT NOT NULL DEFAULT 1,
    registration_scope TEXT COLLATE "C" NOT NULL DEFAULT 'global' CHECK (registration_scope IN ('global', 'workspace')),
    workspace_worker_enrollment_id TEXT COLLATE "C",
    workspace_id TEXT COLLATE "C",
    grant_status TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (grant_status IN ('active', 'revoked')),
    last_seen_at TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL DEFAULT to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
    updated_at TEXT COLLATE "C" NOT NULL DEFAULT to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
    worker_tls_certificate TEXT COLLATE "C",
    worker_tls_fingerprint TEXT COLLATE "C",
    route_kind TEXT COLLATE "C" NOT NULL DEFAULT 'direct',
    relay_url TEXT COLLATE "C",
    relay_fingerprint TEXT COLLATE "C",
    worker_platform_os TEXT COLLATE "C",
    worker_platform_architecture TEXT COLLATE "C",
    worker_binary_version TEXT COLLATE "C",
    worker_supported_protocol_versions_json TEXT COLLATE "C" NOT NULL DEFAULT '[1]',
    worker_preferred_protocol_version INTEGER NOT NULL DEFAULT 1,
    worker_negotiated_protocol_version INTEGER NOT NULL DEFAULT 1,
    worker_protocol_updated_at TEXT COLLATE "C",
    controller_key_confirmed_fingerprint TEXT COLLATE "C",
    PRIMARY KEY (local_user_id, worker_node_id)
  )`,

  `CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT COLLATE "C" NOT NULL,
    applied_at TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE mesh_protocol_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    current_version INTEGER NOT NULL,
    migrated_from_version INTEGER,
    migrated_at TEXT COLLATE "C",
    updated_at TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE mesh_controller_relays (
    name TEXT COLLATE "C" PRIMARY KEY NOT NULL CHECK (length(trim(name)) > 0),
    is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
    relay_url TEXT COLLATE "C" NOT NULL UNIQUE,
    relay_public_key TEXT COLLATE "C" NOT NULL,
    relay_fingerprint TEXT COLLATE "C" NOT NULL UNIQUE,
    controller_node_id TEXT COLLATE "C" NOT NULL,
    controller_fingerprint TEXT COLLATE "C" NOT NULL,
    paired_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    relay_binary_version TEXT COLLATE "C",
    relay_supported_protocol_versions_json TEXT COLLATE "C" NOT NULL DEFAULT '[7]',
    relay_preferred_protocol_version INTEGER NOT NULL DEFAULT 7,
    relay_negotiated_protocol_version INTEGER NOT NULL DEFAULT 7,
    relay_protocol_updated_at TEXT COLLATE "C",
    controller_key_confirmed_fingerprint TEXT COLLATE "C"
  )`,

  `CREATE TABLE mesh_harness_conversations (
    adapter TEXT COLLATE "C" NOT NULL,
    native_id TEXT COLLATE "C" NOT NULL,
    controller_node_id TEXT COLLATE "C" NOT NULL,
    workspace_id TEXT COLLATE "C" NOT NULL,
    owner_id TEXT COLLATE "C" NOT NULL,
    binding_json TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY(adapter, native_id)
  )`,

  `CREATE TABLE worker_update_jobs (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    config_json TEXT COLLATE "C" NOT NULL,
    state_json TEXT COLLATE "C" NOT NULL,
    status TEXT COLLATE "C" NOT NULL CHECK (
      status IN ('pending', 'connecting', 'running', 'verifying', 'completed', 'not_started',
        'skipped_active', 'connection_failed', 'failed', 'interrupted', 'unconfirmed')
    ),
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE worker_update_job_logs (
    id TEXT COLLATE "C" PRIMARY KEY,
    job_id TEXT COLLATE "C" NOT NULL,
    source TEXT COLLATE "C" NOT NULL CHECK (source IN ('stdout', 'stderr', 'system')),
    text TEXT COLLATE "C" NOT NULL,
    timestamp TEXT COLLATE "C" NOT NULL,
    step TEXT COLLATE "C" CHECK (step IS NULL OR step IN ('update', 'restart')),
    FOREIGN KEY (job_id) REFERENCES worker_update_jobs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    rowid BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE
  )`,

  `CREATE TABLE collaboration_invitations (
    id TEXT COLLATE "C" PRIMARY KEY,
    owner_user_id TEXT COLLATE "C" NOT NULL
      REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    token_hash TEXT COLLATE "C" NOT NULL UNIQUE,
    protocol_version INTEGER NOT NULL CHECK(protocol_version = 1),
    controller_node_id TEXT COLLATE "C" NOT NULL,
    controller_public_key TEXT COLLATE "C" NOT NULL,
    controller_fingerprint TEXT COLLATE "C" NOT NULL,
    name TEXT COLLATE "C",
    controller_url TEXT COLLATE "C",
    relay_url TEXT COLLATE "C",
    relay_fingerprint TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    expires_at TEXT COLLATE "C" NOT NULL,
    consumed_at TEXT COLLATE "C",
    revoked_at TEXT COLLATE "C",
    workspace_count BIGINT NOT NULL CHECK(workspace_count >= 0),
    all_workspaces_admin INTEGER NOT NULL DEFAULT 0 CHECK(all_workspaces_admin IN (0, 1)),
    UNIQUE(id, owner_user_id),
    CHECK (
      (controller_url IS NOT NULL AND relay_url IS NULL AND relay_fingerprint IS NULL)
      OR (controller_url IS NULL AND relay_url IS NOT NULL AND relay_fingerprint IS NOT NULL)
    )
  )`,

  `CREATE TABLE collaboration_guests (
    id TEXT COLLATE "C" PRIMARY KEY,
    owner_user_id TEXT COLLATE "C" NOT NULL
      REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    node_id TEXT COLLATE "C" NOT NULL UNIQUE,
    public_key TEXT COLLATE "C" NOT NULL,
    fingerprint TEXT COLLATE "C" NOT NULL UNIQUE,
    name TEXT COLLATE "C",
    controller_url TEXT COLLATE "C",
    relay_url TEXT COLLATE "C",
    relay_fingerprint TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    revoked_at TEXT COLLATE "C",
    all_workspaces_admin INTEGER NOT NULL DEFAULT 0 CHECK(all_workspaces_admin IN (0, 1)),
    controller_key_confirmed_fingerprint TEXT COLLATE "C",
    UNIQUE(id, owner_user_id),
    CHECK (
      (controller_url IS NOT NULL AND relay_url IS NULL AND relay_fingerprint IS NULL)
      OR (controller_url IS NULL AND relay_url IS NOT NULL AND relay_fingerprint IS NOT NULL)
    )
  )`,

  `CREATE TABLE collaboration_connections (
    id TEXT COLLATE "C" PRIMARY KEY,
    local_user_id TEXT COLLATE "C" NOT NULL
      REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    protocol_version INTEGER NOT NULL CHECK(protocol_version = 1),
    name TEXT COLLATE "C",
    controller_node_id TEXT COLLATE "C" NOT NULL,
    controller_public_key TEXT COLLATE "C" NOT NULL,
    controller_fingerprint TEXT COLLATE "C" NOT NULL,
    controller_url TEXT COLLATE "C",
    relay_url TEXT COLLATE "C",
    relay_fingerprint TEXT COLLATE "C",
    node_id TEXT COLLATE "C" NOT NULL UNIQUE,
    public_key TEXT COLLATE "C" NOT NULL,
    fingerprint TEXT COLLATE "C" NOT NULL UNIQUE,
    private_key TEXT COLLATE "C",
    guest_id TEXT COLLATE "C",
    status TEXT COLLATE "C" NOT NULL CHECK(status IN ('pending', 'active', 'revoked')),
    created_at TEXT COLLATE "C" NOT NULL,
    pending_expires_at TEXT COLLATE "C" NOT NULL,
    local_key_confirmed_fingerprint TEXT COLLATE "C",
    CHECK(status = 'revoked' OR private_key IS NOT NULL),
    CHECK(status != 'active' OR guest_id IS NOT NULL),
    CHECK (
      (controller_url IS NOT NULL AND relay_url IS NULL AND relay_fingerprint IS NULL)
      OR (controller_url IS NULL AND relay_url IS NOT NULL AND relay_fingerprint IS NOT NULL)
    )
  )`,

  `CREATE TABLE execution_hosts (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    kind TEXT COLLATE "C" NOT NULL CHECK (kind IN ('local', 'mesh')),
    source_id TEXT COLLATE "C" NOT NULL,
    target_key TEXT COLLATE "C" NOT NULL,
    revision BIGINT NOT NULL DEFAULT 1 CHECK (revision >= 1),
    revoked_at TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    platform_os TEXT COLLATE "C",
    platform_architecture TEXT COLLATE "C",
    capabilities_json TEXT COLLATE "C" NOT NULL DEFAULT '{}',
    UNIQUE (user_id, kind, source_id)
  )`,

  `CREATE TABLE retired_task_resources (
    user_id TEXT COLLATE "C" PRIMARY KEY,
    inventory_json TEXT COLLATE "C" NOT NULL,
    last_error TEXT COLLATE "C"
  )`,

  `CREATE TABLE conversation_attachment_locations (
    user_id TEXT COLLATE "C" NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    context_kind TEXT COLLATE "C" NOT NULL CHECK (context_kind = 'chat'),
    context_id TEXT COLLATE "C" NOT NULL,
    location_id TEXT COLLATE "C" NOT NULL,
    execution_host_json TEXT COLLATE "C" NOT NULL,
    directory TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY (user_id, context_kind, context_id, location_id)
  )`,

  `CREATE TABLE ssh_key_sources (
    id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
    user_id TEXT COLLATE "C" NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    name TEXT COLLATE "C" NOT NULL,
    host_json TEXT COLLATE "C" NOT NULL,
    host_fingerprint TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    UNIQUE(id, user_id)
  )`,

  `CREATE TABLE ssh_public_keys (
    id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
    user_id TEXT COLLATE "C" NOT NULL,
    source_id TEXT COLLATE "C" NOT NULL,
    public_key TEXT COLLATE "C" NOT NULL,
    fingerprint TEXT COLLATE "C" NOT NULL,
    comment TEXT COLLATE "C" NOT NULL,
    alias TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    FOREIGN KEY(source_id, user_id)
      REFERENCES ssh_key_sources(id, user_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    UNIQUE(source_id, fingerprint),
    UNIQUE(id, user_id)
  )`,

  `CREATE TABLE ssh_workspace_key_grants (
    user_id TEXT COLLATE "C" NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    scope_id TEXT COLLATE "C" NOT NULL,
    key_id TEXT COLLATE "C" NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    PRIMARY KEY(user_id, scope_id, key_id),
    FOREIGN KEY(key_id, user_id)
      REFERENCES ssh_public_keys(id, user_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE webapp_oauth_clients (
    issuer TEXT COLLATE "C" NOT NULL,
    client_id TEXT COLLATE "C" NOT NULL,
    data TEXT COLLATE "C" NOT NULL,
    expires_at DOUBLE PRECISION NOT NULL,
    authorized INTEGER NOT NULL DEFAULT 0 CHECK (authorized IN (0, 1)),
    PRIMARY KEY (issuer, client_id)
  )`,

  `CREATE TABLE mesh_worker_revocations (
    id TEXT COLLATE "C" PRIMARY KEY,
    local_user_id TEXT COLLATE "C" NOT NULL
      REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    worker_node_id TEXT COLLATE "C" NOT NULL,
    registration_json TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT COLLATE "C",
    UNIQUE(local_user_id, worker_node_id)
  )`,

  `CREATE TABLE installation_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE mesh_tls_identities (
    owner TEXT COLLATE "C" PRIMARY KEY NOT NULL CHECK (owner IN ('controller', 'worker')),
    document TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE server_configuration (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    document TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE webapp_preferences (
    key TEXT COLLATE "C" NOT NULL,
    user_id TEXT COLLATE "C" NOT NULL,
    value TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY (key, user_id)
  )`,

  `CREATE TABLE webapp_user_setup_links (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    token_hash TEXT COLLATE "C" NOT NULL UNIQUE,
    kind TEXT COLLATE "C" NOT NULL,
    created_by_user_id TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    expires_at TEXT COLLATE "C" NOT NULL,
    consumed_at TEXT COLLATE "C",
    FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    FOREIGN KEY (created_by_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE webapp_audit_events (
    id TEXT COLLATE "C" PRIMARY KEY,
    event_type TEXT COLLATE "C" NOT NULL,
    actor_user_id TEXT COLLATE "C",
    target_user_id TEXT COLLATE "C",
    metadata TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    FOREIGN KEY (actor_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE,
    FOREIGN KEY (target_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE webapp_passwords (
    user_id TEXT COLLATE "C" PRIMARY KEY,
    hash TEXT COLLATE "C" NOT NULL,
    version BIGINT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE webapp_signing_keys (
    kid TEXT COLLATE "C" PRIMARY KEY,
    alg TEXT COLLATE "C" NOT NULL,
    public_jwk TEXT COLLATE "C" NOT NULL,
    private_jwk TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    retired_at TEXT COLLATE "C",
    rowid BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE
  )`,

  `CREATE TABLE webapp_oauth_authorizations (
    request_hash TEXT COLLATE "C" PRIMARY KEY,
    code_hash TEXT COLLATE "C" UNIQUE,
    expires_at DOUBLE PRECISION NOT NULL,
    data TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE webapp_oauth_sessions (
    id TEXT COLLATE "C" PRIMARY KEY,
    family_id TEXT COLLATE "C" NOT NULL,
    user_id TEXT COLLATE "C" NOT NULL,
    access_hash TEXT COLLATE "C" NOT NULL UNIQUE,
    refresh_hash TEXT COLLATE "C" UNIQUE,
    expires_at DOUBLE PRECISION NOT NULL,
    data TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE workspaces (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    name TEXT COLLATE "C" NOT NULL,
    description TEXT COLLATE "C",
    directory TEXT COLLATE "C" NOT NULL,
    workspace_type TEXT COLLATE "C" NOT NULL DEFAULT 'git',
    execution_target_revision BIGINT NOT NULL DEFAULT 1,
    execution_host_id TEXT COLLATE "C" NOT NULL
      REFERENCES execution_hosts(id) ON DELETE RESTRICT DEFERRABLE INITIALLY IMMEDIATE,
    execution_host_revision BIGINT NOT NULL,
    server_settings TEXT COLLATE "C" NOT NULL DEFAULT '{}',
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    is_private INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    allow_clanky_context INTEGER NOT NULL DEFAULT 0,
    source_directory TEXT COLLATE "C",
    repo_url TEXT COLLATE "C",
    base_path TEXT COLLATE "C",
    devcontainer_subpath TEXT COLLATE "C",
    provisioning_host_id TEXT COLLATE "C"
      REFERENCES execution_hosts(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE,
    provisioning_host_revision BIGINT,
    allow_worktrees INTEGER NOT NULL DEFAULT 1,
    scratchpad TEXT COLLATE "C" NOT NULL DEFAULT '',
    agent_instructions TEXT COLLATE "C" NOT NULL DEFAULT '',
    include_user_instructions INTEGER NOT NULL DEFAULT 0,
    auto_continue_on_provider_limit INTEGER NOT NULL DEFAULT 0,
    repository_bases_json TEXT COLLATE "C"
  )`,

  `CREATE UNIQUE INDEX idx_collaboration_workspace_owner
    ON workspaces(id, user_id)`,

  `CREATE TABLE chats (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    name TEXT COLLATE "C" NOT NULL,
    source_kind TEXT COLLATE "C" NOT NULL CHECK (source_kind IN ('workspace', 'execution_host')),
    workspace_id TEXT COLLATE "C",
    scope TEXT COLLATE "C" NOT NULL DEFAULT 'workspace',
    task_id TEXT COLLATE "C",
    directory TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    model_provider_id TEXT COLLATE "C",
    model_model_id TEXT COLLATE "C",
    model_variant TEXT COLLATE "C",
    use_worktree INTEGER NOT NULL DEFAULT 1,
    auto_approve_permissions INTEGER NOT NULL DEFAULT 1,
    auto_continue_on_provider_limit INTEGER NOT NULL DEFAULT 0,
    skip_base_branch_sync INTEGER NOT NULL DEFAULT 0,
    base_branch TEXT COLLATE "C",
    mode TEXT COLLATE "C" NOT NULL DEFAULT 'chat',
    status TEXT COLLATE "C" NOT NULL DEFAULT 'idle',
    started_at TEXT COLLATE "C",
    completed_at TEXT COLLATE "C",
    last_activity_at TEXT COLLATE "C",
    session_id TEXT COLLATE "C",
    session_server_url TEXT COLLATE "C",
    error_message TEXT COLLATE "C",
    error_timestamp TEXT COLLATE "C",
    error_code TEXT COLLATE "C",
    worktree_original_branch TEXT COLLATE "C",
    worktree_working_branch TEXT COLLATE "C",
    worktree_working_branch_created INTEGER NOT NULL DEFAULT 0,
    worktree_path TEXT COLLATE "C",
    pending_permission_requests TEXT COLLATE "C",
    queued_messages TEXT COLLATE "C",
    active_message_id TEXT COLLATE "C",
    interrupt_requested INTEGER NOT NULL DEFAULT 0,
    connection_status TEXT COLLATE "C" NOT NULL DEFAULT 'disconnected',
    is_private INTEGER NOT NULL DEFAULT 0,
    startup_stage TEXT COLLATE "C",
    execution_host_id TEXT COLLATE "C" NOT NULL
      REFERENCES execution_hosts(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    execution_host_revision BIGINT NOT NULL,
    session_binding_json TEXT COLLATE "C",
    harness_state_json TEXT COLLATE "C",
    use_chat_name_as_branch INTEGER NOT NULL DEFAULT 0,
    use_selected_branch_for_worktree INTEGER NOT NULL DEFAULT 0,
    state_revision BIGINT NOT NULL DEFAULT 0,
    deleted_at TEXT COLLATE "C",
    usage_json TEXT COLLATE "C",
    start_with_plan INTEGER NOT NULL DEFAULT 0,
    planning_kickoff_message_id TEXT COLLATE "C",
    harness_adapter TEXT COLLATE "C",
    last_status_changed_at TEXT COLLATE "C",
    worktree_group_json TEXT COLLATE "C",
    is_live_voice_global INTEGER NOT NULL DEFAULT 0,
    parent_chat_id TEXT COLLATE "C"
      REFERENCES chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    CHECK (
      (source_kind = 'workspace' AND workspace_id IS NOT NULL)
      OR (source_kind = 'execution_host' AND workspace_id IS NULL)
    )
  )`,

  `CREATE TABLE automations (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    name TEXT COLLATE "C" NOT NULL,
    workspace_id TEXT COLLATE "C" NOT NULL,
    directory TEXT COLLATE "C" NOT NULL,
    prompt TEXT COLLATE "C" NOT NULL,
    model_provider_id TEXT COLLATE "C" NOT NULL,
    model_model_id TEXT COLLATE "C" NOT NULL,
    model_variant TEXT COLLATE "C",
    base_branch TEXT COLLATE "C",
    use_worktree INTEGER NOT NULL DEFAULT 1,
    schedule_start_at_local TEXT COLLATE "C" NOT NULL,
    schedule_timezone TEXT COLLATE "C" NOT NULL,
    schedule_interval_value BIGINT NOT NULL,
    schedule_interval_unit TEXT COLLATE "C" NOT NULL,
    schedule_next_run_at TEXT COLLATE "C" NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    mode TEXT COLLATE "C" NOT NULL DEFAULT 'agent',
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    status TEXT COLLATE "C" NOT NULL,
    last_run_at TEXT COLLATE "C",
    next_run_at TEXT COLLATE "C",
    last_skipped_at TEXT COLLATE "C",
    last_error_message TEXT COLLATE "C",
    last_error_timestamp TEXT COLLATE "C",
    last_error_code TEXT COLLATE "C",
    active_run_id TEXT COLLATE "C",
    is_private INTEGER NOT NULL DEFAULT 0,
    code TEXT COLLATE "C",
    generation_chat_id TEXT COLLATE "C",
    repository_bases_json TEXT COLLATE "C",
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE automation_runs (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    automation_id TEXT COLLATE "C" NOT NULL,
    chat_id TEXT COLLATE "C",
    status TEXT COLLATE "C" NOT NULL,
    trigger TEXT COLLATE "C" NOT NULL,
    scheduled_for TEXT COLLATE "C" NOT NULL,
    started_at TEXT COLLATE "C",
    completed_at TEXT COLLATE "C",
    skip_reason TEXT COLLATE "C",
    error_message TEXT COLLATE "C",
    error_timestamp TEXT COLLATE "C",
    error_code TEXT COLLATE "C",
    session_id TEXT COLLATE "C",
    session_server_url TEXT COLLATE "C",
    worktree_original_branch TEXT COLLATE "C",
    worktree_working_branch TEXT COLLATE "C",
    worktree_path TEXT COLLATE "C",
    pending_permission_requests TEXT COLLATE "C" NOT NULL DEFAULT '[]',
    attachments TEXT COLLATE "C" NOT NULL DEFAULT '[]',
    config_snapshot TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    usage_json TEXT COLLATE "C",
    worktree_group_json TEXT COLLATE "C",
    FOREIGN KEY (automation_id) REFERENCES automations(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE chat_transcript_entries (
    chat_id TEXT COLLATE "C" NOT NULL,
    user_id TEXT COLLATE "C" NOT NULL,
    entry_id TEXT COLLATE "C" NOT NULL,
    kind TEXT COLLATE "C" NOT NULL CHECK (kind IN ('message', 'tool', 'log')),
    timestamp TEXT COLLATE "C" NOT NULL,
    sequence BIGINT NOT NULL,
    payload TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    tool_name TEXT COLLATE "C",
    tool_status TEXT COLLATE "C",
    tool_input TEXT COLLATE "C",
    tool_output TEXT COLLATE "C",
    tool_extras TEXT COLLATE "C",
    message_role TEXT COLLATE "C",
    tool_has_image_preview INTEGER NOT NULL DEFAULT 0 CHECK (tool_has_image_preview IN (0, 1)),
    message_has_files INTEGER NOT NULL DEFAULT 0 CHECK (message_has_files IN (0, 1)),
    PRIMARY KEY (chat_id, entry_id),
    FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE chat_transcript_meta (
    chat_id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    revision TEXT COLLATE "C" NOT NULL,
    entry_count BIGINT NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE automation_run_transcript_entries (
    automation_run_id TEXT COLLATE "C" NOT NULL,
    user_id TEXT COLLATE "C" NOT NULL,
    entry_id TEXT COLLATE "C" NOT NULL,
    kind TEXT COLLATE "C" NOT NULL CHECK (kind IN ('message', 'tool', 'log')),
    timestamp TEXT COLLATE "C" NOT NULL,
    sequence BIGINT NOT NULL,
    payload TEXT COLLATE "C" NOT NULL,
    tool_name TEXT COLLATE "C",
    tool_status TEXT COLLATE "C",
    tool_input TEXT COLLATE "C",
    tool_output TEXT COLLATE "C",
    tool_extras TEXT COLLATE "C",
    message_role TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    tool_has_image_preview INTEGER NOT NULL DEFAULT 0 CHECK (tool_has_image_preview IN (0, 1)),
    message_has_files INTEGER NOT NULL DEFAULT 0 CHECK (message_has_files IN (0, 1)),
    PRIMARY KEY (automation_run_id, entry_id),
    FOREIGN KEY (automation_run_id) REFERENCES automation_runs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE automation_run_transcript_meta (
    automation_run_id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    revision TEXT COLLATE "C" NOT NULL,
    entry_count BIGINT NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    FOREIGN KEY (automation_run_id) REFERENCES automation_runs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE terminal_sessions (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    name TEXT COLLATE "C" NOT NULL,
    workspace_id TEXT COLLATE "C",
    task_id TEXT COLLATE "C",
    directory TEXT COLLATE "C" NOT NULL,
    workspace_execution_target_revision BIGINT,
    execution_host_id TEXT COLLATE "C" NOT NULL
      REFERENCES execution_hosts(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    execution_host_revision BIGINT NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    is_private INTEGER NOT NULL DEFAULT 0,
    status TEXT COLLATE "C" NOT NULL DEFAULT 'ready',
    last_connected_at TEXT COLLATE "C",
    error_message TEXT COLLATE "C",
    collaboration_principal_id TEXT COLLATE "C" NOT NULL DEFAULT 'owner',
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE preview_sessions (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    target_kind TEXT COLLATE "C" NOT NULL DEFAULT 'workspace' CHECK (target_kind IN ('workspace', 'server')),
    workspace_id TEXT COLLATE "C",
    execution_host_id TEXT COLLATE "C" NOT NULL
      REFERENCES execution_hosts(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    execution_host_revision BIGINT NOT NULL,
    remote_host TEXT COLLATE "C" NOT NULL,
    remote_port INTEGER NOT NULL,
    local_host TEXT COLLATE "C" NOT NULL,
    local_port INTEGER NOT NULL,
    local_url TEXT COLLATE "C" NOT NULL,
    initial_path TEXT COLLATE "C" NOT NULL,
    cli_client_id TEXT COLLATE "C",
    cli_hostname TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    status TEXT COLLATE "C" NOT NULL DEFAULT 'active',
    connected_at TEXT COLLATE "C",
    closed_at TEXT COLLATE "C",
    error_message TEXT COLLATE "C",
    code_cleanup_json TEXT COLLATE "C",
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    CHECK ( (target_kind = 'workspace' AND workspace_id IS NOT NULL) OR (target_kind = 'server' AND workspace_id IS NULL) )
  )`,

  `CREATE TABLE provisioning_jobs (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL,
    config_json TEXT COLLATE "C" NOT NULL,
    state_json TEXT COLLATE "C" NOT NULL,
    status TEXT COLLATE "C" NOT NULL,
    workspace_id TEXT COLLATE "C",
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    execution_host_id TEXT COLLATE "C" NOT NULL
      REFERENCES execution_hosts(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    execution_host_revision BIGINT NOT NULL
  )`,

  `CREATE TABLE provisioning_job_logs (
    id TEXT COLLATE "C" PRIMARY KEY,
    job_id TEXT COLLATE "C" NOT NULL,
    source TEXT COLLATE "C" NOT NULL,
    text TEXT COLLATE "C" NOT NULL,
    timestamp TEXT COLLATE "C" NOT NULL,
    step TEXT COLLATE "C",
    FOREIGN KEY (job_id) REFERENCES provisioning_jobs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    rowid BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE
  )`,

  `CREATE TABLE workspace_icons (
    workspace_id TEXT COLLATE "C" PRIMARY KEY
      REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    user_id TEXT COLLATE "C" NOT NULL,
    mime_type TEXT COLLATE "C" NOT NULL CHECK (mime_type IN ('image/svg+xml', 'image/x-icon')),
    content BYTEA NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE workspace_mcp_servers (
    id TEXT COLLATE "C" PRIMARY KEY,
    workspace_id TEXT COLLATE "C" NOT NULL
      REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    user_id TEXT COLLATE "C" NOT NULL
      REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    name TEXT COLLATE "C" NOT NULL,
    transport TEXT COLLATE "C" NOT NULL DEFAULT 'http' CHECK (transport IN ('http', 'stdio')),
    url TEXT COLLATE "C" NOT NULL,
    stdio_config_json TEXT COLLATE "C",
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    auth_mode TEXT COLLATE "C" NOT NULL CHECK (auth_mode IN ('none', 'bearer', 'basic_pat', 'custom_headers', 'oauth')),
    oauth_config_json TEXT COLLATE "C",
    credentials_json TEXT COLLATE "C",
    token_version BIGINT NOT NULL DEFAULT 0,
    token_expires_at TEXT COLLATE "C",
    status TEXT COLLATE "C" NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected', 'pending_auth', 'connected', 'auth_required', 'error')),
    last_error TEXT COLLATE "C",
    last_verified_at TEXT COLLATE "C",
    tools_json TEXT COLLATE "C" NOT NULL DEFAULT '[]',
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    UNIQUE(workspace_id, name)
  )`,

  workspaceSecrets.secrets,

  `CREATE TABLE collaboration_invitation_workspaces (
    invitation_id TEXT COLLATE "C" NOT NULL,
    owner_user_id TEXT COLLATE "C" NOT NULL,
    workspace_id TEXT COLLATE "C" NOT NULL,
    permission TEXT COLLATE "C" NOT NULL DEFAULT 'work' CHECK(permission IN ('read', 'work')),
    PRIMARY KEY(invitation_id, workspace_id),
    FOREIGN KEY(invitation_id, owner_user_id)
      REFERENCES collaboration_invitations(id, owner_user_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    FOREIGN KEY(workspace_id, owner_user_id)
      REFERENCES workspaces(id, user_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE collaboration_memberships (
    guest_id TEXT COLLATE "C" NOT NULL,
    owner_user_id TEXT COLLATE "C" NOT NULL,
    workspace_id TEXT COLLATE "C" NOT NULL,
    revoked_at TEXT COLLATE "C",
    permission TEXT COLLATE "C" NOT NULL DEFAULT 'work' CHECK(permission IN ('read', 'work')),
    PRIMARY KEY(guest_id, workspace_id),
    FOREIGN KEY(guest_id, owner_user_id)
      REFERENCES collaboration_guests(id, owner_user_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    FOREIGN KEY(workspace_id, owner_user_id)
      REFERENCES workspaces(id, user_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE collaboration_interactive_resources (
    resource_kind TEXT COLLATE "C" NOT NULL CHECK(resource_kind IN ('terminal', 'preview')),
    resource_id TEXT COLLATE "C" NOT NULL,
    owner_user_id TEXT COLLATE "C" NOT NULL,
    workspace_id TEXT COLLATE "C" NOT NULL,
    membership_id TEXT COLLATE "C",
    PRIMARY KEY(resource_kind, resource_id),
    FOREIGN KEY(workspace_id, owner_user_id)
      REFERENCES workspaces(id, user_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    FOREIGN KEY(membership_id, owner_user_id)
      REFERENCES collaboration_guests(id, owner_user_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  ...chatRetentionSchema("postgres"),
  CHAT_TURN_STATS_WORKSPACE_FINISHED_INDEX,
  ...automationWorkflowSchema("postgres"),
  ...chatAgentProfileSchema("postgres"),
  ...homeDispatchesSchema("postgres"),
  ...liveVoiceContextsSchema("postgres"),
  `CREATE TABLE harness_usage (
    user_id TEXT COLLATE "C" NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    source_key TEXT COLLATE "C" NOT NULL,
    chat_id TEXT COLLATE "C" NOT NULL REFERENCES chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    snapshot_json TEXT COLLATE "C" NOT NULL,
    status TEXT COLLATE "C" NOT NULL CHECK (status IN ('current', 'stale')),
    PRIMARY KEY (user_id, source_key)
  )`,

  `CREATE TABLE harness_subagents (
    id TEXT COLLATE "C" PRIMARY KEY,
    user_id TEXT COLLATE "C" NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    chat_id TEXT COLLATE "C" NOT NULL REFERENCES chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    source_key TEXT COLLATE "C" NOT NULL,
    record_json TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL,
    UNIQUE(user_id, source_key)
  )`,

  `CREATE TABLE collaboration_authorship (
    resource_kind TEXT COLLATE "C" NOT NULL CHECK(resource_kind = 'chat'),
    resource_id TEXT COLLATE "C" NOT NULL,
    owner_user_id TEXT COLLATE "C" NOT NULL,
    workspace_id TEXT COLLATE "C" NOT NULL,
    creator_kind TEXT COLLATE "C" NOT NULL CHECK(creator_kind IN ('user', 'guest')),
    creator_id TEXT COLLATE "C" NOT NULL,
    creator_name TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY(resource_kind, resource_id),
    FOREIGN KEY(workspace_id, owner_user_id)
      REFERENCES workspaces(id, user_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  )`,

  `CREATE TABLE html_renders (
    id TEXT COLLATE "C" PRIMARY KEY,
    chat_id TEXT COLLATE "C" NOT NULL REFERENCES chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    user_id TEXT COLLATE "C" NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    title TEXT COLLATE "C" NOT NULL,
    height INTEGER NOT NULL,
    html TEXT COLLATE "C" NOT NULL,
    created_at TEXT COLLATE "C" NOT NULL
  )`,

  `CREATE TABLE subagent_transcript_entries (
    subagent_id TEXT COLLATE "C" NOT NULL
      REFERENCES harness_subagents(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    user_id TEXT COLLATE "C" NOT NULL,
    entry_id TEXT COLLATE "C" NOT NULL,
    kind TEXT COLLATE "C" NOT NULL CHECK (kind IN ('message', 'tool', 'log')),
    timestamp TEXT COLLATE "C" NOT NULL,
    sequence BIGINT NOT NULL,
    payload TEXT COLLATE "C" NOT NULL,
    message_role TEXT COLLATE "C",
    tool_name TEXT COLLATE "C",
    tool_status TEXT COLLATE "C",
    tool_input TEXT COLLATE "C",
    tool_output TEXT COLLATE "C",
    tool_extras TEXT COLLATE "C",
    tool_has_image_preview INTEGER NOT NULL DEFAULT 0,
    message_has_files INTEGER NOT NULL DEFAULT 0,
    created_at TEXT COLLATE "C" NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY (subagent_id, entry_id)
  )`,

  `CREATE TABLE subagent_transcript_meta (
    subagent_id TEXT COLLATE "C" PRIMARY KEY
      REFERENCES harness_subagents(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
    user_id TEXT COLLATE "C" NOT NULL,
    revision TEXT COLLATE "C" NOT NULL,
    entry_count BIGINT NOT NULL,
    updated_at TEXT COLLATE "C" NOT NULL
  )`,

  attachments.blobs,
  attachments.chunks,
  attachments.refs,

  // Use the same expression for relay-name lookup, ordering and ON CONFLICT.
  // The C collation makes lower() fold only ASCII, like SQLite NOCASE.
  `CREATE UNIQUE INDEX idx_mesh_controller_relays_name_nocase
    ON mesh_controller_relays (lower(name COLLATE "C"))`,

  `CREATE INDEX idx_webapp_users_username
    ON webapp_users(username)`,

  `CREATE INDEX idx_webapp_passkeys_user
    ON webapp_passkeys(user_id)`,

  `CREATE INDEX idx_webapp_api_keys_user
    ON webapp_api_keys(user_id)`,

  `CREATE INDEX idx_webapp_refresh_user
    ON webapp_refresh_sessions(user_id)`,

  `CREATE INDEX idx_workspaces_execution_host
    ON workspaces(execution_host_id)`,

  `CREATE INDEX idx_workspaces_user_updated
    ON workspaces(user_id, updated_at DESC)`,

  `CREATE INDEX idx_chats_created_at
    ON chats(user_id, created_at DESC)`,

  `CREATE INDEX idx_chats_workspace_created_at
    ON chats(user_id, workspace_id NULLS FIRST, created_at DESC)`,

  `CREATE INDEX idx_chats_directory_workspace_status
    ON chats(user_id, directory, workspace_id NULLS FIRST, status)`,

  `CREATE INDEX idx_chats_execution_host
    ON chats(execution_host_id)`,

  `CREATE INDEX idx_chat_transcript_entries_page
    ON chat_transcript_entries(user_id, chat_id, timestamp DESC, sequence DESC, kind DESC, entry_id DESC)`,

  `CREATE INDEX idx_chat_transcript_meta_user
    ON chat_transcript_meta(user_id, chat_id)`,

  `CREATE INDEX idx_clanky_context_api_keys_context
    ON clanky_context_api_keys(user_id, workspace_id, context_type, context_id)`,

  `CREATE INDEX idx_clanky_context_api_keys_workspace
    ON clanky_context_api_keys(user_id, workspace_id)`,

  `CREATE INDEX idx_terminal_sessions_created_at
    ON terminal_sessions(user_id, created_at DESC)`,

  `CREATE INDEX idx_terminal_sessions_workspace_id
    ON terminal_sessions(user_id, workspace_id NULLS FIRST)`,

  `CREATE INDEX idx_terminal_sessions_execution_host
    ON terminal_sessions(execution_host_id)`,

  `CREATE INDEX idx_preview_sessions_status_updated
    ON preview_sessions(user_id, status, updated_at DESC)`,

  `CREATE INDEX idx_preview_sessions_workspace_created
    ON preview_sessions(user_id, workspace_id NULLS FIRST, created_at DESC)`,

  `CREATE INDEX idx_provisioning_jobs_execution_host
    ON provisioning_jobs(execution_host_id)`,

  `CREATE INDEX idx_provisioning_job_logs_job_timestamp
    ON provisioning_job_logs(job_id, timestamp ASC, rowid)`,

  `CREATE INDEX idx_workspace_worker_enrollments_owner
    ON workspace_worker_enrollments(user_id, status, updated_at DESC)`,

  `CREATE INDEX idx_workspace_worker_enrollments_worker
    ON workspace_worker_enrollments(user_id, worker_node_id NULLS FIRST)`,

  `CREATE INDEX idx_mesh_enrollment_tokens_owner
    ON mesh_enrollment_tokens(user_id, expires_at, consumed_at NULLS FIRST)`,

  `CREATE INDEX idx_mesh_worker_kill_nonces_expires_at
    ON mesh_worker_kill_nonces(expires_at)`,

  `CREATE INDEX idx_mesh_worker_registrations_scope
    ON mesh_worker_registrations(local_user_id, registration_scope, grant_status)`,

  `CREATE INDEX idx_mesh_worker_registrations_user
    ON mesh_worker_registrations(local_user_id)`,

  `CREATE INDEX idx_chat_transcript_entries_assistant_page
    ON chat_transcript_entries(user_id, chat_id, timestamp DESC, sequence DESC, entry_id DESC)
    WHERE kind = 'message' AND message_role = 'assistant'`,

  `CREATE INDEX idx_preview_sessions_execution_host_status
    ON preview_sessions(user_id, execution_host_id, status, updated_at DESC)`,

  `CREATE UNIQUE INDEX idx_mesh_controller_relays_primary
    ON mesh_controller_relays(is_primary) WHERE is_primary = 1`,

  `CREATE INDEX idx_chat_transcript_entries_user_message_activity
    ON chat_transcript_entries(user_id, chat_id, timestamp DESC) WHERE kind = 'message' AND message_role = 'user'`,

  `CREATE INDEX idx_workspace_icons_user_id
    ON workspace_icons(user_id)`,

  `CREATE INDEX idx_workspace_mcp_servers_workspace
    ON workspace_mcp_servers(workspace_id, user_id, created_at ASC, id ASC)`,

  workspaceSecrets.byWorkspace,

  `CREATE INDEX idx_chats_trash
    ON chats(user_id, deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL`,

  `CREATE INDEX idx_chats_parent_chat_id
    ON chats(user_id, parent_chat_id) WHERE parent_chat_id IS NOT NULL`,

  `CREATE INDEX idx_worker_update_jobs_user_updated
    ON worker_update_jobs(user_id, updated_at DESC, created_at DESC)`,

  `CREATE INDEX idx_worker_update_job_logs_job_timestamp
    ON worker_update_job_logs(job_id, timestamp ASC, rowid)`,

  `CREATE INDEX idx_chat_transcript_entries_file_attachments
    ON chat_transcript_entries(chat_id, user_id, timestamp, sequence, kind, entry_id) WHERE message_has_files = 1`,

  `CREATE INDEX idx_collaboration_memberships_workspace
    ON collaboration_memberships(workspace_id, owner_user_id, revoked_at NULLS FIRST)`,

  `CREATE INDEX idx_collaboration_interactive_principal
    ON collaboration_interactive_resources(owner_user_id, membership_id NULLS FIRST, workspace_id)`,

  `CREATE INDEX idx_collaboration_invitations_owner
    ON collaboration_invitations(owner_user_id, expires_at)`,

  `CREATE INDEX idx_collaboration_guests_owner
    ON collaboration_guests(owner_user_id)`,

  `CREATE INDEX idx_collaboration_connections_owner
    ON collaboration_connections(local_user_id, status)`,

  `CREATE INDEX idx_subagent_entries_page
    ON subagent_transcript_entries(subagent_id, user_id, timestamp, sequence, entry_id)`,

  `CREATE INDEX idx_subagent_responses
    ON subagent_transcript_entries(subagent_id, user_id, message_role NULLS FIRST, timestamp, sequence, entry_id)`,

  `CREATE INDEX idx_execution_hosts_user_kind
    ON execution_hosts(user_id, kind, created_at ASC)`,

  `CREATE INDEX idx_execution_hosts_user_revoked
    ON execution_hosts(user_id, revoked_at NULLS FIRST)`,

  `CREATE INDEX idx_execution_hosts_user_target
    ON execution_hosts(user_id, target_key)`,

  `CREATE INDEX idx_automations_workspace_created_at
    ON automations(user_id, workspace_id, created_at DESC)`,

  `CREATE INDEX idx_automations_enabled_next_run
    ON automations(user_id, enabled, next_run_at NULLS FIRST)`,

  `CREATE INDEX idx_automation_runs_automation_created_at
    ON automation_runs(user_id, automation_id, created_at DESC)`,

  `CREATE INDEX idx_automation_runs_status
    ON automation_runs(user_id, status)`,

  `CREATE INDEX idx_automation_run_transcript_entries_page
    ON automation_run_transcript_entries(user_id, automation_run_id, timestamp DESC, sequence DESC, kind DESC, entry_id DESC)`,

  `CREATE INDEX idx_automation_run_transcript_meta_user
    ON automation_run_transcript_meta(user_id, automation_run_id)`,

  `CREATE INDEX idx_automation_run_transcript_entries_assistant_page
    ON automation_run_transcript_entries(user_id, automation_run_id, timestamp DESC, sequence DESC, entry_id DESC)
    WHERE kind = 'message' AND message_role = 'assistant'`,

  `CREATE INDEX idx_automation_run_transcript_entries_file_attachments
    ON automation_run_transcript_entries(automation_run_id, user_id, timestamp, sequence, kind, entry_id)
    WHERE message_has_files = 1`,

  `CREATE INDEX idx_harness_usage_chat
    ON harness_usage(user_id, chat_id)`,

  `CREATE INDEX idx_subagents_chat
    ON harness_subagents(user_id, chat_id, created_at DESC, id DESC)`,

  `CREATE INDEX webapp_oauth_clients_expiry
    ON webapp_oauth_clients(expires_at)`,

  `CREATE INDEX webapp_oauth_clients_pending
    ON webapp_oauth_clients(issuer, authorized)`,

  `CREATE INDEX html_renders_chat
    ON html_renders(chat_id, user_id)`,

  attachments.byScope,
  attachments.byExpiry,
  attachments.byOwner,

  `CREATE INDEX idx_webapp_audit_created
    ON webapp_audit_events(created_at)`,

  `CREATE INDEX idx_webapp_api_keys_managed
    ON webapp_api_keys(user_id, kind, managed_by NULLS FIRST)`,

  `CREATE UNIQUE INDEX idx_webapp_signing_keys_active
    ON webapp_signing_keys(active) WHERE active = 1`,

  `CREATE INDEX webapp_oauth_sessions_family
    ON webapp_oauth_sessions(family_id)`,

  `CREATE INDEX webapp_oauth_sessions_user
    ON webapp_oauth_sessions(user_id)`,

  `CREATE INDEX webapp_oauth_authorizations_expiry
    ON webapp_oauth_authorizations(expires_at)`,

  `CREATE INDEX webapp_oauth_sessions_expiry
    ON webapp_oauth_sessions(expires_at)`,

  // Resolve the target in the firing table's schema, including after an import
  // schema is renamed or when the caller uses a different search_path.
  `CREATE FUNCTION delete_interactive_collaboration_principal() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      EXECUTE format(
        'DELETE FROM %I.collaboration_interactive_resources WHERE resource_kind = $1 AND resource_id = $2',
        TG_TABLE_SCHEMA
      ) USING TG_ARGV[0], OLD.id;
      RETURN NULL;
    END;
    $$`,

  `CREATE TRIGGER delete_terminal_collaboration_principal
    AFTER DELETE ON terminal_sessions FOR EACH ROW
    EXECUTE FUNCTION delete_interactive_collaboration_principal('terminal')`,

  `CREATE TRIGGER delete_preview_collaboration_principal
    AFTER DELETE ON preview_sessions FOR EACH ROW
    EXECUTE FUNCTION delete_interactive_collaboration_principal('preview')`,

  `CREATE FUNCTION delete_chat_collaboration_authorship() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      EXECUTE format(
        'DELETE FROM %I.collaboration_authorship WHERE resource_kind = ''chat'' AND resource_id = $1',
        TG_TABLE_SCHEMA
      ) USING OLD.id;
      RETURN NULL;
    END;
    $$`,

  `CREATE TRIGGER delete_chat_collaboration_authorship
    AFTER DELETE ON chats FOR EACH ROW EXECUTE FUNCTION delete_chat_collaboration_authorship()`,
] as const;

/**
 * Apply the current baseline to an empty PostgreSQL schema. The caller selects
 * the schema, serializes initialization, and supplies a transaction executor.
 * The marker records the PostgreSQL baseline, not the historical SQLite runs.
 * Pass { seed: false } to import the Mesh protocol and server configuration
 * rows yourself. The PostgreSQL baseline marker is still written.
 *
 * An import can defer foreign keys with SET CONSTRAINTS ALL DEFERRED. Import
 * the SQLite rowid explicitly on webapp_api_keys, webapp_signing_keys,
 * provisioning_job_logs and worker_update_job_logs.
 * Advance each identity sequence past its greatest imported positive rowid
 * before accepting writes; the other tables do not need a rowid.
 */
export async function applyControllerPostgresSchema(
  transaction: SqlExecutor,
  { seed = true }: { seed?: boolean } = {},
): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  for (const statement of schema) {
    await transaction.run(statement);
  }

  const now = new Date().toISOString();
  if (seed) {
    await transaction.run(
      `INSERT INTO mesh_protocol_state (singleton, current_version, updated_at) VALUES (1, 9, $1)`,
      [now],
    );
    await transaction.run(
      `INSERT INTO server_configuration (singleton, document) VALUES (1, '{"version":1}')`,
    );
  }
  await transaction.run(
    `INSERT INTO schema_migrations (version, name, applied_at)
     VALUES ($1, 'controller_postgres_baseline', $2)`,
    [CONTROLLER_POSTGRES_SCHEMA_VERSION, now],
  );
}

async function recordPostgresUpgrade(
  transaction: SqlExecutor,
  version: number,
  appliedAt = new Date().toISOString(),
): Promise<void> {
  await transaction.run(
    `INSERT INTO schema_migrations (version, name, applied_at)
     VALUES ($1, 'controller_postgres_baseline', $2)
     ON CONFLICT(version) DO NOTHING`,
    [version, appliedAt],
  );
}

export async function upgradeControllerPostgresFrom110(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run('ALTER TABLE mesh_worker_registrations ADD COLUMN IF NOT EXISTS controller_key_confirmed_fingerprint TEXT COLLATE "C"');
  await transaction.run('ALTER TABLE mesh_controller_grants ADD COLUMN IF NOT EXISTS worker_key_confirmed_fingerprint TEXT COLLATE "C"');
  await transaction.run('ALTER TABLE mesh_controller_relays ADD COLUMN IF NOT EXISTS controller_key_confirmed_fingerprint TEXT COLLATE "C"');
  await transaction.run('ALTER TABLE collaboration_guests ADD COLUMN IF NOT EXISTS controller_key_confirmed_fingerprint TEXT COLLATE "C"');
  await transaction.run('ALTER TABLE collaboration_connections ADD COLUMN IF NOT EXISTS local_key_confirmed_fingerprint TEXT COLLATE "C"');
  await transaction.run('ALTER TABLE webapp_signing_keys ADD COLUMN IF NOT EXISTS retired_at TEXT COLLATE "C"');
  const now = new Date().toISOString();
  await transaction.run(
    "UPDATE mesh_protocol_state SET current_version = 9, updated_at = $1 WHERE singleton = 1 AND current_version = 8",
    [now],
  );
  await recordPostgresUpgrade(transaction, 111, now);
}

export async function upgradeControllerPostgresFrom111(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS workspace_mcp_servers (
      id TEXT COLLATE "C" PRIMARY KEY,
      workspace_id TEXT COLLATE "C" NOT NULL
        REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
      user_id TEXT COLLATE "C" NOT NULL
        REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
      name TEXT COLLATE "C" NOT NULL,
      url TEXT COLLATE "C" NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      auth_mode TEXT COLLATE "C" NOT NULL CHECK (auth_mode IN ('none', 'bearer', 'basic_pat', 'custom_headers', 'oauth')),
      oauth_config_json TEXT COLLATE "C",
      credentials_json TEXT COLLATE "C",
      token_version BIGINT NOT NULL DEFAULT 0,
      token_expires_at TEXT COLLATE "C",
      status TEXT COLLATE "C" NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected', 'pending_auth', 'connected', 'auth_required', 'error')),
      last_error TEXT COLLATE "C",
      last_verified_at TEXT COLLATE "C",
      tools_json TEXT COLLATE "C" NOT NULL DEFAULT '[]',
      created_at TEXT COLLATE "C" NOT NULL,
      updated_at TEXT COLLATE "C" NOT NULL,
      UNIQUE(workspace_id, name)
    )
  `);
  await transaction.run(`
    CREATE INDEX IF NOT EXISTS idx_workspace_mcp_servers_workspace
      ON workspace_mcp_servers(workspace_id, user_id, created_at ASC, id ASC)
  `);
  await recordPostgresUpgrade(transaction, 112);
}

export async function upgradeControllerPostgresFrom112(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(`
    ALTER TABLE workspace_mcp_servers
      ADD COLUMN IF NOT EXISTS transport TEXT COLLATE "C" NOT NULL DEFAULT 'http' CHECK (transport IN ('http', 'stdio'))
  `);
  await transaction.run(`
    ALTER TABLE workspace_mcp_servers
      ADD COLUMN IF NOT EXISTS stdio_config_json TEXT COLLATE "C"
  `);
  await recordPostgresUpgrade(transaction, 113);
}

export async function upgradeControllerPostgresFrom113(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(`
    ALTER TABLE worker_update_jobs
      DROP CONSTRAINT IF EXISTS worker_update_jobs_status_check
  `);
  await transaction.run(`
    ALTER TABLE worker_update_jobs
      ADD CONSTRAINT worker_update_jobs_status_check CHECK (
        status IN ('pending', 'connecting', 'running', 'verifying', 'completed', 'not_started',
          'skipped_active', 'connection_failed', 'failed', 'interrupted', 'unconfirmed')
      )
  `);
  await recordPostgresUpgrade(transaction, 114);
}

export async function upgradeControllerPostgresFrom114(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  const { blobs, byScope, byExpiry, chunks, refs, byOwner } = attachmentSchemaV115(" IF NOT EXISTS");
  for (const statement of [blobs, byScope, byExpiry, chunks, refs, byOwner]) {
    await transaction.run(statement);
  }
  await recordPostgresUpgrade(transaction, 115);
}

export async function upgradeControllerPostgresFrom115(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(
    'ALTER TABLE mesh_worker_registrations ADD COLUMN IF NOT EXISTS display_name TEXT COLLATE "C"',
  );
  await recordPostgresUpgrade(transaction, 116);
}

export async function upgradeControllerPostgresFrom116(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(
    "ALTER TABLE chats ADD COLUMN IF NOT EXISTS worktree_working_branch_created INTEGER NOT NULL DEFAULT 0",
  );
  await recordPostgresUpgrade(transaction, 117);
}

export async function upgradeControllerPostgresFrom117(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(
    "ALTER TABLE chats ADD COLUMN IF NOT EXISTS is_live_voice_global INTEGER NOT NULL DEFAULT 0",
  );
  await recordPostgresUpgrade(transaction, 118);
}

export async function upgradeControllerPostgresFrom118(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(`
    ALTER TABLE chats
      ADD COLUMN IF NOT EXISTS parent_chat_id TEXT COLLATE "C"
      REFERENCES chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
  `);
  await transaction.run(`
    CREATE INDEX IF NOT EXISTS idx_chats_parent_chat_id
      ON chats(user_id, parent_chat_id) WHERE parent_chat_id IS NOT NULL
  `);
  await recordPostgresUpgrade(transaction, 119);
}

export async function upgradeControllerPostgresFrom119(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(
    `ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS agent_instructions TEXT COLLATE "C" NOT NULL DEFAULT ''`,
  );
  await transaction.run(
    "ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS include_user_instructions INTEGER NOT NULL DEFAULT 0",
  );
  await recordPostgresUpgrade(transaction, 120);
}

export async function upgradeControllerPostgresFrom120(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  const { secrets, byWorkspace } = workspaceSecretsSchemaV121(" IF NOT EXISTS");
  for (const statement of [secrets, byWorkspace]) {
    await transaction.run(statement);
  }
  await recordPostgresUpgrade(transaction, 121);
}

export async function upgradeControllerPostgresFrom121(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  for (const statement of chatRetentionSchema("postgres")) await transaction.run(statement);
  await recordPostgresUpgrade(transaction, 122);
}

export async function upgradeControllerPostgresFrom122(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(
    'ALTER TABLE retained_chats ADD COLUMN IF NOT EXISTS last_status_changed_at TEXT COLLATE "C"',
  );
  await recordPostgresUpgrade(transaction, 123);
}

export async function upgradeControllerPostgresFrom123(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  for (const statement of automationWorkflowSchema("postgres")) await transaction.run(statement);
  await recordPostgresUpgrade(transaction, 124);
}

export async function upgradeControllerPostgresFrom124(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  for (const statement of chatAgentProfileSchema("postgres")) await transaction.run(statement);
  await recordPostgresUpgrade(transaction, 125);
}

export async function upgradeControllerPostgresFrom125(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await migrateHomeDispatchesPostgres(transaction);
  await recordPostgresUpgrade(transaction, 126);
}

export async function upgradeControllerPostgresFrom126(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(
    'ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS description TEXT COLLATE "C"',
  );
  await recordPostgresUpgrade(transaction, 127);
}

export async function upgradeControllerPostgresFrom127(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await migrateLiveVoiceContextsPostgres(transaction);
  await recordPostgresUpgrade(transaction, 128);
}

export async function upgradeControllerPostgresFrom128(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await migrateHomeDispatchPendingRemoteReleasePostgres(transaction);
  await recordPostgresUpgrade(transaction, 129);
}

export async function upgradeControllerPostgresFrom129(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  for (const statement of chatRetentionIndexes()) await transaction.run(statement);
  await recordPostgresUpgrade(transaction, 130);
}

export async function upgradeControllerPostgresFrom130(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(
    "ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS auto_continue_on_provider_limit INTEGER NOT NULL DEFAULT 0",
  );
  await transaction.run(
    "ALTER TABLE chats ADD COLUMN IF NOT EXISTS auto_continue_on_provider_limit INTEGER NOT NULL DEFAULT 0",
  );
  await recordPostgresUpgrade(transaction, 131);
}

export async function upgradeControllerPostgresFrom131(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await transaction.run(CHAT_TURN_STATS_WORKSPACE_FINISHED_INDEX);
  await recordPostgresUpgrade(transaction, 132);
}

export async function upgradeControllerPostgresFrom132(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  const now = new Date().toISOString();
  await transaction.run(
    "ALTER TABLE mesh_worker_revocations ADD COLUMN IF NOT EXISTS created_at TEXT COLLATE \"C\" NOT NULL DEFAULT ''",
  );
  await transaction.run(
    "UPDATE mesh_worker_revocations SET created_at = $1 WHERE created_at = ''",
    [now],
  );
  await transaction.run(
    "ALTER TABLE mesh_worker_revocations ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0",
  );
  await transaction.run(
    "ALTER TABLE mesh_worker_revocations ADD COLUMN IF NOT EXISTS next_attempt_at TEXT COLLATE \"C\"",
  );
  await recordPostgresUpgrade(transaction, 133);
}

export async function upgradeControllerPostgresFrom133(transaction: SqlExecutor): Promise<void> {
  if (transaction.dialect !== "postgres") throw new Error("The Controller PostgreSQL schema requires PostgreSQL.");
  await migrateHomeDispatchDraftPostgres(transaction);
  await recordPostgresUpgrade(transaction, CONTROLLER_POSTGRES_SCHEMA_VERSION);
}
