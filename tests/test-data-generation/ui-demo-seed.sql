-- Demo-only UI seed for the consolidated schema.
--
-- Every application-owned row uses the demo-* namespace so this fixture can
-- be applied to a disposable database or to a developer database without
-- deleting unrelated records. The cleanup is intentionally explicit because
-- several tables are not connected to webapp_users by a foreign key.

PRAGMA foreign_keys = ON;
BEGIN TRANSACTION;

-- Remove only rows owned by this fixture, in child-to-parent order.
DELETE FROM provisioning_job_logs WHERE job_id LIKE 'demo-%';
DELETE FROM chat_transcript_entries WHERE chat_id LIKE 'demo-%';
DELETE FROM chat_transcript_meta WHERE chat_id LIKE 'demo-%';
DELETE FROM automation_run_transcript_entries WHERE automation_run_id LIKE 'demo-%';
DELETE FROM automation_run_transcript_meta WHERE automation_run_id LIKE 'demo-%';
DELETE FROM automation_runs WHERE id LIKE 'demo-%' OR automation_id LIKE 'demo-%';
DELETE FROM provisioning_jobs WHERE id LIKE 'demo-%';
DELETE FROM terminal_sessions WHERE id LIKE 'demo-%';
DELETE FROM preview_sessions WHERE id LIKE 'demo-%';
DELETE FROM chats WHERE id LIKE 'demo-%';
DELETE FROM automations WHERE id LIKE 'demo-%';
DELETE FROM clanky_context_api_keys
WHERE api_key_id LIKE 'demo-%' OR context_id LIKE 'demo-%';
DELETE FROM workspace_worker_enrollments
WHERE id LIKE 'demo-%' OR token_id LIKE 'demo-%' OR workspace_id LIKE 'demo-%';
DELETE FROM workspaces WHERE id LIKE 'demo-%';
DELETE FROM mesh_enrollment_tokens WHERE id LIKE 'demo-%' OR user_id = 'demo-user';
DELETE FROM mesh_worker_registrations
WHERE local_user_id = 'demo-user' AND worker_node_id LIKE 'demo-%';
DELETE FROM mesh_controller_grants WHERE controller_node_id LIKE 'demo-%';
DELETE FROM mesh_worker_kill_nonces WHERE nonce LIKE 'demo-%';
DELETE FROM execution_hosts WHERE id LIKE 'demo-%';
DELETE FROM preferences WHERE user_id = 'demo-user';
DELETE FROM mesh_node_identity WHERE node_id LIKE 'demo-%';
DELETE FROM mesh_controller_relays WHERE relay_url LIKE 'http://demo-%';
DELETE FROM webapp_users WHERE id = 'demo-user';

INSERT INTO webapp_users (
  id, username, role, auth_version, created_at, updated_at, last_login_at, disabled_at
) VALUES (
  'demo-user', 'demo', 'owner', 1,
  '2026-04-16T18:00:00.000Z', '2026-04-17T14:00:00.000Z',
  '2026-04-17T13:55:00.000Z', NULL
)
ON CONFLICT(id) DO UPDATE SET
  username = excluded.username,
  role = excluded.role,
  auth_version = excluded.auth_version,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  last_login_at = excluded.last_login_at,
  disabled_at = excluded.disabled_at;

INSERT INTO preferences (key, user_id, value) VALUES
  ('last-model', 'demo-user', '{"providerID":"copilot","modelID":"gpt-5.2","variant":""}'),
  ('last-directory', 'demo-user', '/workspaces/demo-storefront'),
  ('markdown-rendering', 'demo-user', '"rich"'),
  ('file-explorer-full-tree', 'demo-user', 'true'),
  ('quick-chat', 'demo-user', '{"providerID":"copilot","modelID":"gpt-5.2","variant":""}')
ON CONFLICT(key, user_id) DO UPDATE SET value = excluded.value;

INSERT INTO execution_hosts (
  id, user_id, kind, source_id, target_key, revision, revoked_at,
  created_at, updated_at, platform_os, platform_architecture, capabilities_json
) VALUES
  (
    'demo-host-local', 'demo-user', 'local', 'demo-local-node', 'demo-target-local', 1, NULL,
    '2026-04-16T18:00:00.000Z', '2026-04-17T13:50:00.000Z', 'linux', 'x64',
    '{"commandExecution":1,"fileOperations":2,"git":2,"managedWorktrees":2,"interactiveTerminal":1,"provisioning":1,"environmentLifecycle":1,"tcpTunnel":1,"serverHealth":1}'
  ),
  (
    'demo-host-build', 'demo-user', 'mesh', 'demo-build-node', 'demo-target-build', 3, NULL,
    '2026-04-16T18:01:00.000Z', '2026-04-17T13:45:00.000Z', 'linux', 'x64',
    '{"commandExecution":1,"fileOperations":2,"git":2,"managedWorktrees":2,"interactiveTerminal":1,"provisioning":1,"environmentLifecycle":1,"tcpTunnel":1,"serverHealth":1}'
  ),
  (
    'demo-host-mesh', 'demo-user', 'mesh', 'demo-worker-node', 'demo-target-mesh', 2, NULL,
    '2026-04-16T18:02:00.000Z', '2026-04-17T13:48:00.000Z', 'linux', 'arm64',
    '{"commandExecution":1,"fileOperations":2,"git":2,"managedWorktrees":2,"interactiveTerminal":1,"tcpTunnel":1,"serverHealth":1}'
  )
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  kind = excluded.kind,
  source_id = excluded.source_id,
  target_key = excluded.target_key,
  revision = excluded.revision,
  revoked_at = excluded.revoked_at,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  platform_os = excluded.platform_os,
  platform_architecture = excluded.platform_architecture,
  capabilities_json = excluded.capabilities_json;

-- Mesh identity and relay pairing are runtime singletons. Never seed fake
-- private or paired identities; the server creates or preserves the real
-- local identity. Controller grants below still provide representative Mesh
-- state for the UI.
INSERT INTO mesh_controller_grants (
  controller_node_id, controller_instance_name, controller_public_key,
  controller_fingerprint, controller_encryption_public_key, grant_status,
  created_at, updated_at, controller_endpoint, route_kind, relay_url, relay_fingerprint,
  controller_supported_protocol_versions_json, controller_preferred_protocol_version,
  controller_negotiated_protocol_version
) VALUES (
  'demo-controller-node', 'Demo Clanky Controller',
  '-----BEGIN PUBLIC KEY-----
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE98r8mGbfOV6w+SpfKbguVcrki2f+kMMa
rsqcLKJ+XHNlxo/zs9WpHfs8xf3YX8JqlzTxfG5IKAJ5oEZCSvkmog6uhE68y45m
Pg6hZkIHimI8iycs22ei+V3hQrbZgU5c
-----END PUBLIC KEY-----',
  'sha256:2deee126d6b0300a1246434d37a43989e9d819129edd579dd7ea7c7061b137ac',
  '-----BEGIN PUBLIC KEY-----
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAESthdLeuoNr1fMuHo3vI4nHIMdcHFIcUV
yo8oVZ0rEMKI0S8nfSJi4TOEEAP0tYkr1qF2HXJWp6eA1BxmH4MtrLRT6umjUte9
7hBFtbJKv6oALeNEtqL1iHTUiso7lDnK
-----END PUBLIC KEY-----',
  'active',
  '2026-04-16T18:00:00.000Z', '2026-04-17T13:45:00.000Z',
  'https://clanky.demo.internal', 'relay',
  'https://relay.demo.internal', 'sha256:7bb5a241e89b95517c51ad6a3b5fe1b8ff8b7298c2a21e3711baeb702838f2d9',
  '[9]', 9, 9
)
ON CONFLICT(controller_node_id) DO UPDATE SET
  controller_instance_name = excluded.controller_instance_name,
  controller_public_key = excluded.controller_public_key,
  controller_fingerprint = excluded.controller_fingerprint,
  controller_encryption_public_key = excluded.controller_encryption_public_key,
  grant_status = excluded.grant_status,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  controller_endpoint = excluded.controller_endpoint,
  route_kind = excluded.route_kind,
  relay_url = excluded.relay_url,
  relay_fingerprint = excluded.relay_fingerprint,
  controller_supported_protocol_versions_json = excluded.controller_supported_protocol_versions_json,
  controller_preferred_protocol_version = excluded.controller_preferred_protocol_version,
  controller_negotiated_protocol_version = excluded.controller_negotiated_protocol_version;

INSERT INTO mesh_enrollment_tokens (
  id, user_id, token_hash, name, controller_node_id, controller_fingerprint,
  purpose, workspace_worker_enrollment_id, created_at, expires_at, consumed_at
) VALUES (
  'demo-enrollment-token', 'demo-user', 'sha256:demo-enrollment-token',
  'Demo workspace worker', 'demo-controller-node', 'sha256:2deee126d6b0300a1246434d37a43989e9d819129edd579dd7ea7c7061b137ac',
  'workspace_worker', 'demo-worker-enrollment',
  '2026-04-17T12:00:00.000Z', '2026-04-18T12:00:00.000Z', NULL
)
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  token_hash = excluded.token_hash,
  name = excluded.name,
  controller_node_id = excluded.controller_node_id,
  controller_fingerprint = excluded.controller_fingerprint,
  purpose = excluded.purpose,
  workspace_worker_enrollment_id = excluded.workspace_worker_enrollment_id,
  created_at = excluded.created_at,
  expires_at = excluded.expires_at,
  consumed_at = excluded.consumed_at;

INSERT INTO mesh_worker_registrations (
  worker_node_id, local_user_id, worker_instance_name, worker_endpoint,
  worker_transport, worker_public_key, worker_fingerprint,
  worker_encryption_public_key, worker_directory, worker_capabilities_json,
  worker_accept_remote_execution, worker_config_revision, registration_scope,
  workspace_worker_enrollment_id, workspace_id, grant_status, last_seen_at,
  created_at, updated_at, worker_tls_certificate, worker_tls_fingerprint,
  route_kind, relay_url, relay_fingerprint, worker_platform_os, worker_platform_architecture,
  worker_supported_protocol_versions_json, worker_preferred_protocol_version,
  worker_negotiated_protocol_version
) VALUES (
  'demo-worker-node', 'demo-user', 'Demo Mesh Worker', 'https://mesh.demo.internal',
  'https',
  '-----BEGIN PUBLIC KEY-----
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAESFD1IyvNgGNqhvZLo6RIE77AXwnSlXld
t10TAtKAymq+F3EAoElO1WgNxK+gmGuwv6TRG/ZLnUZt53Ta/Nip5oqY3BOVv2Zk
bHp4GlRPTgYmyx1k4VBsnYCq5A+3FNdF
-----END PUBLIC KEY-----',
  'sha256:d5d48602f826e77fe975d8f3b1ccafc9c6b8e0e3f5776ee49bf4031e7369269a',
  '-----BEGIN PUBLIC KEY-----
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAECDP6t0cYR4+Gx6zGZ9G0KfIygcx7vjmX
nMER5t4FSbdMEekcolnQHmz23T9vrqFDCBO6vYsikoDp/JZvfocHVQpAMDhcDfRo
pXw8XfZlh+2AhFmNoKWdd516hv/bW+LH
-----END PUBLIC KEY-----',
  '/srv/mesh',
  '{"commandExecution":1,"fileOperations":2,"git":2,"managedWorktrees":2,"interactiveTerminal":1,"tcpTunnel":1,"serverHealth":1}',
  1, 4, 'global', NULL, NULL, 'active', '2026-04-17T13:49:00.000Z',
  '2026-04-16T18:00:00.000Z', '2026-04-17T13:49:00.000Z',
  'demo-tls-certificate', 'sha256:85909f5e330f0a9bd7000fa0c3242344237a56de6ea00f3b6977fc2a83a7e019',
  'direct', NULL, NULL, 'linux', 'arm64',
  '[9]', 9, 9
)
ON CONFLICT(local_user_id, worker_node_id) DO UPDATE SET
  worker_instance_name = excluded.worker_instance_name,
  worker_endpoint = excluded.worker_endpoint,
  worker_transport = excluded.worker_transport,
  worker_public_key = excluded.worker_public_key,
  worker_fingerprint = excluded.worker_fingerprint,
  worker_encryption_public_key = excluded.worker_encryption_public_key,
  worker_directory = excluded.worker_directory,
  worker_capabilities_json = excluded.worker_capabilities_json,
  worker_accept_remote_execution = excluded.worker_accept_remote_execution,
  worker_config_revision = excluded.worker_config_revision,
  registration_scope = excluded.registration_scope,
  workspace_worker_enrollment_id = excluded.workspace_worker_enrollment_id,
  workspace_id = excluded.workspace_id,
  grant_status = excluded.grant_status,
  last_seen_at = excluded.last_seen_at,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  worker_tls_certificate = excluded.worker_tls_certificate,
  worker_tls_fingerprint = excluded.worker_tls_fingerprint,
  route_kind = excluded.route_kind,
  relay_url = excluded.relay_url,
  relay_fingerprint = excluded.relay_fingerprint,
  worker_platform_os = excluded.worker_platform_os,
  worker_platform_architecture = excluded.worker_platform_architecture,
  worker_supported_protocol_versions_json = excluded.worker_supported_protocol_versions_json,
  worker_preferred_protocol_version = excluded.worker_preferred_protocol_version,
  worker_negotiated_protocol_version = excluded.worker_negotiated_protocol_version;

INSERT INTO mesh_worker_kill_nonces (nonce, expires_at) VALUES
  ('demo-kill-nonce', '2026-04-18T12:00:00.000Z')
ON CONFLICT(nonce) DO UPDATE SET expires_at = excluded.expires_at;

INSERT INTO workspace_worker_enrollments (
  id, user_id, token_id, name, status, worker_node_id, workspace_id,
  claimed_by, error_code, error_message, created_at, expires_at,
  connected_at, attached_at, updated_at
) VALUES (
  'demo-worker-enrollment', 'demo-user', 'demo-enrollment-token',
  'Mesh worker for Analytics Lab', 'attached', 'demo-worker-node',
  'demo-workspace-mesh', 'demo-user', NULL, NULL,
  '2026-04-17T12:00:00.000Z', '2026-04-18T12:00:00.000Z',
  '2026-04-17T12:02:00.000Z', '2026-04-17T12:05:00.000Z',
  '2026-04-17T13:49:00.000Z'
)
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  token_id = excluded.token_id,
  name = excluded.name,
  status = excluded.status,
  worker_node_id = excluded.worker_node_id,
  workspace_id = excluded.workspace_id,
  claimed_by = excluded.claimed_by,
  error_code = excluded.error_code,
  error_message = excluded.error_message,
  created_at = excluded.created_at,
  expires_at = excluded.expires_at,
  connected_at = excluded.connected_at,
  attached_at = excluded.attached_at,
  updated_at = excluded.updated_at;

INSERT INTO workspaces (
  id, user_id, name, directory, workspace_type, execution_target_revision,
  execution_host_id, execution_host_revision, server_settings, created_at, updated_at,
  is_private, archived, allow_clanky_context, source_directory, repo_url, base_path,
  devcontainer_subpath, provisioning_host_id, provisioning_host_revision, allow_worktrees
) VALUES
  (
    'demo-workspace-local', 'demo-user', 'Storefront Web', '/workspaces/demo-storefront',
    'git', 2, 'demo-host-local', 1, '{"agent":{"adapter":"opencode2","provider":"opencode"}}',
    '2026-04-16T17:50:00.000Z', '2026-04-17T13:30:00.000Z',
    0, 0, 1, NULL, 'https://github.com/example/demo-storefront', NULL, NULL, NULL, NULL, 1
  ),
  (
    'demo-workspace-remote', 'demo-user', 'Billing API', '/srv/workspaces/billing-api',
    'git', 4, 'demo-host-build', 3, '{"agent":{"adapter":"copilot","provider":"copilot"}}',
    '2026-04-16T17:55:00.000Z', '2026-04-17T13:35:00.000Z',
    0, 0, 1, '/srv/workspaces', 'https://github.com/example/billing-api',
    '/srv/workspaces', '.devcontainer/api', 'demo-host-build', 3, 1
  ),
  (
    'demo-workspace-mesh', 'demo-user', 'Analytics Lab', '/srv/mesh/analytics-lab',
    'directory', 3, 'demo-host-mesh', 2, '{"agent":{"adapter":"codex","provider":"codex"}}',
    '2026-04-17T09:00:00.000Z', '2026-04-17T13:42:00.000Z',
    1, 0, 0, '/srv/mesh', NULL, '/srv/mesh', NULL, 'demo-host-mesh', 2, 0
  )
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  name = excluded.name,
  directory = excluded.directory,
  workspace_type = excluded.workspace_type,
  execution_target_revision = excluded.execution_target_revision,
  execution_host_id = excluded.execution_host_id,
  execution_host_revision = excluded.execution_host_revision,
  server_settings = excluded.server_settings,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  is_private = excluded.is_private,
  archived = excluded.archived,
  allow_clanky_context = excluded.allow_clanky_context,
  source_directory = excluded.source_directory,
  repo_url = excluded.repo_url,
  base_path = excluded.base_path,
  devcontainer_subpath = excluded.devcontainer_subpath,
  provisioning_host_id = excluded.provisioning_host_id,
  provisioning_host_revision = excluded.provisioning_host_revision,
  allow_worktrees = excluded.allow_worktrees;

INSERT INTO chats (
  id, user_id, name, source_kind, workspace_id, scope, directory,
  created_at, updated_at, is_private, model_provider_id, model_model_id, model_variant,
  use_worktree, auto_approve_permissions, skip_base_branch_sync, base_branch, mode,
  status, started_at, completed_at, last_activity_at, session_id, session_server_url,
  error_message, error_timestamp, error_code, worktree_original_branch,
  worktree_working_branch, worktree_path, pending_permission_requests,
  queued_messages, active_message_id, interrupt_requested, connection_status,
  startup_stage, execution_host_id, execution_host_revision
) VALUES
  (
    'demo-chat-storefront', 'demo-user', 'Storefront pairing session', 'workspace',
    'demo-workspace-local', 'workspace', '/workspaces/demo-storefront',
    '2026-04-17T12:40:00.000Z', '2026-04-17T13:49:00.000Z', 0,
    'copilot', 'gpt-5.2', '', 1, 0, 0, 'main', 'chat', 'idle',
    '2026-04-17T12:40:00.000Z', NULL, '2026-04-17T13:49:00.000Z',
    'demo-chat-session-storefront', 'http://127.0.0.1:4301', NULL, NULL, NULL,
    'main', 'chat/demo-storefront', '/workspaces/demo-storefront/.clanky-chats/demo-chat-storefront',
    '[{"requestId":"demo-permission-1","sessionId":"demo-chat-session-storefront","permission":"run_command","patterns":["bun test"],"status":"pending","createdAt":"2026-04-17T13:48:00.000Z"}]',
    '[{"id":"demo-queued-message","content":"Can you summarize the failing test?","createdAt":"2026-04-17T13:49:00.000Z"}]',
    'demo-message-active', 0, 'disconnected', NULL, 'demo-host-local', 1
  ),
  (
    'demo-chat-host', 'demo-user', 'Direct Mesh host chat', 'execution_host',
    NULL, 'workspace', '/srv/mesh/analytics-lab',
    '2026-04-17T09:30:00.000Z', '2026-04-17T11:45:00.000Z', 1,
    'codex', 'gpt-5.2', '', 0, 1, 1, NULL, 'chat', 'done',
    '2026-04-17T09:30:00.000Z', '2026-04-17T11:45:00.000Z', '2026-04-17T11:44:00.000Z',
    'demo-chat-session-host', 'http://127.0.0.1:4303', NULL, NULL, NULL,
    NULL, NULL, NULL, '[]', '[]', NULL, 0, 'disconnected', NULL, 'demo-host-mesh', 2
  ),
  (
    'demo-chat-ops', 'demo-user', 'Operations incident triage', 'workspace',
    'demo-workspace-remote', 'workspace', '/srv/workspaces/billing-api',
    '2026-04-17T11:00:00.000Z', '2026-04-17T11:18:00.000Z', 0,
    'copilot', 'gpt-5.2', 'fast', 0, 1, 0, 'main', 'chat', 'failed',
    '2026-04-17T11:00:00.000Z', '2026-04-17T11:18:00.000Z', '2026-04-17T11:18:00.000Z',
    NULL, NULL, 'The remote provider became unavailable.', '2026-04-17T11:18:00.000Z',
    'provider_unavailable', NULL, NULL, NULL, '[]', '[]', NULL, 0,
    'provider_unavailable', 'connecting_provider', 'demo-host-build', 3
  )
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  name = excluded.name,
  source_kind = excluded.source_kind,
  workspace_id = excluded.workspace_id,
  scope = excluded.scope,
  directory = excluded.directory,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  is_private = excluded.is_private,
  model_provider_id = excluded.model_provider_id,
  model_model_id = excluded.model_model_id,
  model_variant = excluded.model_variant,
  use_worktree = excluded.use_worktree,
  auto_approve_permissions = excluded.auto_approve_permissions,
  skip_base_branch_sync = excluded.skip_base_branch_sync,
  base_branch = excluded.base_branch,
  mode = excluded.mode,
  status = excluded.status,
  started_at = excluded.started_at,
  completed_at = excluded.completed_at,
  last_activity_at = excluded.last_activity_at,
  session_id = excluded.session_id,
  session_server_url = excluded.session_server_url,
  error_message = excluded.error_message,
  error_timestamp = excluded.error_timestamp,
  error_code = excluded.error_code,
  worktree_original_branch = excluded.worktree_original_branch,
  worktree_working_branch = excluded.worktree_working_branch,
  worktree_path = excluded.worktree_path,
  pending_permission_requests = excluded.pending_permission_requests,
  queued_messages = excluded.queued_messages,
  active_message_id = excluded.active_message_id,
  interrupt_requested = excluded.interrupt_requested,
  connection_status = excluded.connection_status,
  startup_stage = excluded.startup_stage,
  execution_host_id = excluded.execution_host_id,
  execution_host_revision = excluded.execution_host_revision;

INSERT INTO automations (
  id, user_id, name, workspace_id, directory, prompt, code, generation_chat_id,
  model_provider_id, model_model_id, model_variant, base_branch, use_worktree,
  schedule_start_at_local, schedule_timezone, schedule_interval_value,
  schedule_interval_unit, schedule_next_run_at, enabled, mode, created_at, updated_at,
  is_private, status, last_run_at, next_run_at, last_skipped_at,
  last_error_message, last_error_timestamp, last_error_code, active_run_id
) VALUES
  (
    'demo-automation-billing', 'demo-user', 'Billing risk review', 'demo-workspace-remote',
    '/srv/workspaces/billing-api',
    'Review recent billing changes and summarize risks for the team.',
    'Review changed files, run focused tests, and report actionable risks.',
    'demo-chat-ops', 'copilot', 'gpt-5.2', '', 'main', 1, '2026-04-17T09:00',
    'America/New_York', 1, 'days', '2030-04-18T13:00:00.000Z', 0, 'paused',
    '2026-04-16T18:00:00.000Z', '2026-04-17T13:45:00.000Z', 0, 'running',
    '2026-04-17T13:40:00.000Z', '2026-04-18T13:00:00.000Z', NULL, NULL, NULL, NULL,
    'demo-automation-run-billing'
  ),
  (
    'demo-automation-docs', 'demo-user', 'Documentation gardener', 'demo-workspace-local',
    '/workspaces/demo-storefront',
    'Keep the product documentation aligned with the latest UI behavior.',
    NULL, NULL, 'claude', 'claude-sonnet', '', 'main', 0, '2026-04-17T07:30',
    'UTC', 1, 'weeks', '2030-04-24T07:30:00.000Z', 0, 'error',
    '2026-04-10T18:00:00.000Z', '2026-04-17T12:00:00.000Z', 0, 'error',
    '2026-04-17T12:00:00.000Z', NULL, '2026-04-17T11:58:00.000Z',
    'The provider rejected the configured model.', '2026-04-17T12:00:00.000Z',
    'provider_model_unavailable',
    'demo-automation-run-docs'
  )
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  name = excluded.name,
  workspace_id = excluded.workspace_id,
  directory = excluded.directory,
  prompt = excluded.prompt,
  code = excluded.code,
  generation_chat_id = excluded.generation_chat_id,
  model_provider_id = excluded.model_provider_id,
  model_model_id = excluded.model_model_id,
  model_variant = excluded.model_variant,
  base_branch = excluded.base_branch,
  use_worktree = excluded.use_worktree,
  schedule_start_at_local = excluded.schedule_start_at_local,
  schedule_timezone = excluded.schedule_timezone,
  schedule_interval_value = excluded.schedule_interval_value,
  schedule_interval_unit = excluded.schedule_interval_unit,
  schedule_next_run_at = excluded.schedule_next_run_at,
  enabled = excluded.enabled,
  mode = excluded.mode,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  is_private = excluded.is_private,
  status = excluded.status,
  last_run_at = excluded.last_run_at,
  next_run_at = excluded.next_run_at,
  last_skipped_at = excluded.last_skipped_at,
  last_error_message = excluded.last_error_message,
  last_error_timestamp = excluded.last_error_timestamp,
  last_error_code = excluded.last_error_code,
  active_run_id = excluded.active_run_id;

INSERT INTO automation_runs (
  id, user_id, automation_id, chat_id, status, trigger, scheduled_for, started_at,
  completed_at, skip_reason, error_message, error_timestamp, error_code,
  session_id, session_server_url, worktree_original_branch, worktree_working_branch,
  worktree_path, pending_permission_requests, attachments, config_snapshot,
  created_at, updated_at
) VALUES
  (
    'demo-automation-run-billing', 'demo-user', 'demo-automation-billing', 'demo-chat-ops',
    'running', 'manual', '2026-04-17T13:40:00.000Z', '2026-04-17T13:40:00.000Z',
    NULL, NULL, NULL, NULL, NULL, 'demo-automation-session-billing', 'http://127.0.0.1:4302',
    'main', 'automations/demo-automation-billing', '/srv/workspaces/billing-api/.clanky-worktrees/demo-automation-billing',
    '[{"requestId":"demo-automation-permission","permission":"git_push","status":"pending"}]',
    '[]',
    '{"name":"Billing risk review","workspaceId":"demo-workspace-remote","directory":"/srv/workspaces/billing-api","prompt":"Review recent billing changes and summarize risks for the team.","model":{"providerID":"copilot","modelID":"gpt-5.2","variant":""},"useWorktree":true,"schedule":{"startAtLocal":"2026-04-17T09:00","timezone":"America/New_York","interval":{"value":1,"unit":"days"},"nextRunAt":"2026-04-18T13:00:00.000Z"}}',
    '2026-04-17T13:40:00.000Z', '2026-04-17T13:49:00.000Z'
  ),
  (
    'demo-automation-run-docs', 'demo-user', 'demo-automation-docs', NULL,
    'failed', 'schedule', '2026-04-17T12:00:00.000Z', '2026-04-17T12:00:00.000Z', NULL,
    'Provider model unavailable', 'The provider rejected the configured model.',
    '2026-04-17T12:00:00.000Z', 'provider_model_unavailable', NULL, NULL,
    'main', 'automations/demo-automation-docs', NULL, '[]', '[]',
    '{"name":"Documentation gardener","workspaceId":"demo-workspace-local","directory":"/workspaces/demo-storefront","prompt":"Keep the product documentation aligned with the latest UI behavior.","model":{"providerID":"claude","modelID":"claude-sonnet","variant":""},"useWorktree":false,"schedule":{"startAtLocal":"2026-04-17T07:30","timezone":"UTC","interval":{"value":1,"unit":"weeks"},"nextRunAt":"2026-04-24T07:30:00.000Z"}}',
    '2026-04-17T12:00:00.000Z', '2026-04-17T12:00:00.000Z'
  )
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  automation_id = excluded.automation_id,
  chat_id = excluded.chat_id,
  status = excluded.status,
  trigger = excluded.trigger,
  scheduled_for = excluded.scheduled_for,
  started_at = excluded.started_at,
  completed_at = excluded.completed_at,
  skip_reason = excluded.skip_reason,
  error_message = excluded.error_message,
  error_timestamp = excluded.error_timestamp,
  error_code = excluded.error_code,
  session_id = excluded.session_id,
  session_server_url = excluded.session_server_url,
  worktree_original_branch = excluded.worktree_original_branch,
  worktree_working_branch = excluded.worktree_working_branch,
  worktree_path = excluded.worktree_path,
  pending_permission_requests = excluded.pending_permission_requests,
  attachments = excluded.attachments,
  config_snapshot = excluded.config_snapshot,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at;

INSERT INTO terminal_sessions (
  id, user_id, name, workspace_id, directory, workspace_execution_target_revision,
  execution_host_id, execution_host_revision, created_at, updated_at, is_private,
  status, last_connected_at, error_message
) VALUES
  (
    'demo-terminal-local', 'demo-user', 'Storefront shell', 'demo-workspace-local',
    '/workspaces/demo-storefront', 2, 'demo-host-local', 1, '2026-04-17T12:30:00.000Z',
    '2026-04-17T13:45:00.000Z', 0, 'connected', '2026-04-17T13:45:00.000Z',
    NULL
  ),
  (
    'demo-terminal-remote', 'demo-user', 'Billing shell', 'demo-workspace-remote',
    '/srv/workspaces/billing-api', 4, 'demo-host-build', 3, '2026-04-17T11:30:00.000Z',
    '2026-04-17T13:20:00.000Z', 0, 'ready', '2026-04-17T13:20:00.000Z',
    NULL
  ),
  (
    'demo-terminal-mesh', 'demo-user', 'Analytics worker shell', NULL,
    '/srv/mesh/analytics-lab', NULL,
    'demo-host-mesh', 2, '2026-04-17T09:40:00.000Z', '2026-04-17T11:45:00.000Z',
    1, 'failed', '2026-04-17T11:44:00.000Z',
    'Worker disconnected while opening the shell.'
  )
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  name = excluded.name,
  workspace_id = excluded.workspace_id,
  directory = excluded.directory,
  workspace_execution_target_revision = excluded.workspace_execution_target_revision,
  execution_host_id = excluded.execution_host_id,
  execution_host_revision = excluded.execution_host_revision,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  is_private = excluded.is_private,
  status = excluded.status,
  last_connected_at = excluded.last_connected_at,
  error_message = excluded.error_message;

INSERT INTO preview_sessions (
  id, user_id, target_kind, workspace_id, execution_host_id, execution_host_revision,
  remote_host, remote_port, local_host, local_port, local_url, initial_path,
  cli_client_id, cli_hostname, created_at, updated_at, status, connected_at,
  closed_at, error_message
) VALUES
  (
    'demo-preview-storefront', 'demo-user', 'workspace', 'demo-workspace-local',
    'demo-host-local', 1, '127.0.0.1', 4173, '127.0.0.1', 54173,
    'http://127.0.0.1:54173', '/', 'demo-preview-cli', 'demo-workstation',
    '2026-04-17T12:45:00.000Z', '2026-04-17T13:45:00.000Z',
    'active', '2026-04-17T12:45:30.000Z', NULL, NULL
  ),
  (
    'demo-preview-mesh', 'demo-user', 'workspace', 'demo-workspace-mesh',
    'demo-host-mesh', 2, '127.0.0.1', 3000, '127.0.0.1', 53000,
    'http://127.0.0.1:53000', '/dashboard', 'demo-preview-mesh-cli', 'demo-laptop',
    '2026-04-17T10:10:00.000Z', '2026-04-17T11:42:00.000Z',
    'error', '2026-04-17T10:10:30.000Z', NULL,
    'Mesh worker stopped responding while forwarding the preview.'
  ),
  (
    'demo-preview-server', 'demo-user', 'server', NULL, 'demo-host-build', 3,
    '127.0.0.1', 8080, '127.0.0.1', 58080, 'http://127.0.0.1:58080',
    '/health', 'demo-preview-server-cli', 'demo-workstation',
    '2026-04-16T15:00:00.000Z', '2026-04-16T18:00:00.000Z',
    'closed', '2026-04-16T15:00:30.000Z', '2026-04-16T18:00:00.000Z', NULL
  )
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  target_kind = excluded.target_kind,
  workspace_id = excluded.workspace_id,
  execution_host_id = excluded.execution_host_id,
  execution_host_revision = excluded.execution_host_revision,
  remote_host = excluded.remote_host,
  remote_port = excluded.remote_port,
  local_host = excluded.local_host,
  local_port = excluded.local_port,
  local_url = excluded.local_url,
  initial_path = excluded.initial_path,
  cli_client_id = excluded.cli_client_id,
  cli_hostname = excluded.cli_hostname,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  status = excluded.status,
  connected_at = excluded.connected_at,
  closed_at = excluded.closed_at,
  error_message = excluded.error_message;

INSERT INTO provisioning_jobs (
  id, user_id, config_json, state_json, status, workspace_id,
  created_at, updated_at, execution_host_id, execution_host_revision
) VALUES
  (
    'demo-provision-running', 'demo-user',
    '{"id":"demo-provision-running","name":"Provision Analytics Lab","executionHostBinding":{"host":{"kind":"mesh","nodeId":"demo-worker-node"},"targetKey":"demo-target-mesh","revision":2},"workspaceWorkerEnrollmentId":"demo-worker-enrollment","workerEnrollmentId":"demo-worker-enrollment","workerEnrollmentRoute":"relay","repoUrl":"https://github.com/example/analytics-lab","basePath":"/srv/mesh","devcontainerSubpath":".devcontainer","provider":"codex","mode":"provision","createdAt":"2026-04-17T10:00:00.000Z"}',
    '{"status":"interrupted","currentStep":"environment_up","targetDirectory":"/srv/mesh/analytics-lab","resolvedDirectory":"/srv/mesh/analytics-lab","error":{"code":"server_restarted","message":"Provisioning was interrupted because the Clanky server restarted.","step":"environment_up"},"updatedAt":"2026-04-17T13:45:00.000Z","startedAt":"2026-04-17T10:05:00.000Z","completedAt":"2026-04-17T13:45:00.000Z"}',
    'interrupted', 'demo-workspace-mesh', '2026-04-17T10:00:00.000Z', '2026-04-17T13:45:00.000Z',
    'demo-host-mesh', 2
  ),
  (
    'demo-provision-failed', 'demo-user',
    '{"id":"demo-provision-failed","name":"Rebuild Billing API","executionHostBinding":{"host":{"kind":"mesh","nodeId":"demo-build-node"},"targetKey":"demo-target-build","revision":3},"repoUrl":"https://github.com/example/billing-api","basePath":"/srv/workspaces","devcontainerSubpath":".devcontainer/api","provider":"copilot","mode":"rebuild","workspaceId":"demo-workspace-remote","targetDirectory":"/srv/workspaces/billing-api","createdAt":"2026-04-17T08:00:00.000Z"}',
    '{"status":"failed","currentStep":"environment_rebuild","targetDirectory":"/srv/workspaces/billing-api","resolvedDirectory":"/srv/workspaces/billing-api","error":{"code":"environment_rebuild_failed","message":"The remote environment rebuild exited with status 1.","step":"environment_rebuild"},"updatedAt":"2026-04-17T08:20:00.000Z","startedAt":"2026-04-17T08:05:00.000Z"}',
    'failed', 'demo-workspace-remote', '2026-04-17T08:00:00.000Z', '2026-04-17T08:20:00.000Z',
    'demo-host-build', 3
  ),
  (
    'demo-provision-completed', 'demo-user',
    '{"id":"demo-provision-completed","name":"Provision Storefront Web","executionHostBinding":{"host":{"kind":"local","nodeId":"demo-local-node"},"targetKey":"demo-target-local","revision":1},"repoUrl":"https://github.com/example/demo-storefront","basePath":"/workspaces","provider":"opencode","mode":"provision","createdAt":"2026-04-15T09:00:00.000Z"}',
    '{"status":"completed","currentStep":"workspace_ready","targetDirectory":"/workspaces/demo-storefront","resolvedDirectory":"/workspaces/demo-storefront","workspaceId":"demo-workspace-local","workspaceAction":"created","completedAt":"2026-04-15T09:30:00.000Z","updatedAt":"2026-04-15T09:30:00.000Z","startedAt":"2026-04-15T09:05:00.000Z"}',
    'completed', 'demo-workspace-local', '2026-04-15T09:00:00.000Z', '2026-04-15T09:30:00.000Z',
    'demo-host-local', 1
  )
ON CONFLICT(id) DO UPDATE SET
  user_id = excluded.user_id,
  config_json = excluded.config_json,
  state_json = excluded.state_json,
  status = excluded.status,
  workspace_id = excluded.workspace_id,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  execution_host_id = excluded.execution_host_id,
  execution_host_revision = excluded.execution_host_revision;

INSERT INTO provisioning_job_logs (id, job_id, source, text, timestamp, step) VALUES
  ('demo-provision-log-1', 'demo-provision-running', 'system', 'Worker accepted provisioning job.', '2026-04-17T10:05:00.000Z', 'prepare_directory'),
  ('demo-provision-log-2', 'demo-provision-running', 'stdout', 'Starting environment for analytics-lab.', '2026-04-17T13:44:00.000Z', 'environment_up'),
  ('demo-provision-log-3', 'demo-provision-failed', 'stderr', 'environment: command exited with status 1', '2026-04-17T08:20:00.000Z', 'environment_rebuild'),
  ('demo-provision-log-4', 'demo-provision-completed', 'system', 'Workspace is ready.', '2026-04-15T09:30:00.000Z', 'workspace_ready')
ON CONFLICT(id) DO UPDATE SET
  job_id = excluded.job_id,
  source = excluded.source,
  text = excluded.text,
  timestamp = excluded.timestamp,
  step = excluded.step;

INSERT INTO chat_transcript_entries (
  chat_id, user_id, entry_id, kind, timestamp, sequence, payload,
  tool_name, tool_status, tool_input, tool_output, tool_extras, message_role,
  created_at, updated_at
) VALUES
  (
    'demo-chat-storefront', 'demo-user', 'message:demo-chat-storefront-user', 'message',
    '2026-04-17T13:46:00.000Z', 0,
    '{"id":"demo-chat-storefront-user","role":"user","content":"Can you inspect the failing test and suggest a fix?","timestamp":"2026-04-17T13:46:00.000Z"}',
    NULL, NULL, NULL, NULL, NULL, 'user', '2026-04-17T13:46:00.000Z', '2026-04-17T13:46:00.000Z'
  ),
  (
    'demo-chat-storefront', 'demo-user', 'message:demo-chat-storefront-assistant', 'message',
    '2026-04-17T13:47:00.000Z', 1,
    '{"id":"demo-chat-storefront-assistant","role":"assistant","content":"The failure is isolated to the mocked date boundary. I am checking the surrounding tests now.","timestamp":"2026-04-17T13:47:00.000Z"}',
    NULL, NULL, NULL, NULL, NULL, 'assistant', '2026-04-17T13:47:00.000Z', '2026-04-17T13:47:00.000Z'
  ),
  (
    'demo-chat-storefront', 'demo-user', 'tool:demo-chat-storefront-tool', 'tool',
    '2026-04-17T13:48:00.000Z', 2, '{}', 'Read', 'completed',
    '{"filePath":"tests/dashboard/filters.test.ts"}',
    '"The date helper uses the local timezone."', '[]', NULL,
    '2026-04-17T13:48:00.000Z', '2026-04-17T13:48:00.000Z'
  ),
  (
    'demo-chat-host', 'demo-user', 'message:demo-chat-host-user', 'message',
    '2026-04-17T09:31:00.000Z', 0,
    '{"id":"demo-chat-host-user","role":"user","content":"Show me the worker capabilities.","timestamp":"2026-04-17T09:31:00.000Z"}',
    NULL, NULL, NULL, NULL, NULL, 'user', '2026-04-17T09:31:00.000Z', '2026-04-17T09:31:00.000Z'
  ),
  (
    'demo-chat-host', 'demo-user', 'message:demo-chat-host-assistant', 'message',
    '2026-04-17T09:32:00.000Z', 1,
    '{"id":"demo-chat-host-assistant","role":"assistant","content":"The Mesh worker exposes shell, Git and Docker capabilities.","timestamp":"2026-04-17T09:32:00.000Z"}',
    NULL, NULL, NULL, NULL, NULL, 'assistant', '2026-04-17T09:32:00.000Z', '2026-04-17T09:32:00.000Z'
  )
ON CONFLICT(chat_id, entry_id) DO UPDATE SET
  user_id = excluded.user_id,
  kind = excluded.kind,
  timestamp = excluded.timestamp,
  sequence = excluded.sequence,
  payload = excluded.payload,
  tool_name = excluded.tool_name,
  tool_status = excluded.tool_status,
  tool_input = excluded.tool_input,
  tool_output = excluded.tool_output,
  tool_extras = excluded.tool_extras,
  message_role = excluded.message_role,
  updated_at = excluded.updated_at;

INSERT INTO chat_transcript_meta (chat_id, user_id, revision, entry_count, updated_at) VALUES
  ('demo-chat-storefront', 'demo-user', '3:2026-04-17T13:48:00.000Z:2026-04-17T13:48:00.000Z', 3, '2026-04-17T13:48:00.000Z'),
  ('demo-chat-host', 'demo-user', '2:2026-04-17T09:32:00.000Z:2026-04-17T09:32:00.000Z', 2, '2026-04-17T09:32:00.000Z')
ON CONFLICT(chat_id) DO UPDATE SET
  user_id = excluded.user_id,
  revision = excluded.revision,
  entry_count = excluded.entry_count,
  updated_at = excluded.updated_at;

INSERT INTO automation_run_transcript_entries (
  automation_run_id, user_id, entry_id, kind, timestamp, sequence, payload,
  tool_name, tool_status, tool_input, tool_output, tool_extras, message_role,
  created_at, updated_at
) VALUES
  (
    'demo-automation-run-billing', 'demo-user', 'message:demo-automation-run-billing-user', 'message',
    '2026-04-17T13:41:00.000Z', 0,
    '{"id":"demo-automation-run-billing-user","role":"user","content":"Review the webhook retry changes.","timestamp":"2026-04-17T13:41:00.000Z"}',
    NULL, NULL, NULL, NULL, NULL, 'user', '2026-04-17T13:41:00.000Z', '2026-04-17T13:41:00.000Z'
  ),
  (
    'demo-automation-run-billing', 'demo-user', 'message:demo-automation-run-billing-assistant', 'message',
    '2026-04-17T13:42:00.000Z', 1,
    '{"id":"demo-automation-run-billing-assistant","role":"assistant","content":"I found one retry path that can duplicate a charge event; I am validating the idempotency key flow.","timestamp":"2026-04-17T13:42:00.000Z"}',
    NULL, NULL, NULL, NULL, NULL, 'assistant', '2026-04-17T13:42:00.000Z', '2026-04-17T13:42:00.000Z'
  ),
  (
    'demo-automation-run-billing', 'demo-user', 'tool:demo-automation-run-billing-tool', 'tool',
    '2026-04-17T13:43:00.000Z', 2, '{}', 'Grep', 'completed',
    '{"pattern":"idempotency","path":"src"}', '"src/webhooks/retry.ts:42"', '[]', NULL,
    '2026-04-17T13:43:00.000Z', '2026-04-17T13:43:00.000Z'
  ),
  (
    'demo-automation-run-docs', 'demo-user', 'message:demo-automation-run-docs-assistant', 'message',
    '2026-04-17T12:00:30.000Z', 0,
    '{"id":"demo-automation-run-docs-assistant","role":"assistant","content":"I could not start because the configured provider model is unavailable.","timestamp":"2026-04-17T12:00:30.000Z"}',
    NULL, NULL, NULL, NULL, NULL, 'assistant', '2026-04-17T12:00:30.000Z', '2026-04-17T12:00:30.000Z'
  )
ON CONFLICT(automation_run_id, entry_id) DO UPDATE SET
  user_id = excluded.user_id,
  kind = excluded.kind,
  timestamp = excluded.timestamp,
  sequence = excluded.sequence,
  payload = excluded.payload,
  tool_name = excluded.tool_name,
  tool_status = excluded.tool_status,
  tool_input = excluded.tool_input,
  tool_output = excluded.tool_output,
  tool_extras = excluded.tool_extras,
  message_role = excluded.message_role,
  updated_at = excluded.updated_at;

INSERT INTO automation_run_transcript_meta (automation_run_id, user_id, revision, entry_count, updated_at) VALUES
  ('demo-automation-run-billing', 'demo-user', '3:2026-04-17T13:43:00.000Z:2026-04-17T13:43:00.000Z', 3, '2026-04-17T13:43:00.000Z'),
  ('demo-automation-run-docs', 'demo-user', '1:2026-04-17T12:00:30.000Z:2026-04-17T12:00:30.000Z', 1, '2026-04-17T12:00:30.000Z')
ON CONFLICT(automation_run_id) DO UPDATE SET
  user_id = excluded.user_id,
  revision = excluded.revision,
  entry_count = excluded.entry_count,
  updated_at = excluded.updated_at;

COMMIT;
