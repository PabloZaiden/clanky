-- Loopline. The generator resolves minute offsets against one clock, including
-- timestamps embedded in transcripts, and quotes the installation-specific values.
PRAGMA foreign_keys = ON;
BEGIN TRANSACTION;

DELETE FROM provisioning_job_logs WHERE job_id IN
  (SELECT id FROM provisioning_jobs WHERE user_id = 'demo-user' AND id LIKE 'demo-%');
DELETE FROM provisioning_jobs WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM terminal_sessions WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM preview_sessions WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM automation_runs WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM automations WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM chats WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM workspace_worker_enrollments WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM workspaces WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM mesh_enrollment_tokens WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM mesh_worker_registrations WHERE local_user_id = 'demo-user' AND worker_node_id LIKE 'demo-%';
DELETE FROM execution_hosts WHERE user_id = 'demo-user' AND id LIKE 'demo-%';
DELETE FROM preferences WHERE user_id = 'demo-user' AND key IN ('last-model', 'last-directory', 'quick-chat');

INSERT INTO webapp_users (id, username, role, auth_version, created_at, updated_at, last_login_at)
VALUES ('demo-user', 'demo', 'owner', 1, '{{-10080}}', '{{-60}}', '{{-60}}')
ON CONFLICT(id) DO UPDATE SET last_login_at = excluded.last_login_at;

INSERT INTO execution_hosts (
  id, user_id, kind, source_id, target_key, revision, created_at, updated_at,
  platform_os, platform_architecture, capabilities_json
) VALUES
  ('demo-host-local', 'demo-user', 'local', {{localNode}}, {{localKey}}, 1,
    '{{-10080}}', '{{-1}}', {{os}}, {{arch}}, {{capabilities}}),
  ('demo-host-render', 'demo-user', 'mesh', 'demo-render', {{renderKey}}, 1,
    '{{-8640}}', '{{-9}}', 'linux', 'x64', {{capabilities}}),
  ('demo-host-studio', 'demo-user', 'mesh', 'demo-studio', {{studioKey}}, 1,
    '{{-7200}}', '{{-5}}', 'darwin', 'arm64', {{capabilities}});

-- Offline registrations only. No controller grants, enrollments, or private keys.
INSERT INTO mesh_worker_registrations (
  worker_node_id, local_user_id, worker_instance_name, worker_endpoint, worker_transport,
  worker_public_key, worker_fingerprint, worker_encryption_public_key, worker_directory,
  worker_capabilities_json, last_seen_at, created_at, updated_at, worker_platform_os,
  worker_platform_architecture, worker_supported_protocol_versions_json,
  worker_preferred_protocol_version, worker_negotiated_protocol_version
)
SELECT source_id, user_id, CASE source_id WHEN 'demo-render' THEN 'Render Farm' ELSE 'Studio Mac' END,
  'https://' || source_id || '.invalid', 'https',
  CASE source_id WHEN 'demo-render' THEN {{renderPublic}} ELSE {{studioPublic}} END,
  CASE source_id WHEN 'demo-render' THEN {{renderFingerprint}} ELSE {{studioFingerprint}} END,
  CASE source_id WHEN 'demo-render' THEN {{renderEncryption}} ELSE {{studioEncryption}} END,
  CASE source_id WHEN 'demo-render' THEN '/srv/loopline' ELSE '/Users/studio/Loopline' END,
  capabilities_json, updated_at, created_at, updated_at, platform_os, platform_architecture,
  {{protocols}}, {{protocol}}, {{protocol}}
FROM execution_hosts WHERE id IN ('demo-host-render', 'demo-host-studio');

INSERT INTO workspaces (
  id, user_id, name, directory, execution_host_id, execution_host_revision, server_settings,
  created_at, updated_at, allow_clanky_context, scratchpad, agent_instructions
) VALUES
  ('demo-sequencer', 'demo-user', 'Loopline Studio', {{directory}}, 'demo-host-local', 1,
    '{"agent":{"adapter":"copilot","provider":"copilot"}}', '{{-5760}}', '{{-1}}', 1,
    '## Sound check

- [x] Reproduce with a kick on step 1
- [x] Verify the clock at 120 BPM
- [ ] Audition the transition on headphones',
    'Keep the clock in audio time. Verify two full bars before changing the transport.'),
  ('demo-engine', 'demo-user', 'Audio Engine', '/Users/studio/Loopline/engine', 'demo-host-studio', 1,
    '{"agent":{"adapter":"codex","provider":"codex"}}', '{{-5710}}', '{{-5}}', 1,
    'Reference bounce: 48 kHz, 24 bit. One bar at 120 BPM is 96,000 frames.',
    'Check both 44.1 and 48 kHz. Keep allocations off the audio thread.'),
  ('demo-sync', 'demo-user', 'Session Sync', '/srv/loopline/sync', 'demo-host-render', 1,
    '{"agent":{"adapter":"copilot","provider":"copilot"}}', '{{-5600}}', '{{-9}}', 1,
    'Replay the late-join trace before changing the clock offset.',
    'Measure drift over 64 bars. Report the worst offset in milliseconds.'),
  ('demo-guide', 'demo-user', 'Field Guide', '/srv/loopline/guide', 'demo-host-render', 1,
    '{"agent":{"adapter":"claude","provider":"claude"}}', '{{-4320}}', '{{-25}}', 0,
    'First lesson: build a beat with kick, clap and hats.',
    'Use the exact control names from Studio. Include a keyboard-only path.');

WITH icons(id, color, glyph) AS (VALUES
  ('demo-sequencer', '#98f57a', '<path d="M5 5h6v6H5zM13 5h6v6h-6zM5 13h6v6H5zM13 13h6v6h-6z"/>'),
  ('demo-engine', '#65caff', '<path d="M4 12h3l3-8 4 16 3-8h3" fill="none" stroke="#101526" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>'),
  ('demo-sync', '#bc9aff', '<path d="M4 7h11V4l6 5-6 5v-4H4zM20 17H9v3l-6-5 6-5v4h11z"/>'),
  ('demo-guide', '#ffc567', '<path d="M4 5q4-1 7 1v13q-3-2-7-1zM20 5q-4-1-7 1v13q3-2 7-1z"/>')
)
INSERT INTO workspace_icons (workspace_id, user_id, mime_type, content, updated_at)
SELECT w.id, w.user_id, 'image/svg+xml',
  CAST('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#101526">'
    || '<rect width="24" height="24" rx="5" fill="' || icons.color || '"/>'
    || icons.glyph || '</svg>' AS BLOB), w.updated_at
FROM icons JOIN workspaces w ON w.id = icons.id;

WITH sessions(id, title, workspace, parent, model, started, activity, status, private) AS (VALUES
  ('demo-downbeat', 'Bring back the downbeat', 'demo-sequencer', NULL, 'gpt-5.2', '{{-28}}', '{{-1}}', 'idle', 0),
  ('demo-clock', 'Trace the wrap at 48 kHz', 'demo-engine', 'demo-downbeat', 'gpt-5.2', '{{-24}}', '{{-10}}', 'done', 0),
  ('demo-replay', 'Replay a late join', 'demo-sync', 'demo-downbeat', 'gpt-5.2', '{{-22}}', '{{-9}}', 'done', 0),
  ('demo-bounce', 'Compare stereo bounces', 'demo-engine', NULL, 'gpt-5.2', '{{-54}}', '{{-5}}', 'idle', 0),
  ('demo-jitter', 'Measure clock drift', 'demo-sync', NULL, 'gpt-5.2', '{{-90}}', '{{-16}}', 'idle', 0),
  ('demo-lesson', 'Write the first beat lesson', 'demo-guide', NULL, 'claude-sonnet-4-6', '{{-105}}', '{{-25}}', 'idle', 0),
  ('demo-keys', 'Add keyboard transport controls', 'demo-sequencer', NULL, 'gpt-5.2', '{{-1500}}', '{{-1430}}', 'done', 0),
  ('demo-masters', 'Review unreleased stems', 'demo-engine', NULL, 'gpt-5.2', '{{-1600}}', '{{-1555}}', 'done', 1)
)
INSERT INTO chats (
  id, user_id, name, source_kind, workspace_id, scope, parent_chat_id, directory,
  created_at, updated_at, is_private, harness_adapter, model_provider_id, model_model_id,
  use_worktree, auto_approve_permissions, base_branch, status, started_at, completed_at,
  last_activity_at, last_status_changed_at, execution_host_id, execution_host_revision
)
SELECT s.id, w.user_id, s.title, 'workspace', w.id,
  CASE WHEN parent IS NULL THEN 'workspace' ELSE 'subagent' END, parent, w.directory,
  started, activity, private, json_extract(server_settings, '$.agent.adapter'),
  json_extract(server_settings, '$.agent.provider'), model, s.id = 'demo-downbeat', 0,
  'main', status, started, CASE WHEN status = 'done' THEN activity END, activity, activity,
  w.execution_host_id, w.execution_host_revision
FROM sessions s JOIN workspaces w ON s.workspace = w.id;

UPDATE chats SET worktree_original_branch = 'main', worktree_working_branch = 'fix/downbeat',
  worktree_working_branch_created = 1, worktree_path = directory || '/.clanky-worktrees/demo-downbeat'
WHERE id = 'demo-downbeat';

INSERT INTO chats (
  id, user_id, name, source_kind, directory, created_at, updated_at, last_activity_at,
  harness_adapter, model_provider_id, model_model_id, use_worktree, auto_approve_permissions,
  status, completed_at, execution_host_id, execution_host_revision
) VALUES ('demo-host-chat', 'demo-user', 'Check render capacity', 'execution_host', '/srv/loopline',
  '{{-155}}', '{{-140}}', '{{-140}}', 'copilot', 'copilot', 'gpt-5.2', 0, 0,
  'done', '{{-140}}', 'demo-host-render', 1);

WITH messages(chat, seq, at, role, content) AS (VALUES
  ('demo-downbeat', 0, '{{-28}}', 'user', 'The first kick disappears when the pattern repeats. Check the audio clock and session sync before changing anything.'),
  ('demo-downbeat', 1, '{{-26}}', 'assistant', 'I can hear it on bar two. I sent the same pattern to **Audio Engine** and **Session Sync** to isolate the cause.'),
  ('demo-downbeat', 3, '{{-8}}', 'assistant', 'Both clocks agree. The sequencer resets to step 1 **after** it schedules the next sound.

Should I wrap the step before scheduling, or add a second trigger at the boundary?'),
  ('demo-downbeat', 4, '{{-6}}', 'user', 'Wrap first. Keep a single trigger and leave the tempo alone.'),
  ('demo-downbeat', 6, '{{-1}}', 'assistant', 'The kick is back on **every downbeat**.

Only `clock.js` changed on `fix/downbeat`.

| Check | Result |
| --- | --- |
| 64 bars at 120 BPM | 64 downbeats |
| Duplicate triggers | 0 |
| Tempo drift | 0 ms |

Open the Studio preview and listen as step 16 rolls into 1.'),
  ('demo-clock', 0, '{{-24}}', 'user', 'Count the frames between downbeats across the loop boundary.'),
  ('demo-clock', 1, '{{-10}}', 'assistant', 'Exactly **96,000 frames** per bar at 48 kHz. The clock never skips. The missing note is upstream of the mixer.'),
  ('demo-replay', 0, '{{-22}}', 'user', 'Replay a late join against the same 16-step pattern.'),
  ('demo-replay', 1, '{{-9}}', 'assistant', 'Both clients received step 1 on time. The kick also drops with sync disabled, so the transport is not the cause.'),
  ('demo-bounce', 0, '{{-54}}', 'user', 'Compare the two renders at matched loudness.'),
  ('demo-bounce', 1, '{{-5}}', 'assistant', 'Take B preserves the attack of the kick. Both peak below -1 dBTP. Should I keep B as the reference?'),
  ('demo-jitter', 0, '{{-90}}', 'user', 'How close do two sessions stay over 64 bars?'),
  ('demo-jitter', 1, '{{-16}}', 'assistant', 'The worst offset fell from **8.2 ms to 1.4 ms**. All six replay traces stayed below the 2 ms budget.'),
  ('demo-lesson', 0, '{{-105}}', 'user', 'Write a first lesson that works without a mouse.'),
  ('demo-lesson', 1, '{{-25}}', 'assistant', '### Your first beat

1. Focus the kick row.
2. Toggle steps **1, 5, 9 and 13**.
3. Add a clap on **5 and 13**.
4. Choose Play to hear the loop.'),
  ('demo-keys', 0, '{{-1430}}', 'assistant', 'Play and mute now work from the keyboard without stealing focus from the tempo field.'),
  ('demo-masters', 0, '{{-1555}}', 'assistant', 'The unreleased stems are level matched. Nothing was uploaded.'),
  ('demo-host-chat', 0, '{{-140}}', 'assistant', 'Eight render slots available. The longest sample pack needs four.')
)
INSERT INTO chat_transcript_entries (
  chat_id, user_id, entry_id, kind, timestamp, sequence, payload, message_role, created_at, updated_at
)
SELECT chat, 'demo-user', 'message:' || chat || '-' || seq, 'message', at, seq,
  json_object('id', chat || '-' || seq, 'role', role, 'content', content, 'timestamp', at),
  role, at, at FROM messages;

INSERT INTO chat_transcript_entries (
  chat_id, user_id, entry_id, kind, timestamp, sequence, payload,
  tool_name, tool_status, tool_input, tool_output, tool_extras, created_at, updated_at
) VALUES
  ('demo-downbeat', 'demo-user', 'tool:demo-read', 'tool', '{{-25}}', 2, '{}',
    'Read', 'completed', '{"filePath":"clock.js"}', '"The counter wraps after the trigger."', '[]', '{{-25}}', '{{-25}}'),
  ('demo-downbeat', 'demo-user', 'tool:demo-check', 'tool', '{{-2}}', 5, '{}',
    'Bash', 'completed', '{"command":"bun check.js"}', '"64 bars, 64 downbeats, 0 duplicate triggers"', '[]', '{{-2}}', '{{-2}}');

INSERT INTO chat_transcript_meta (chat_id, user_id, revision, entry_count, updated_at)
SELECT chat_id, user_id, count(*) || ':' || max(timestamp) || ':' || max(updated_at), count(*), max(updated_at)
FROM chat_transcript_entries WHERE user_id = 'demo-user' AND chat_id LIKE 'demo-%'
GROUP BY chat_id, user_id;

-- Keep schedules paused: opening a demo must not start a paid agent.
INSERT INTO automations (
  id, user_id, name, workspace_id, directory, prompt, model_provider_id, model_model_id,
  base_branch, use_worktree, schedule_start_at_local, schedule_timezone, schedule_interval_value,
  schedule_interval_unit, schedule_next_run_at, enabled, mode, created_at, updated_at, status, last_run_at
)
SELECT 'demo-soundcheck', user_id, 'Daily sound check', id, directory,
  'Render the reference pattern at three tempos. Flag missing kicks or duplicate triggers.',
  'codex', 'gpt-5.2', 'main', 1, substr('{{-2940}}', 1, 16), 'UTC', 1,
  'days', '{{1380}}', 0, 'automation', '{{-3100}}', '{{-56}}', 'paused', '{{-60}}'
FROM workspaces WHERE id = 'demo-engine';

INSERT INTO automation_runs (
  id, user_id, automation_id, status, trigger, scheduled_for, started_at, completed_at,
  config_snapshot, created_at, updated_at
)
SELECT 'demo-run-check', user_id, id, 'completed', 'schedule', last_run_at, last_run_at, '{{-57}}',
  json_object('name', name, 'workspaceId', workspace_id, 'directory', directory, 'prompt', prompt,
    'model', json_object('providerID', model_provider_id, 'modelID', model_model_id, 'variant', ''),
    'baseBranch', base_branch, 'useWorktree', json('true'),
    'schedule', json_object('startAtLocal', schedule_start_at_local, 'timezone', schedule_timezone,
      'interval', json_object('value', schedule_interval_value, 'unit', schedule_interval_unit),
      'nextRunAt', schedule_next_run_at)), last_run_at, '{{-57}}'
FROM automations WHERE id = 'demo-soundcheck';

INSERT INTO automation_run_transcript_entries (
  automation_run_id, user_id, entry_id, kind, timestamp, sequence, payload, message_role, created_at, updated_at
) VALUES ('demo-run-check', 'demo-user', 'message:demo-result', 'message', '{{-57}}', 0,
  json_object('id', 'demo-result', 'role', 'assistant', 'timestamp', '{{-57}}',
    'content', '### Reference renders

| Tempo | Downbeats | Duplicates |
| --- | --- | --- |
| 90 BPM | 64 / 64 | 0 |
| 120 BPM | 64 / 64 | 0 |
| 150 BPM | 64 / 64 | 0 |

All three offline renders match the reference.'), 'assistant', '{{-57}}', '{{-57}}');

INSERT INTO automation_run_transcript_meta (automation_run_id, user_id, revision, entry_count, updated_at)
VALUES ('demo-run-check', 'demo-user', '1:{{-57}}:{{-57}}', 1, '{{-57}}');

INSERT INTO terminal_sessions (
  id, user_id, name, workspace_id, directory, workspace_execution_target_revision,
  execution_host_id, execution_host_revision, created_at, updated_at, status
)
SELECT 'demo-shell', user_id, 'Studio shell', id, directory, execution_target_revision,
  execution_host_id, execution_host_revision, '{{-75}}', '{{-4}}', 'ready'
FROM workspaces WHERE id = 'demo-sequencer';

INSERT INTO preview_sessions (
  id, user_id, target_kind, workspace_id, execution_host_id, execution_host_revision,
  remote_host, remote_port, local_host, local_port, local_url, initial_path,
  cli_client_id, cli_hostname, created_at, updated_at, status, connected_at, closed_at
) VALUES ('demo-preview', 'demo-user', 'workspace', 'demo-sequencer', 'demo-host-local', 1,
  '127.0.0.1', 4173, '127.0.0.1', 54173, 'http://127.0.0.1:54173', '/',
  'demo-cli', 'Studio', '{{-48}}', '{{-30}}', 'closed', '{{-47}}', '{{-30}}');

INSERT INTO provisioning_jobs (
  id, user_id, config_json, state_json, status, workspace_id,
  created_at, updated_at, execution_host_id, execution_host_revision
) VALUES ('demo-rebuild', 'demo-user',
  json_object('id', 'demo-rebuild', 'name', 'Field Guide', 'executionHostBinding',
    json_object('host', json_object('kind', 'mesh', 'nodeId', 'demo-render'), 'targetKey', {{renderKey}}, 'revision', 1),
    'basePath', '/srv/loopline', 'mode', 'rebuild', 'workspaceId', 'demo-guide', 'provider', 'claude',
    'targetDirectory', '/srv/loopline/guide', 'createdAt', '{{-360}}'),
  '{"status":"failed","currentStep":"environment_rebuild","targetDirectory":"/srv/loopline/guide","error":{"code":"environment_rebuild_failed","message":"The image download timed out. Retry the rebuild.","step":"environment_rebuild"},"startedAt":"{{-359}}","updatedAt":"{{-356}}","completedAt":"{{-356}}"}',
  'failed', 'demo-guide', '{{-360}}', '{{-356}}', 'demo-host-render', 1);

INSERT INTO provisioning_job_logs (id, job_id, source, text, timestamp, step)
VALUES ('demo-log', 'demo-rebuild', 'stderr', 'Image download timed out.', '{{-356}}', 'environment_rebuild');

COMMIT;
