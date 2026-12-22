import type { Chat, PersistedMessage, TranscriptSnapshotOptions } from "@/shared";
import type { Subagent, SubagentChatSummary, SubagentContext, SubagentList, SubagentSnapshot } from "@/shared/subagent";
import { getSubagentForContext, listSubagents } from "../persistence/subagents";
import { subagentTranscriptStore } from "../persistence/transcripts/subagent-store";
import { listAuthorizedDescendantChatSummaries, loadChatMetadata } from "../persistence/chats";
import { getWorkspace } from "../persistence/workspaces";
import { requireResourcePersistenceUserId } from "../persistence/ownership";
import { DomainError } from "../domain/domain-error";
import { createTranscriptFromStoragePage } from "./transcript-service";
import { getSubagentStreamPosition, withSubagentSnapshot } from "./subagent-transcript-observer";

async function parentExists(context: SubagentContext): Promise<boolean> {
  return await loadChatMetadata(context.id) !== null;
}

function observed(record: Subagent): Subagent {
  return record.observation === "connected" && !getSubagentStreamPosition(record.id)
    ? { ...record, observation: "disconnected" } : record;
}

async function toSubagentChatSummaries(children: Chat[]): Promise<SubagentChatSummary[]> {
  const workspaceNames = new Map<string, string>();
  const uniqueWorkspaceIds = [...new Set(
    children.flatMap((chat) => chat.config.workspaceId ? [chat.config.workspaceId] : []),
  )];
  await Promise.all(uniqueWorkspaceIds.map(async (workspaceId) => {
    const workspace = await getWorkspace(workspaceId);
    if (workspace) {
      workspaceNames.set(workspaceId, workspace.name);
    }
  }));
  return children.map((chat) => ({
    id: chat.config.id,
    parentChatId: chat.config.parentChatId!,
    name: chat.config.name,
    status: chat.state.status,
    ...(chat.config.workspaceId ? { workspaceId: chat.config.workspaceId } : {}),
    ...(chat.config.workspaceId && workspaceNames.has(chat.config.workspaceId)
      ? { workspaceName: workspaceNames.get(chat.config.workspaceId) }
      : {}),
    ...(chat.config.source?.kind === "execution_host"
      ? { executionHostName: chat.config.source.executionHost.targetKey }
      : {}),
    directory: chat.config.directory,
    model: chat.config.model,
    createdAt: chat.config.createdAt,
    updatedAt: chat.config.updatedAt,
    ...(chat.state.lastActivityAt ? { lastActivityAt: chat.state.lastActivityAt } : {}),
  }));
}

export async function getSavedSubagents(context: SubagentContext, before?: string): Promise<SubagentList | null> {
  if (!await parentExists(context)) return null;
  const page = await listSubagents(context, before);
  const childChats = before ? undefined : await toSubagentChatSummaries(await listAuthorizedDescendantChatSummaries(context.id));
  return {
    ...page,
    items: page.items.map(observed),
    ...(childChats ? { childChats } : {}),
  };
}

export async function getSavedSubagentSnapshot(
  context: SubagentContext, id: string, options: TranscriptSnapshotOptions = {},
): Promise<SubagentSnapshot | null> {
  if (!await parentExists(context)) return null;
  if (!await getSubagentForContext(context, id)) return null;
  return withSubagentSnapshot(id, async (livePosition) => {
    const record = await getSubagentForContext(context, id);
    if (!record) return null;
    const stored = await subagentTranscriptStore.getSnapshot(id, options);
    if (!stored) throw new DomainError("harness_event_gap", "The saved subagent transcript metadata is unavailable.");
    const { meta, page } = stored;
    const transcript = createTranscriptFromStoragePage(page, {
      revision: meta.revision, totalEntries: meta.entryCount,
    });
    if (livePosition) {
      transcript.position = livePosition;
      transcript.revision = `${meta.revision}:${livePosition.epoch}:${livePosition.revision}`;
    }
    return { subagent: observed(record), transcript };
  });
}

export async function getSavedSubagentTool(context: SubagentContext, id: string, toolCallId: string) {
  if (!await parentExists(context) || !await getSubagentForContext(context, id)) return null;
  return subagentTranscriptStore.getToolCall(id, toolCallId);
}

export async function getSavedSubagentAssistantMessage(
  context: SubagentContext, id: string, messageId: string,
): Promise<PersistedMessage | null> {
  const message = await getSavedSubagentMessage(context, id, messageId);
  return message?.role === "assistant" ? message : null;
}

export async function getSavedSubagentMessage(
  context: SubagentContext, id: string, messageId: string,
): Promise<PersistedMessage | null> {
  if (!await parentExists(context) || !await getSubagentForContext(context, id)) return null;
  return subagentTranscriptStore.getMessageForUser(id, await requireResourcePersistenceUserId("subagent", id), messageId);
}
