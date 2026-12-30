/**
 * Shared bounded work overviews and literal conversation reads.
 */
import { DomainError } from "../domain/domain-error";
import { directItems, directRecord, ControlToolContext } from "./control-tool-context";
import { ControlChatPageSchema, ControlCompactPageSchema, type DirectToolInput } from "./control-tool-contracts";
import { isReadRecord, readBytes } from "../client-sdk/collaboration/resource-read";
import type { ChatStatus } from "@/shared/chat";

type VoiceStatusCategory = "active" | "idle" | "done" | "error";
const MIN_COLLECTION_PAGE_BYTES = 1024;
const VOICE_STATUS_PROPERTY_BYTES = readBytes({ voiceStatus: "active" }) + 1;
const COMPLETE_PROPERTY_BYTES = readBytes({ complete: false }) + 1;

const CHAT_VOICE_STATUS: Record<ChatStatus, VoiceStatusCategory> = {
  idle: "idle",
  blocked: "idle",
  starting: "error",
  streaming: "active",
  waiting: "active",
  interrupting: "error",
  reconnecting: "error",
  stopped: "error",
  failed: "error",
  done: "done",
};

function voiceStatusCategory(
  status: unknown,
): VoiceStatusCategory {
  if (typeof status !== "string") {
    throw new DomainError("voice_operation_response", "The work item has no valid status.");
  }
  if (!Object.hasOwn(CHAT_VOICE_STATUS, status)) {
    throw new DomainError("voice_operation_response", "The chat has an unknown status.");
  }
  return CHAT_VOICE_STATUS[status as ChatStatus];
}

function isDetailsOnly(item: Record<string, unknown>): boolean {
  return item["code"] === "read_item_requires_details" && isReadRecord(item["details"]);
}

function detailsOnly(item: Record<string, unknown>): Record<string, unknown> | null {
  if (isDetailsOnly(item)) return item;
  return isReadRecord(item["details"])
    ? { details: item["details"], code: "read_item_requires_details" }
    : null;
}

function withVoiceStatus(
  item: Record<string, unknown>,
): Record<string, unknown> {
  if (isDetailsOnly(item)) return item;
  return { ...item, voiceStatus: voiceStatusCategory(item["status"]) };
}

function statusAwarePageOptions(
  maxBytes: number,
  requestedLimit: number,
): { limit: number; maxBytes: number } {
  const statusCapacity = Math.max(
    1,
    Math.floor(Math.max(0, maxBytes - MIN_COLLECTION_PAGE_BYTES - COMPLETE_PROPERTY_BYTES) / VOICE_STATUS_PROPERTY_BYTES),
  );
  const limit = Math.min(requestedLimit, statusCapacity);
  return {
    limit,
    maxBytes: Math.max(
      MIN_COLLECTION_PAGE_BYTES,
      maxBytes - COMPLETE_PROPERTY_BYTES - limit * VOICE_STATUS_PROPERTY_BYTES,
    ),
  };
}

function fitVoiceStatusPage(
  page: Record<string, unknown>,
  maxBytes?: number,
): Record<string, unknown> {
  const items = directItems(page).map((item) => withVoiceStatus(item));
  const complete = page["nextCursor"] === null;
  const result = () => ({ ...page, items, complete });
  if (maxBytes === undefined || readBytes(result()) <= maxBytes) return result();
  for (let index = 0; index < items.length; index++) {
    const fallback = detailsOnly(items[index]!);
    if (fallback) items[index] = fallback;
    if (readBytes(result()) <= maxBytes) return result();
  }
  throw new DomainError(
    "voice_direct_result_too_large",
    "The work page exceeds the response budget; request a smaller page or read a targeted item.",
  );
}

export function pendingInteractions(value: unknown): Record<string, unknown>[] {
  const entity = directRecord(value);
  const state = directRecord(entity["state"]);
  const harness = state["harness"];
  const questions = harness && typeof harness === "object" && !Array.isArray(harness)
    ? directRecord(harness)["questions"] : undefined;
  const permissions = state["pendingPermissionRequests"];
  return [
    ...(Array.isArray(questions) ? questions.filter((question: unknown) => {
      const row = directRecord(question);
      return ["pending", "queued", "submitting", "unconfirmed"].includes(String(row["status"]));
    }).map((question: unknown) => ({ ...directRecord(question), kind: "question" })) : []),
    ...(Array.isArray(permissions) ? permissions.filter((permission: unknown) => directRecord(permission)["status"] === "pending")
      .map((permission: unknown) => ({ ...directRecord(permission), kind: "permission" })) : []),
  ];
}

export async function directList(
  context: ControlToolContext,
  input: DirectToolInput<"clanky_list_chats">,
): Promise<unknown> {
  const workspaceId = input.workspace ? String((await context.resolve("workspace", input.workspace))["id"]) : null;
  const parentChatId = input.parentChat ? String((await context.resolve("chat", input.parentChat))["id"]) : null;
  const requestedLimit = input.limit ?? 8;
  const pageOptions = context.options.maxBytes !== undefined
    ? statusAwarePageOptions(context.options.maxBytes, requestedLimit)
    : { limit: requestedLimit, maxBytes: undefined };
  const page = directRecord(await context.read({
    operationId: "GET /api/chats",
    query: {
      order: "activity", limit: pageOptions.limit,
      ...(workspaceId ? { workspaceId } : {}), ...(parentChatId ? { parentChatId } : {}),
      ...(input.name ? { name: input.name } : {}),
      ...(input.status ? { status: input.status } : {}), ...(input.cursor ? { cursor: input.cursor } : {}),
    },
    maxBytes: pageOptions.maxBytes,
  }));
  const result = fitVoiceStatusPage(page, context.options.maxBytes);
  ControlChatPageSchema.parse(result);
  return result;
}

export async function directCompactList(
  context: ControlToolContext,
  operationId: "GET /api/workspaces" | "GET /api/execution-hosts",
  input: { cursor: string | null; limit: number | null },
): Promise<unknown> {
  const page = directRecord(await context.read({
    operationId,
    query: { limit: input.limit ?? 10, ...(input.cursor ? { cursor: input.cursor } : {}) },
    ...(context.options.maxBytes !== undefined
      ? { maxBytes: Math.max(MIN_COLLECTION_PAGE_BYTES, context.options.maxBytes - COMPLETE_PROPERTY_BYTES) }
      : {}),
  }));
  const result = { ...page, complete: page["nextCursor"] === null };
  ControlCompactPageSchema.parse(result);
  return result;
}

export async function directRead(
  context: ControlToolContext,
  input: DirectToolInput<"clanky_read_chat">,
): Promise<unknown> {
  const target = withVoiceStatus(await context.resolve("chat", input.target, input.workspace));
  const id = String(target["id"]);
  const section = "conversation";
  const budget = context.options.maxBytes !== undefined
    ? Math.max(1024, context.options.maxBytes - readBytes(target) - 1200)
    : undefined;
  const content = await context.read({
    operationId: "GET /api/chats/:id/snapshot",
    parameters: { id },
    query: {
      view: "conversation", range: input.range, limit: input.limit ?? 6,
      ...(input.cursor ? { cursor: input.cursor } : {}),
    },
    maxBytes: budget,
  });
  const interactions = target["needsInput"]
    ? pendingInteractions(await context.readExact("GET /api/chats/:id", { id })) : [];
  const origin = context.options.origin;
  const automationContext = origin?.current.chat === id ? origin.automationContext : undefined;
  return context.bounded({ target, interactions, section, content, ...(automationContext && { automationContext }) });
}

type OverviewCursor = { chat: string | null; scope: string; completed: string[] };

function overviewCursor(cursor: string | null, scope: string): OverviewCursor | null {
  if (!cursor) return null;
  let value: unknown;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString()); }
  catch (cause) { throw new DomainError("read_cursor_invalid", "Invalid overview cursor.", { cause }); }
  const record = directRecord(value);
  if (record["scope"] !== scope || !Array.isArray(record["completed"])
    || !record["completed"].every((kind: unknown) => kind === "chat")
    || !["chat"].every((key) => record[key] === null || typeof record[key] === "string")) {
    throw new DomainError("read_cursor_invalid", "This cursor belongs to a different overview.");
  }
  return { scope, chat: record["chat"] as string | null, completed: record["completed"] as string[] };
}

export async function directOverview(
  context: ControlToolContext, waiting: boolean,
  input: DirectToolInput<"clanky_recent_work"> | DirectToolInput<"clanky_waiting_work">,
): Promise<unknown> {
  const workspaceId = input.workspace ? String((await context.resolve("workspace", input.workspace))["id"]) : null;
  const status = "status" in input ? input.status : null;
  const scope = JSON.stringify({ waiting, workspaceId, status });
  const previous = overviewCursor(input.cursor, scope);
  const continuation: OverviewCursor = previous ?? { chat: null, scope, completed: [] };
  const kinds = ["chat"] as const;
  const entries: Record<string, unknown>[] = [];
  const coverage: Record<string, unknown>[] = [];
  const requestedLimit = input.limit ?? 3;
  const maxBytes = context.options.maxBytes;
  const pageBudget = maxBytes !== undefined
    ? Math.max(1024, Math.floor((maxBytes - 700) / (2 * kinds.length)))
    : undefined;
  const pageOptions = pageBudget !== undefined
    ? statusAwarePageOptions(pageBudget, requestedLimit)
    : { limit: requestedLimit, maxBytes: undefined };
  for (const kind of kinds) {
    if (continuation.completed.includes(kind)) continue;
    const page = fitVoiceStatusPage(directRecord(await context.read({
      operationId: `GET /api/${kind}s`,
      query: {
        order: "activity", limit: pageOptions.limit,
        ...(workspaceId ? { workspaceId } : {}), ...(status ? { status } : {}),
        ...(waiting ? { needsInput: "true" } : {}),
        ...(continuation[kind] ? { cursor: continuation[kind]! } : {}),
      }, maxBytes: pageOptions.maxBytes,
    })), pageBudget);
    continuation[kind] = typeof page["nextCursor"] === "string" ? page["nextCursor"] : null;
    if (!continuation[kind]) continuation.completed.push(kind);
    const items = directItems(page);
    coverage.push({ kind, selectionComplete: page["nextCursor"] === null });
    for (const target of items) entries.push({ kind, ...target });
  }

  entries.sort((a, b) => String(b["lastActivityAt"]).localeCompare(String(a["lastActivityAt"])));
  const complete = kinds.every((kind) => continuation.completed.includes(kind));
  const nextCursor = complete ? null : Buffer.from(JSON.stringify(continuation)).toString("base64url");
  const result = () => ({
    entries, coverage, complete, nextCursor,
    ordering: "activity_descending_within_each_source_page",
    limitPerKind: pageOptions.limit,
  });
  if (maxBytes !== undefined) {
    while (readBytes(result()) > maxBytes) {
      const index = entries.findIndex((entry) => !isDetailsOnly(entry) && isReadRecord(entry["details"]));
      if (index < 0) {
        throw new DomainError("voice_direct_result_too_large", "The work overview exceeds the response budget.");
      }
      const entry = entries[index]!;
      entries[index] = { kind: String(entry["kind"]), ...detailsOnly(entry)! };
    }
  }
  let remaining = maxBytes !== undefined ? maxBytes - readBytes(result()) - 700 : undefined;
  for (const [index, target] of entries.entries()) {
    if (isDetailsOnly(target)) continue;
    const id = String(target["id"]), kind = String(target["kind"]);
    const budget = remaining !== undefined ? Math.floor(remaining / (entries.length - index)) : undefined;
    if ((budget !== undefined && budget < 1024) || target["stateUnavailable"]) {
      target["preview"] = { available: false, reason: target["stateUnavailable"] ? "state_unavailable" : "response_budget", target: id };
      if (maxBytes !== undefined && readBytes(result()) > maxBytes) delete target["preview"];
      continue;
    }
    const preview = waiting && kind === "chat"
      ? { interactions: pendingInteractions(await context.readExact("GET /api/chats/:id", { id })) }
      : await context.read({
        operationId: `GET /api/${kind}s/:id/snapshot`, parameters: { id },
        query: { view: "conversation", range: "latest", limit: 2 }, maxBytes: budget,
      });
    if (budget === undefined || readBytes(preview) <= budget) {
      target["preview"] = preview;
      if (maxBytes === undefined || readBytes(result()) <= maxBytes) {
        if (remaining !== undefined) remaining -= readBytes(preview);
        continue;
      }
    }
    target["preview"] = { available: false, reason: "response_budget", target: id };
    if (maxBytes !== undefined && readBytes(result()) > maxBytes) {
      delete target["preview"];
    }
  }
  return context.bounded(result());
}
