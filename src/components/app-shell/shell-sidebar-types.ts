import type { ActionMenuItem, SidebarNode, WebAppRoute, SidebarAction as FrameworkSidebarAction } from "@pablozaiden/webapp/web";
import type { WebAppRootProps } from "@/platform/web/root-types";
import type { ReactNode } from "react";
import type { UseChatTrashResult } from "../../hooks/useChatTrash";
import type { ChatTrashActions } from "./use-chat-trash-actions";
import type {
  Automation,
  Chat,
  ExecutionHostDescriptor,
  TerminalSession,
  Workspace,
} from "@/shared";
import type { UseAutomationsResult } from "../../hooks/useAutomations";
import type { NotificationSettings } from "../../hooks/useNotificationSettings";
import type { PrivateSidebarNode } from "../../lib/private-items";
import type { RenameWorkerTarget } from "../RenameWorkerModal";
import type { UpdateWorkerTarget } from "../UpdateWorkerModal";
import type {
  SidebarExecutionHostNode,
  SidebarWorkspaceGroupNode,
} from "./shell-types";

export type TerminalSessionActionTarget = { id: string; name: string };

export type SidebarAction = (...args: never[]) => void | Promise<void>;

export type SearchableSidebarNode = PrivateSidebarNode & {
  searchText?: string;
};

export interface ShellSidebarActionHandlers {
  navigateWithinShell: (route: WebAppRoute) => void;
  openHarnessActivity: (route: WebAppRoute) => void;
  onError: (message: string) => void;
  canUpdateWorkers: boolean;
  openUpdateWorker: (target: UpdateWorkerTarget) => void;
  canRenameWorkers: boolean;
  openRenameWorker: (target: RenameWorkerTarget) => void;
  toggleChatPrivate: (chat: Chat) => void | Promise<void>;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  toggleAutomationPrivate: (automation: Automation) => void | Promise<void>;
  toggleTerminalSessionPrivate: (session: TerminalSession) => void | Promise<void>;
  openRenameTerminalSession: (target: TerminalSessionActionTarget) => void;
  openDeleteTerminalSession: (target: TerminalSessionActionTarget) => void;
  setEditingAutomationId: (automationId: string) => void;
  setDeleteAutomationTarget: (automation: Automation) => void;
  setPurgeAutomationTarget: (automation: Automation) => void;
  exportAutomation: (automation: Automation) => void | Promise<void>;
  automations: Pick<UseAutomationsResult, "pauseAutomation" | "resumeAutomation" | "interruptAutomation" | "runAutomation">;
  showPrivateItems: boolean;
}

export interface ShellSidebarCompositionOptions {
  trash: UseChatTrashResult;
  trashActions: ChatTrashActions;
  sidebarWorkspaceGroups: SidebarWorkspaceGroupNode[];
  executionHostNodes: SidebarExecutionHostNode[];
  executionHosts: ExecutionHostDescriptor[];
  remoteOnly: boolean;
  chats: Chat[];
  terminalSessions: TerminalSession[];
  workspaces: Workspace[];
  automations: Automation[];
  handlers: ShellSidebarActionHandlers;
  editingAutomationId: string | null;
  sidebarSnapshotReady: boolean;
  quickChatUnavailableReason: string | null;
  quickChatCreating: boolean;
  onQuickChat: () => void;
  notificationSettings: NotificationSettings | null;
  voiceActions: FrameworkSidebarAction[];
  voiceControls: ReactNode;
}

export interface ShellSidebarComposition {
  sidebar: NonNullable<WebAppRootProps["sidebar"]>;
  headerNodes: SidebarNode[];
}

export type SidebarTabId = "active" | "workspaces" | "servers";
