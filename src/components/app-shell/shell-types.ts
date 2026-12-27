import { getChatDisplayStatus, getChatWorkspaceId, isStandaloneChat, isWorkspaceChat } from "@/shared/chat";
import {
  executionHostRefsEqual,
  type Chat,
  type ExecutionHostDescriptor,
  type TerminalSession,
  type Workspace,
} from "@/shared";
import { getWorkspaceDisplayName } from "../../lib/workspace-label";
import {
  getChatStatusBadgeVariant,
  getChatStatusLabel,
  getTerminalSessionStatusBadgeVariant,
  getTerminalSessionStatusLabel,
  type BadgeVariant,
} from "../common";

export interface SidebarTerminalNode {
  session: TerminalSession;
  title: string;
  badge: string;
  badgeVariant: BadgeVariant;
}

export interface SidebarChatNode {
  chat: Chat;
  title: string;
  badge: string;
  badgeVariant: BadgeVariant;
}

export interface SidebarWorkspaceNode {
  workspace: Workspace;
  chats: SidebarChatNode[];
  historyChats: SidebarChatNode[];
  terminalSessions: SidebarTerminalNode[];
}

export interface SidebarWorkspaceGroupNode {
  workspaces: SidebarWorkspaceNode[];
}

export interface SidebarExecutionHostNode {
  host: ExecutionHostDescriptor;
  terminalSessions: SidebarTerminalNode[];
  chats: SidebarChatNode[];
  historyChats: SidebarChatNode[];
}

export type SidebarActiveWorkItem =
  | {
      kind: "chat";
      key: string;
      workspace: Workspace;
      chatNode: SidebarChatNode;
    }
  | {
      kind: "execution-host-chat";
      key: string;
      host: ExecutionHostDescriptor;
      chatNode: SidebarChatNode;
    }
  | {
      kind: "terminal-session";
      key: string;
      workspace: Workspace;
      sessionNode: SidebarTerminalNode;
    }
  | {
      kind: "execution-host-terminal";
      key: string;
      host: ExecutionHostDescriptor;
      sessionNode: SidebarTerminalNode;
    };

export type SidebarChatHistoryItem = Extract<SidebarActiveWorkItem, { kind: "chat" | "execution-host-chat" }>;

interface BuildActiveWorkSidebarItemsOptions {
  executionHostNodes?: SidebarExecutionHostNode[];
  includeLiveVoiceGlobal?: boolean;
}

export type CodeExplorerTarget =
  | {
      contentType: "workspace";
      workspaceId: string;
      startDirectory?: string;
      filePath?: string;
    }
  | {
      contentType: "execution-host";
      hostKind: "local" | "mesh";
      hostId: string;
      startDirectory?: string;
      filePath?: string;
    }
  | {
      contentType: "chat";
      chatId: string;
      startDirectory?: string;
      filePath?: string;
    };

function createSidebarChatNode(chat: Chat): SidebarChatNode {
  return {
    chat,
    title: chat.config.name,
    badge: getChatStatusLabel(chat.state),
    badgeVariant: getChatStatusBadgeVariant(getChatDisplayStatus(chat.state)),
  };
}

function createSidebarTerminalNode(session: TerminalSession): SidebarTerminalNode {
  return {
    session,
    title: session.config.name,
    badge: getTerminalSessionStatusLabel(session.state.status),
    badgeVariant: getTerminalSessionStatusBadgeVariant(session.state.status),
  };
}

export function sortActiveWorkItems<T extends SidebarActiveWorkItem>(items: T[]): T[] {
  return [...items].sort((left, right) => {
    const timestampComparison = getActiveWorkItemTimestamp(right).localeCompare(
      getActiveWorkItemTimestamp(left),
    );
    return timestampComparison !== 0
      ? timestampComparison
      : left.key.localeCompare(right.key);
  });
}

export function buildWorkspaceWorkItems(
  workspace: Workspace,
  chats: readonly Chat[],
  terminalSessions: readonly TerminalSession[],
): {
  activityItems: SidebarActiveWorkItem[];
  historyItems: SidebarActiveWorkItem[];
} {
  const activityItems: SidebarActiveWorkItem[] = [];
  const historyItems: SidebarActiveWorkItem[] = [];

  for (const chat of chats) {
    const item: SidebarActiveWorkItem = {
      kind: "chat",
      key: `chat:${chat.config.id}`,
      workspace,
      chatNode: createSidebarChatNode(chat),
    };
    if (chat.state.status === "done") {
      historyItems.push(item);
    } else {
      activityItems.push(item);
    }
  }

  for (const session of terminalSessions) {
    activityItems.push({
      kind: "terminal-session",
      key: `terminal-session:${session.config.id}`,
      workspace,
      sessionNode: createSidebarTerminalNode(session),
    });
  }

  return {
    activityItems: sortActiveWorkItems(activityItems),
    historyItems: sortActiveWorkItems(historyItems),
  };
}

export function buildExecutionHostWorkItems(
  host: ExecutionHostDescriptor,
  chats: readonly Chat[],
  terminalSessions: readonly TerminalSession[],
): {
  terminalItems: SidebarActiveWorkItem[];
  chatItems: SidebarActiveWorkItem[];
} {
  const terminalItems: SidebarActiveWorkItem[] = terminalSessions.map((session) => ({
    kind: "execution-host-terminal",
    key: `execution-host-terminal:${session.config.id}`,
    host,
    sessionNode: createSidebarTerminalNode(session),
  }));
  const chatItems: SidebarActiveWorkItem[] = chats.map((chat) => ({
    kind: "execution-host-chat",
    key: `execution-host-chat:${chat.config.id}`,
    host,
    chatNode: createSidebarChatNode(chat),
  }));

  return {
    terminalItems: sortActiveWorkItems(terminalItems),
    chatItems: sortActiveWorkItems(chatItems),
  };
}

export function sortWorkspacesByLastUsed<T extends Workspace>({
  workspaces,
  chats,
  terminalSessions = [],
}: {
  workspaces: readonly T[];
  chats: readonly Chat[];
  terminalSessions?: readonly TerminalSession[];
}): T[] {
  const lastUsedByWorkspaceId = new Map<string, string>();
  for (const workspace of workspaces) {
    if (workspace.lastUsedAt) {
      lastUsedByWorkspaceId.set(workspace.id, workspace.lastUsedAt);
    }
  }
  for (const chat of chats) {
    if (!isStandaloneChat(chat) || !isWorkspaceChat(chat)) {
      continue;
    }
    const workspaceId = getChatWorkspaceId(chat);
    const timestamp = getWorkItemLastInteractionAt(chat);
    const current = lastUsedByWorkspaceId.get(workspaceId) ?? "";
    if (timestamp > current) {
      lastUsedByWorkspaceId.set(workspaceId, timestamp);
    }
  }
  for (const session of terminalSessions) {
    const workspaceId = session.config.workspaceId;
    if (!workspaceId) {
      continue;
    }
    const timestamp = getTerminalLastInteractionAt(session);
    const current = lastUsedByWorkspaceId.get(workspaceId) ?? "";
    if (timestamp > current) {
      lastUsedByWorkspaceId.set(workspaceId, timestamp);
    }
  }
  return [...workspaces].sort((left, right) => {
    const leftTimestamp = lastUsedByWorkspaceId.get(left.id) ?? "";
    const rightTimestamp = lastUsedByWorkspaceId.get(right.id) ?? "";
    if (leftTimestamp !== rightTimestamp) {
      return rightTimestamp > leftTimestamp ? 1 : -1;
    }
    const leftName = getWorkspaceDisplayName(left).toLowerCase();
    const rightName = getWorkspaceDisplayName(right).toLowerCase();
    if (leftName !== rightName) {
      return leftName < rightName ? -1 : 1;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

export function buildWorkspaceSidebarGroups({
  workspaces,
  chats,
  terminalSessions = [],
}: {
  workspaces: Workspace[];
  chats: Chat[];
  terminalSessions?: TerminalSession[];
}): SidebarWorkspaceGroupNode[] {
  const chatsByWorkspaceId = new Map<string, Chat[]>();
  const terminalsByWorkspaceId = new Map<string, TerminalSession[]>();
  for (const chat of chats) {
    if (!isStandaloneChat(chat) || !isWorkspaceChat(chat)) {
      continue;
    }
    const workspaceId = getChatWorkspaceId(chat);
    const workspaceChats = chatsByWorkspaceId.get(workspaceId) ?? [];
    workspaceChats.push(chat);
    chatsByWorkspaceId.set(workspaceId, workspaceChats);
  }

  for (const terminal of terminalSessions) {
    if (!terminal.config.workspaceId) {
      continue;
    }
    const workspaceTerminals = terminalsByWorkspaceId.get(terminal.config.workspaceId) ?? [];
    workspaceTerminals.push(terminal);
    terminalsByWorkspaceId.set(terminal.config.workspaceId, workspaceTerminals);
  }

  const workspaceNodes = workspaces.map((workspace) => {
    const chatNodes = (chatsByWorkspaceId.get(workspace.id) ?? []).map(createSidebarChatNode);
    const activeChatNodes = chatNodes.filter((chatNode) => chatNode.chat.state.status !== "done");
    const historyChatNodes = chatNodes.filter((chatNode) => chatNode.chat.state.status === "done");

    return {
      workspace,
      chats: activeChatNodes,
      historyChats: historyChatNodes,
      terminalSessions: (terminalsByWorkspaceId.get(workspace.id) ?? []).map(createSidebarTerminalNode),
    } satisfies SidebarWorkspaceNode;
  });

  return [
    {
      workspaces: workspaceNodes,
    },
  ];
}

export function buildActiveWorkSidebarItems(
  workspaceGroups: SidebarWorkspaceGroupNode[],
  options: BuildActiveWorkSidebarItemsOptions = {},
): SidebarActiveWorkItem[] {
  const items: SidebarActiveWorkItem[] = [];

  for (const group of workspaceGroups) {
    for (const workspaceNode of group.workspaces) {
      if (workspaceNode.workspace.archived === true) {
        continue;
      }

      for (const chatNode of workspaceNode.chats) {
        if (!options.includeLiveVoiceGlobal && chatNode.chat.config.liveVoiceGlobal) {
          continue;
        }
        items.push({
          kind: "chat",
          key: `chat:${chatNode.chat.config.id}`,
          workspace: workspaceNode.workspace,
          chatNode,
        });
      }

      for (const terminalNode of workspaceNode.terminalSessions) {
        items.push({
          kind: "terminal-session",
          key: `terminal-session:${terminalNode.session.config.id}`,
          workspace: workspaceNode.workspace,
          sessionNode: terminalNode,
        });
      }
    }
  }

  for (const hostNode of options.executionHostNodes ?? []) {
    for (const chatNode of hostNode.chats) {
      items.push({
        kind: "execution-host-chat",
        key: `execution-host-chat:${chatNode.chat.config.id}`,
        host: hostNode.host,
        chatNode,
      });
    }

    for (const sessionNode of hostNode.terminalSessions) {
      items.push({
        kind: "execution-host-terminal",
        key: `execution-host-terminal:${sessionNode.session.config.id}`,
        host: hostNode.host,
        sessionNode,
      });
    }
  }

  return sortActiveWorkItems(items);
}

export function getActiveWorkItemTimestamp(item: SidebarActiveWorkItem): string {
  switch (item.kind) {
    case "chat":
    case "execution-host-chat":
      return getWorkItemLastInteractionAt(item.chatNode.chat);
    case "terminal-session":
    case "execution-host-terminal":
      return getTerminalLastInteractionAt(item.sessionNode.session);
  }
}

export function getWorkItemLastInteractionAt(item: Chat): string {
  const { lastUserMessageAt, lastStatusChangedAt } = item.state;
  if (!lastUserMessageAt) return lastStatusChangedAt ?? item.config.createdAt;
  return lastStatusChangedAt && lastStatusChangedAt > lastUserMessageAt
    ? lastStatusChangedAt
    : lastUserMessageAt;
}

export function isCreatedAfter(
  candidate: { createdAt: string; id: string },
  baseline: { createdAt: string; id: string },
): boolean {
  return candidate.createdAt > baseline.createdAt
    || (candidate.createdAt === baseline.createdAt && candidate.id > baseline.id);
}

export function getMostRecentChat(
  chats: readonly Chat[],
  matches: (chat: Chat) => boolean,
): Chat | undefined {
  let latest: Chat | undefined;
  for (const chat of chats) {
    if (
      chat.config.deletedAt
      || !isStandaloneChat(chat)
      || !chat.config.model?.providerID
      || !chat.config.model?.modelID
      || !matches(chat)
    ) continue;
    if (!latest || isCreatedAfter(chat.config, latest.config)) {
      latest = chat;
    }
  }
  return latest;
}

export function getTerminalLastInteractionAt(session: TerminalSession): string {
  return session.state.lastConnectedAt ?? session.config.createdAt;
}

export function buildChatHistorySidebarItems(
  workspaceGroups: SidebarWorkspaceGroupNode[],
  options: BuildActiveWorkSidebarItemsOptions = {},
): SidebarChatHistoryItem[] {
  const historyItems: SidebarChatHistoryItem[] = [];

  for (const group of workspaceGroups) {
    for (const workspaceNode of group.workspaces) {
      for (const chatNode of workspaceNode.historyChats) {
        historyItems.push({
          kind: "chat",
          key: `chat:${chatNode.chat.config.id}`,
          workspace: workspaceNode.workspace,
          chatNode,
        });
      }
    }
  }

  for (const hostNode of options.executionHostNodes ?? []) {
    for (const chatNode of hostNode.historyChats) {
      historyItems.push({
        kind: "execution-host-chat",
        key: `execution-host-chat:${chatNode.chat.config.id}`,
        host: hostNode.host,
        chatNode,
      });
    }
  }

  return historyItems;
}

export function buildExecutionHostSidebarNodes({
  executionHosts,
  terminalSessions,
  chats = [],
}: {
  executionHosts: ExecutionHostDescriptor[];
  terminalSessions: TerminalSession[];
  chats?: Chat[];
}): SidebarExecutionHostNode[] {
  return executionHosts.map((host) => {
    const hostChats = chats.filter((chat) => {
      const source = chat.config.source;
      return isStandaloneChat(chat)
        && source?.kind === "execution_host"
        && executionHostRefsEqual(source.executionHost.host, host.ref);
    });
    const hostTerminalSessions = terminalSessions
      .filter((session) => (
        !session.config.workspaceId
        && executionHostRefsEqual(session.config.executionHostBinding.host, host.ref)
      ))
      .map(createSidebarTerminalNode);
    return {
      host,
      terminalSessions: hostTerminalSessions,
      chats: hostChats
        .filter((chat) => chat.state.status !== "done")
        .map(createSidebarChatNode),
      historyChats: hostChats
        .filter((chat) => chat.state.status === "done")
        .map(createSidebarChatNode),
    };
  });
}
