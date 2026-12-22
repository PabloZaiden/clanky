/**
 * Metadata-only windows for persisted work collections. Large harness and
 * transcript payloads are counted in storage, never hydrated for these rows.
 */
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import type { ResourceReadOptions } from "@/contracts/schemas/resource-read";
import { getTranscriptTableConfig } from "./transcripts/table-config";
import { getPersistenceWorkspaceId, requireResourcePersistenceUserId } from "./ownership";
import { DomainError } from "../domain/domain-error";
import type { CollaborationCreator } from "@/shared/collaboration";
import { collaborationCreatorFromRow, collaborationCreatorProjection } from "./collaboration-authorship";

export type WorkReadResource = "chat" | "automation_run";
export interface StoredWorkReadRow {
  id: string;
  creator?: CollaborationCreator;
  name: string;
  workspaceId: string | null;
  parentChatId: string | null;
  directory: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  lastUserMessageAt: string | null;
  providerID: string | null;
  modelID: string | null;
  variant: string | null;
  pendingQuestions: number;
  pendingPermissions: number;
  pendingInputs: number;
  stateAvailable: number;
  automationId: string | null;
  chatId: string | null;
  sourceKind: string;
  executionHostId: string | null;
  liveVoiceGlobal: number;
}

interface WorkReadSource {
  resource: WorkReadResource;
  userId: string;
  workspaceId?: string;
  automationId?: string;
  id?: string;
  options?: ResourceReadOptions;
}

const TABLES = { chat: "chats", automation_run: "automation_runs" } as const;

async function sourceWhere(source: WorkReadSource, db: SqlExecutor): Promise<{ clause: string; values: string[] }> {
  const kind = source.resource === "automation_run" ? "automation-run" : source.resource;
  const expectedOwner = await requireResourcePersistenceUserId(kind, source.id,
    source.workspaceId ?? source.options?.workspaceId, db);
  if (getPersistenceWorkspaceId() && source.userId !== expectedOwner) {
    throw new DomainError("collaboration_authority_mismatch", "The collection owner does not match workspace authority.");
  }
  if (source.automationId) await requireResourcePersistenceUserId("automation", source.automationId, undefined, db);
  const clauses = ["user_id = $1"];
  const values = [source.userId];
  if (source.resource === "chat") clauses.push("deleted_at IS NULL");
  if (source.resource === "chat" && !source.id) {
    if (source.options?.parentChatId) {
      clauses.push("scope = 'subagent'");
      clauses.push(`parent_chat_id = $${values.push(source.options.parentChatId)}`);
    } else {
      clauses.push("scope = 'workspace'");
    }
  }
  if (source.resource === "chat" && !source.id && source.options?.excludeLiveVoiceGlobal === "true") {
    clauses.push("(is_live_voice_global = 0 OR status = 'failed')");
  }
  if (source.id) { clauses.push(`id = $${values.push(source.id)}`); }
  const workspaceId = getPersistenceWorkspaceId() ?? source.workspaceId ?? source.options?.workspaceId;
  if (workspaceId && source.resource !== "automation_run") {
    clauses.push(`workspace_id = $${values.push(workspaceId)}`);
  }
  if (source.resource === "automation_run" && source.automationId) {
    clauses.push(`automation_id = $${values.push(source.automationId)}`);
  }
  if (workspaceId && source.resource === "automation_run") {
    clauses.push(`automation_id IN (SELECT id FROM automations WHERE workspace_id = $${values.push(workspaceId)} AND user_id = $1)`);
  }
  return { clause: clauses.join(" AND "), values };
}

async function workQuery(source: WorkReadSource, db: SqlExecutor): Promise<{ sql: string; values: string[] }> {
  const where = await sourceWhere(source, db);
  const run = source.resource === "automation_run";
  const postgres = db.dialect === "postgres";
  const valid = (value: string) => postgres ? `pg_input_is_valid(${value}, 'jsonb')` : `json_valid(${value})`;
  const safe = (value: string, fallback: "{}" | "[]") => postgres
    ? `(CASE WHEN ${valid(value)} THEN CAST(${value} AS jsonb) ELSE '${fallback}'::jsonb END)`
    : `(CASE WHEN ${valid(value)} THEN ${value} ELSE '${fallback}' END)`;
  const path = (fields: string[]) => `'${postgres ? `{${fields.join(",")}}` : `$.${fields.join(".")}`}'`;
  const extract = (value: string, ...fields: string[]) => postgres
    ? `(${value} #>> ${path(fields)})` : `json_extract(${value}, ${path(fields)})`;
  const type = (value: string, ...fields: string[]) => postgres
    ? `jsonb_typeof(${fields.length ? `${value} #> ${path(fields)}` : value})`
    : `json_type(${value}${fields.length ? `, ${path(fields)}` : ""})`;
  const each = (value: string, field?: string) => {
    if (!postgres) return `json_each(${value}${field ? `, ${path([field])}` : ""})`;
    const node = field ? `(${value}->'${field}')` : value;
    return `(SELECT value FROM jsonb_array_elements(CASE jsonb_typeof(${node})
        WHEN 'array' THEN ${node} WHEN 'object' THEN '[]'::jsonb
        ELSE CASE WHEN ${node} IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(${node}) END END)
      UNION ALL SELECT value FROM jsonb_each(CASE WHEN jsonb_typeof(${node}) = 'object'
        THEN ${node} ELSE '{}'::jsonb END)) AS items`;
  };
  const item = postgres ? "value" : safe("value", "{}");
  const snapshot = safe("config_snapshot", "{}");
  const storedHarness = run
    ? "(SELECT harness_state_json FROM chats WHERE chats.id = automation_runs.chat_id AND chats.user_id = automation_runs.user_id)"
    : "harness_state_json";
  const harness = safe(storedHarness, "{}");
  const permissions = safe("pending_permission_requests", "[]");
  const pendingQuestions = `(SELECT COUNT(*) FROM ${each(harness, "questions")}
    WHERE ${extract(item, "status")}
      IN ('pending', 'queued', 'submitting', 'unconfirmed'))`;
  const pendingInputs = `(SELECT COUNT(*) FROM ${each(harness, "inputs")}
    WHERE COALESCE(${extract(item, "admission", "status")}, 'unknown')
      NOT IN ('delivered', 'rejected'))`;
  const pendingPermissions = `(SELECT COUNT(*) FROM ${each(permissions)}
    WHERE COALESCE(${extract(item, "status")}, 'pending') = 'pending')`;
  const harnessAvailable = `(${storedHarness} IS NULL OR (
      ${valid(storedHarness)} AND ${type(harness)} = 'object'
    ))
    AND (${type(harness, "questions")} IS NULL OR ${type(harness, "questions")} = 'array')
    AND (${type(harness, "inputs")} IS NULL OR ${type(harness, "inputs")} = 'array')
    AND ${extract(harness, "integrity")} IS DISTINCT FROM 'invalid'`;
  const permissionsAvailable = `(pending_permission_requests IS NULL OR (
    ${valid("pending_permission_requests")} AND ${type(permissions)} = 'array'
  ))`;
  const select = run ? `
    ${extract(snapshot, "name")} AS name,
    ${extract(snapshot, "workspaceId")} AS "workspaceId",
    NULL AS "parentChatId",
    ${extract(snapshot, "directory")} AS directory,
    ${extract(snapshot, "model", "providerID")} AS "providerID",
    ${extract(snapshot, "model", "modelID")} AS "modelID",
    ${extract(snapshot, "model", "variant")} AS variant,
    ${pendingQuestions} AS "pendingQuestions", ${pendingInputs} AS "pendingInputs",
    automation_id AS "automationId", chat_id AS "chatId", 'workspace' AS "sourceKind", NULL AS "executionHostId",
    0 AS "liveVoiceGlobal",
    ${pendingPermissions} AS "pendingPermissions",
    CASE WHEN ${valid("config_snapshot")} AND ${type(snapshot)} = 'object' AND ${harnessAvailable}
      AND ${permissionsAvailable} THEN 1 ELSE 0 END AS "stateAvailable"
  ` : `
    name, workspace_id AS "workspaceId", parent_chat_id AS "parentChatId", directory,
    model_provider_id AS "providerID", model_model_id AS "modelID", model_variant AS variant,
    NULL AS "automationId", NULL AS "chatId",
    source_kind AS "sourceKind",
    execution_host_id AS "executionHostId",
    is_live_voice_global AS "liveVoiceGlobal",
    ${pendingQuestions} AS "pendingQuestions", ${pendingInputs} AS "pendingInputs",
    ${pendingPermissions} AS "pendingPermissions",
    CASE WHEN ${harnessAvailable}
      AND ${permissionsAvailable}
      THEN 1 ELSE 0 END AS "stateAvailable"
  `;
  const transcript = getTranscriptTableConfig(source.resource);
  const table = TABLES[source.resource];
  const lastUser = `(SELECT MAX(timestamp) FROM ${transcript.entriesTable} entry
    WHERE entry.${transcript.resourceColumn} = ${table}.id AND entry.user_id = ${table}.user_id
      AND entry.kind = 'message' AND entry.message_role = 'user')`;
  const clauses: string[] = [];
  if (source.options?.name) {
    const parameter = `$${where.values.push(source.options.name)}`;
    // SQLite NOCASE folds ASCII only.
    const fold = (value: string) => `translate(${value}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') COLLATE "C"`;
    clauses.push(postgres ? `${fold("name")} = ${fold(parameter)}` : `name = ${parameter} COLLATE NOCASE`);
  }
  if (source.options?.status) { clauses.push(`status = $${where.values.push(source.options.status)}`); }
  if (source.options?.needsInput) {
    clauses.push(source.options.needsInput === "true"
      ? '("pendingQuestions" + "pendingPermissions" > 0 OR "stateAvailable" = 0)'
      : '("pendingQuestions" + "pendingPermissions" = 0 AND "stateAvailable" = 1)');
  }
  return { sql: `
    WITH work AS (SELECT id, status, created_at AS "createdAt", updated_at AS "updatedAt",
      ${run ? "COALESCE(completed_at, started_at, created_at)" : "COALESCE(last_activity_at, created_at)"} AS "lastActivityAt",
      ${lastUser} AS "lastUserMessageAt",
      ${run ? "NULL AS collaboration_creator_json" : collaborationCreatorProjection("chat", db.dialect)}, ${select}
    FROM ${TABLES[source.resource]} WHERE ${where.clause}
    )
    SELECT * FROM work ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
    ORDER BY "${source.options?.order === "activity" ? "lastActivityAt" : "createdAt"}" DESC, id DESC
  `, values: where.values };
}

export async function listWorkReadIds(source: WorkReadSource, db: SqlExecutor = getSqlConnection()): Promise<string[]> {
  const { sql, values } = await workQuery(source, db);
  return (await db.all<{ id: string }>(sql.replace("SELECT * FROM work", "SELECT id FROM work"), values)).map((row) => row.id);
}

export async function listWorkReadWindow(
  source: WorkReadSource,
  position: number,
  limit: number,
  db: SqlExecutor = getSqlConnection(),
): Promise<StoredWorkReadRow[]> {
  const { sql, values } = await workQuery(source, db);
  const rows = await db.all<StoredWorkReadRow & Record<string, unknown>>(
    `${sql} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, position]);
  return rows.map((row) => {
    const { collaboration_creator_json: _creator, ...metadata } = row;
    return { ...metadata, creator: collaborationCreatorFromRow(row) } as StoredWorkReadRow;
  });
}
