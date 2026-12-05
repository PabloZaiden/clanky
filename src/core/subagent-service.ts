import type { PersistedMessage, TranscriptSnapshotOptions } from "@/shared";
import type { Subagent, SubagentContext, SubagentList, SubagentSnapshot } from "@/shared/subagent";
import { getSubagentForContext, listSubagents } from "../persistence/subagents";
import { subagentTranscriptStore } from "../persistence/transcripts/subagent-store";
import { loadChatMetadata } from "../persistence/chats";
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

export async function getSavedSubagents(context: SubagentContext, before?: string): Promise<SubagentList | null> {
  if (!await parentExists(context)) return null;
  const page = await listSubagents(context, before);
  return { ...page, items: page.items.map(observed) };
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
