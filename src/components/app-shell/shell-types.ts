import { getChatDisplayStatus, getChatWorkspaceId, isStandaloneChat, isWorkspaceChat } from "@/shared/chat";
import {
  executionHostRefsEqual,
  type Automation,
  type Chat,
  type ExecutionHostDescriptor,
  type TerminalSession,
  type Workspace,
} from "@/shared";
import {
  getChatStatusBadgeVariant,
  getChatStatusLabel,
  getTerminalSessionStatusBadgeVariant,
  getTerminalSessionStatusLabel,
  type BadgeVariant,
} from "../common";

export type SidebarWorkspaceGroupId = "all";

export interface SidebarWorkspaceTerminalNode {
  session: TerminalSession;
  title: string;
  badge: string;
  badgeVariant: BadgeVariant;
  createdAt: string;
}

export interface SidebarChatNode {
  chat: Chat;
  title: string;
  badge: string;
  badgeVariant: BadgeVariant;
}

export interface SidebarAutomationNode {
  automation: Automation;
  title: string;
  badge: string;
  badgeVariant: BadgeVariant;
}

export interface SidebarWorkspaceNode {
  workspace: Workspace;
  key: string;
  chats: SidebarChatNode[];
  historyChats: SidebarChatNode[];
  terminalSessions: SidebarWorkspaceTerminalNode[];
  hasActivity: boolean;
}

export interface SidebarWorkspaceGroupNode {
  key: SidebarWorkspaceGroupId;
  title: string;
  workspaces: SidebarWorkspaceNode[];
}

export interface SidebarExecutionHostTerminalNode {
  session: TerminalSession;
  title: string;
  badge: string;
  badgeVariant: BadgeVariant;
  createdAt: string;
}

export interface SidebarExecutionHostNode {
  host: ExecutionHostDescriptor;
  key: string;
  terminalSessions: SidebarExecutionHostTerminalNode[];
  chats: SidebarChatNode[];
  historyChats: SidebarChatNode[];
}

export type SidebarActiveWorkItem =
  | {
      kind: "chat";
      key: string;
      workspace: Workspace;
      workspaceName: string;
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
      workspaceName: string;
      sessionNode: SidebarWorkspaceTerminalNode;
    }
  | {
      kind: "execution-host-terminal";
      key: string;
      host: ExecutionHostDescriptor;
      sessionNode: SidebarExecutionHostTerminalNode;
    };

export type SidebarChatHistoryItem =
  | {
      kind: "chat";
      key: string;
      workspace: Workspace;
      workspaceName: string;
      chatNode: SidebarChatNode;
    }
  | {
      kind: "execution-host-chat";
      key: string;
      host: ExecutionHostDescriptor;
      chatNode: SidebarChatNode;
    };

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

export function getProvisioningStatusBadgeVariant(status: string | undefined): BadgeVariant {
  switch (status) {
    case "completed":
      return "success";
    case "failed":
      return "error";
    case "running":
      return "info";
    case "pending":
      return "warning";
    case "cancelled":
    case "interrupted":
      return "default";
    default:
      return "default";
  }
}

function createSidebarChatNode(chat: Chat): SidebarChatNode {
  return {
    chat,
    title: chat.config.name,
    badge: getChatStatusLabel(chat.state),
    badgeVariant: getChatStatusBadgeVariant(getChatDisplayStatus(chat.state)),
  };
}

function createWorkspaceTerminalNode(
  session: TerminalSession,
): SidebarWorkspaceTerminalNode {
  return {
    session,
    title: session.config.name,
    badge: getTerminalSessionStatusLabel(session.state.status),
    badgeVariant: getTerminalSessionStatusBadgeVariant(session.state.status),
    createdAt: session.config.createdAt,
  };
}

function sortByDesc<T>(items: T[], getValue: (item: T) => string): T[] {
  return [...items].sort((left, right) => getValue(right).localeCompare(getValue(left)));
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
      workspaceName: workspace.name,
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
      workspaceName: workspace.name,
      sessionNode: createWorkspaceTerminalNode(session),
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
    sessionNode: createExecutionHostTerminalNode(session),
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
    const workspaceChats = [...(chatsByWorkspaceId.get(workspace.id) ?? [])]
      .sort((left, right) => right.config.updatedAt.localeCompare(left.config.updatedAt));
    const workspaceTerminals = sortByDesc(
      terminalsByWorkspaceId.get(workspace.id) ?? [],
      (terminal) => terminal.config.createdAt,
    )
      .map(createWorkspaceTerminalNode);
    const chatNodes = workspaceChats.map(createSidebarChatNode);
    const activeChatNodes = chatNodes.filter((chatNode) => chatNode.chat.state.status !== "done");
    const historyChatNodes = chatNodes.filter((chatNode) => chatNode.chat.state.status === "done");

    return {
      workspace,
      key: workspace.id,
      chats: activeChatNodes,
      historyChats: historyChatNodes,
      terminalSessions: workspaceTerminals,
      hasActivity: activeChatNodes.length > 0 || workspaceTerminals.length > 0,
    } satisfies SidebarWorkspaceNode;
  });

  return [
    {
      key: "all",
      title: "Workspaces",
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

      const workspaceName = workspaceNode.workspace.name;

      for (const chatNode of workspaceNode.chats) {
        if (!options.includeLiveVoiceGlobal && chatNode.chat.config.liveVoiceGlobal) {
          continue;
        }
        items.push({
          kind: "chat",
          key: `chat:${chatNode.chat.config.id}`,
          workspace: workspaceNode.workspace,
          workspaceName,
          chatNode,
        });
      }

      for (const terminalNode of workspaceNode.terminalSessions) {
        items.push({
          kind: "terminal-session",
          key: `terminal-session:${terminalNode.session.config.id}`,
          workspace: workspaceNode.workspace,
          workspaceName,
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

export function getMostRecentChat(
  chats: readonly Chat[],
  matches: (chat: Chat) => boolean,
): Chat | undefined {
  let latest: Chat | undefined;
  for (const chat of chats) {
    if (chat.config.deletedAt || !isStandaloneChat(chat) || !matches(chat)) continue;
    if (!latest || getWorkItemLastInteractionAt(chat) > getWorkItemLastInteractionAt(latest)) {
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
          workspaceName: workspaceNode.workspace.name,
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

function createExecutionHostTerminalNode(session: TerminalSession): SidebarExecutionHostTerminalNode {
  return {
    session,
    title: session.config.name,
    badge: getTerminalSessionStatusLabel(session.state.status),
    badgeVariant: getTerminalSessionStatusBadgeVariant(session.state.status),
    createdAt: session.config.createdAt,
  };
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
      .map(createExecutionHostTerminalNode);
    return {
      host,
      key: host.targetKey,
      terminalSessions: sortByDesc(hostTerminalSessions, (session) => session.createdAt),
      chats: sortByDesc(hostChats, (chat) => chat.config.updatedAt)
        .filter((chat) => chat.state.status !== "done")
        .map(createSidebarChatNode),
      historyChats: sortByDesc(hostChats, (chat) => chat.config.updatedAt)
        .filter((chat) => chat.state.status === "done")
        .map(createSidebarChatNode),
    };
  });
}
