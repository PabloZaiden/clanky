import type { Chat } from "@/shared";
import { mergeToolCallRecords } from "@/shared/tool-call";

export function toChatSummarySnapshot(chat: Chat): Chat {
  return { ...chat, state: { ...chat.state, messages: [], logs: [], toolCalls: [] } };
}

export function mergeChatSummarySnapshot(current: Chat, incoming: Chat): Chat {
  if (
    current.config.id !== incoming.config.id
    || current.state.id !== incoming.state.id
  ) {
    return incoming;
  }

  if (incoming.state.revision < current.state.revision) {
    return current;
  }

  return {
    ...incoming,
    pullRequests: incoming.pullRequests ?? current.pullRequests,
    config: {
      ...current.config,
      ...incoming.config,
    },
    state: {
      ...incoming.state,
      lastActivityAt: current.state.lastActivityAt
        && (!incoming.state.lastActivityAt || current.state.lastActivityAt > incoming.state.lastActivityAt)
        ? current.state.lastActivityAt
        : incoming.state.lastActivityAt,
      lastUserMessageAt: current.state.lastUserMessageAt
        && (!incoming.state.lastUserMessageAt || current.state.lastUserMessageAt > incoming.state.lastUserMessageAt)
        ? current.state.lastUserMessageAt
        : incoming.state.lastUserMessageAt,
      messages: incoming.state.messages.length === 0
        ? current.state.messages
        : incoming.state.messages,
      logs: incoming.state.logs.length === 0
        ? current.state.logs
        : incoming.state.logs,
      toolCalls: incoming.state.toolCalls.length > 0
        ? mergeToolCallRecords(current.state.toolCalls, incoming.state.toolCalls)
        : current.state.toolCalls,
    },
  };
}

export function reuseChatSnapshotPresentation(current: Chat, incoming: Chat): Chat {
  if (current === incoming) return current;
  const presentation = (chat: Chat) => ({
    config: chat.config,
    pullRequests: chat.pullRequests,
    state: { ...chat.state, lastActivityAt: undefined, revision: undefined },
  });
  if (
    !hasSameChatPresentation(current, incoming)
    && JSON.stringify(presentation(current)) !== JSON.stringify(presentation(incoming))
  ) {
    return incoming;
  }
  return current.state.lastActivityAt === incoming.state.lastActivityAt
    && current.state.revision === incoming.state.revision
    ? current
    : {
        ...current,
        state: {
          ...current.state,
          lastActivityAt: incoming.state.lastActivityAt,
          revision: incoming.state.revision,
        },
      };
}

export function hasSameChatPresentation(current: Chat | null, next: Chat | null): boolean {
  if (current === next) return true;
  if (!current || !next || current.config !== next.config || current.pullRequests !== next.pullRequests) return false;
  const keys = new Set([...Object.keys(current.state), ...Object.keys(next.state)]);
  for (const key of keys) {
    if (key === "lastActivityAt" || key === "revision") continue;
    const field = key as keyof Chat["state"];
    if (current.state[field] !== next.state[field]) return false;
  }
  return true;
}
