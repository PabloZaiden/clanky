import type {
  Chat,
  ExecutionHostDescriptor,
  Workspace,
  TerminalSession,
} from "@/shared";
import {
  getExecutionHostSourceId,
  supportsExecutionHostCapability,
} from "@/shared";
import type { WebAppRoute } from "@pablozaiden/webapp/web";
import type { CreateTerminalSessionRequest } from "@/contracts";
import type { FileExplorerTarget } from "../../hooks/workspaceFileActions";
import type { CodeExplorerTarget } from "./shell-types";
import { getWorkspaceDisplayName } from "../../lib/workspace-label";

type CodeExplorerOptionKind = "workspace" | "server" | "chat";

export interface CodeExplorerOption {
  id: string;
  kind: CodeExplorerOptionKind;
  label: string;
  description: string;
  target: CodeExplorerTarget;
}

export interface CodeExplorerOptionGroup {
  kind: CodeExplorerOptionKind;
  label: string;
  options: CodeExplorerOption[];
}

const CODE_EXPLORER_OPTION_GROUP_ORDER: CodeExplorerOptionKind[] = [
  "workspace",
  "server",
  "chat",
];

const CODE_EXPLORER_OPTION_GROUP_LABELS: Record<CodeExplorerOptionKind, string> = {
  workspace: "Workspaces",
  server: "Servers",
  chat: "Chats",
};

export interface ResolvedCodeExplorerTarget {
  defaultRootDirectory: string;
  target: FileExplorerTarget;
  buildRoute: (startDirectory?: string) => WebAppRoute;
  sessions: TerminalSession[];
  hasTerminal: boolean;
  emptyTerminalMessage: string;
  terminalSelectLabel: string;
  onCreateTerminal: (startDirectory: string) => Promise<TerminalSession>;
  testIdPrefix: "workspace" | "server";
  initialFilePath?: string;
}

interface ResolveCodeExplorerTargetArgs {
  target?: CodeExplorerTarget;
  workspaces: Workspace[];
  chats: Chat[];
  executionHosts: ExecutionHostDescriptor[];
  terminalSessions: TerminalSession[];
  createTerminalSession: (request: CreateTerminalSessionRequest) => Promise<TerminalSession>;
}

function trimDirectory(directory: string | null | undefined): string {
  return directory?.trim() || "/";
}

export function getChatCodeExplorerRootDirectory(chat: Chat): string {
  return trimDirectory(chat.state.worktree?.worktreePath || chat.config.directory);
}

export function getCodeExplorerOptions({
  workspaces,
  chats,
  executionHosts,
}: Pick<
  ResolveCodeExplorerTargetArgs,
  "workspaces" | "chats" | "executionHosts"
>): CodeExplorerOption[] {
  return [
    ...workspaces.map((workspace) => ({
      id: `workspace:${workspace.id}`,
      kind: "workspace" as const,
      label: getWorkspaceDisplayName(workspace),
      description: workspace.directory,
      target: { contentType: "workspace" as const, workspaceId: workspace.id },
    })),
    ...executionHosts
      .filter((host) => supportsExecutionHostCapability(
        host.capabilities,
        "fileOperations",
      ))
      .map((host) => {
        const hostId = getExecutionHostSourceId(host.ref);
        return {
          id: `execution-host:${host.ref.kind}:${hostId}`,
          kind: "server" as const,
          label: host.name,
          description: host.repositoriesBasePath?.trim() || host.endpoint || "/",
          target: {
            contentType: "execution-host" as const,
            hostKind: host.ref.kind,
            hostId,
          },
        };
      }),
    ...chats.filter((chat) => !chat.state.worktree?.group || chat.state.worktree.worktreePath).map((chat) => ({
      id: `chat:${chat.config.id}`,
      kind: "chat" as const,
      label: chat.config.name,
      description: getChatCodeExplorerRootDirectory(chat),
      target: { contentType: "chat" as const, chatId: chat.config.id },
    })),
  ];
}

export function getCodeExplorerOptionGroups(options: CodeExplorerOption[]): CodeExplorerOptionGroup[] {
  return CODE_EXPLORER_OPTION_GROUP_ORDER.map((kind) => ({
    kind,
    label: CODE_EXPLORER_OPTION_GROUP_LABELS[kind],
    options: options.filter((option) => option.kind === kind),
  })).filter((group) => group.options.length > 0);
}

export function resolveCodeExplorerTarget({
  target,
  workspaces,
  chats,
  executionHosts,
  terminalSessions,
  createTerminalSession,
}: ResolveCodeExplorerTargetArgs): ResolvedCodeExplorerTarget | null {
  if (!target) {
    return null;
  }

  const workspaceTerminalProps = (workspace: Workspace, defaultRootDirectory: string) => ({
    sessions: terminalSessions.filter((terminal) => terminal.config.workspaceId === workspace.id),
    hasTerminal: true,
    emptyTerminalMessage: "Choose an existing terminal session or create a new one.",
    terminalSelectLabel: "Select workspace terminal session",
    onCreateTerminal: async (startDirectory: string) => await createTerminalSession({
      workspaceId: workspace.id,
      name: `${workspace.name} terminal`,
      directory: startDirectory?.trim() || defaultRootDirectory,
    }),
    testIdPrefix: "workspace" as const,
  });

  const hostTerminalProps = (host: ExecutionHostDescriptor, defaultRootDirectory: string) => ({
    hasTerminal: host.capabilities.interactiveTerminal !== undefined,
    emptyTerminalMessage: "Create a terminal on this server to open it beside the files.",
    terminalSelectLabel: "Server terminal",
    onCreateTerminal: async (startDirectory: string) => await createTerminalSession({
      executionHost: host.ref,
      name: `${host.name} terminal`,
      directory: startDirectory?.trim() || target.startDirectory || defaultRootDirectory,
    }),
    testIdPrefix: "server" as const,
  });

  switch (target.contentType) {
    case "workspace": {
      const workspace = workspaces.find((candidate) => candidate.id === target.workspaceId);
      if (!workspace) {
        return null;
      }

      const defaultRootDirectory = trimDirectory(workspace.directory);

      return {
        defaultRootDirectory,
        target: { type: "workspace", id: workspace.id, startDirectory: target.startDirectory },
        buildRoute: (startDirectory?: string) => ({
          view: "code-explorer",
          contentType: "workspace",
          workspaceId: workspace.id,
          startDirectory,
        }),
        ...workspaceTerminalProps(workspace, defaultRootDirectory),
        initialFilePath: target.filePath,
      };
    }
    case "execution-host": {
      const host = executionHosts.find((candidate) => (
        candidate.ref.kind === target.hostKind
        && getExecutionHostSourceId(candidate.ref) === target.hostId
      ));
      if (
        !host
        || !supportsExecutionHostCapability(
          host.capabilities,
          "fileOperations",
        )
      ) {
        return null;
      }

      const defaultRootDirectory = trimDirectory(host.repositoriesBasePath);
      const hostTerminals = terminalSessions.filter((terminal) => {
        const ref = terminal.config.executionHostBinding.host;
        return ref?.kind === target.hostKind
          && getExecutionHostSourceId(ref) === target.hostId;
      });

      return {
        defaultRootDirectory,
        target: {
          type: "executionHost",
          kind: target.hostKind,
          id: target.hostId,
          startDirectory: target.startDirectory,
        },
        buildRoute: (startDirectory?: string) => ({
          view: "code-explorer",
          contentType: "execution-host",
          hostKind: target.hostKind,
          hostId: target.hostId,
          startDirectory,
        }),
        sessions: hostTerminals,
        ...hostTerminalProps(host, defaultRootDirectory),
        initialFilePath: target.filePath,
      };
    }
    case "chat": {
      const chat = chats.find((candidate) => candidate.config.id === target.chatId);
      if (!chat || (chat.state.worktree?.group && !chat.state.worktree.worktreePath)) {
        return null;
      }

      const defaultRootDirectory = getChatCodeExplorerRootDirectory(chat);
      const effectiveStartDirectory = target.startDirectory ?? defaultRootDirectory;
      const buildRoute = (startDirectory?: string): WebAppRoute => ({
        view: "code-explorer",
        contentType: "chat",
        chatId: chat.config.id,
        startDirectory,
      });
      const source = chat.config.source;
      if (source?.kind === "execution_host") {
        const host = executionHosts.find((candidate) => (
          candidate.targetKey === source.executionHost.targetKey
        ));
        if (!host) {
          return null;
        }
        const hostId = getExecutionHostSourceId(host.ref);
        const hostTerminals = terminalSessions.filter((terminal) => (
          !terminal.config.workspaceId
          && terminal.config.executionHostBinding.targetKey === host.targetKey
        ));
        return {
          defaultRootDirectory,
          target: {
            type: "executionHost",
            kind: host.ref.kind,
            id: hostId,
            startDirectory: effectiveStartDirectory,
          },
          buildRoute,
          sessions: hostTerminals,
          ...hostTerminalProps(host, defaultRootDirectory),
          initialFilePath: target.filePath,
        };
      }

      const workspace = workspaces.find((candidate) => candidate.id === chat.config.workspaceId);
      if (!workspace) {
        return null;
      }

      return {
        defaultRootDirectory,
        target: { type: "workspace", id: workspace.id, startDirectory: effectiveStartDirectory },
        buildRoute,
        ...workspaceTerminalProps(workspace, defaultRootDirectory),
        initialFilePath: target.filePath,
      };
    }
  }
}
