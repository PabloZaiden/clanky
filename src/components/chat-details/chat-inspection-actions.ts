import type { ActionMenuItem } from "@pablozaiden/webapp/web";
import { getChatWorkspaceId, isWorkspaceChat, type Chat } from "@/shared";

export type ChatInspectionView = "info" | "plan" | "diff";
export type ChatInspection = { chatId: string; view: ChatInspectionView };

export function getChatInspectionWorkspaceId(chat: Chat | null): string | undefined {
  return chat && isWorkspaceChat(chat) ? getChatWorkspaceId(chat) : undefined;
}

export function chatInspectionViewActions(
  openInspection: (view: ChatInspectionView) => void,
): ActionMenuItem[] {
  return [
    { id: "chat-info", label: "Chat info", systemImage: "info.circle", group: "inspect", groupLabel: "Inspect", onAction: () => openInspection("info") },
    { id: "chat-plan", label: "Plan", systemImage: "list.bullet.clipboard", group: "inspect", groupLabel: "Inspect", onAction: () => openInspection("plan") },
    { id: "chat-diff", label: "Diff", systemImage: "plus.forwardslash.minus", group: "inspect", groupLabel: "Inspect", onAction: () => openInspection("diff") },
  ];
}

export function chatWorkspaceNavigationActions(
  workspaceId: string | undefined,
  openWorkspace: (workspaceId: string) => void,
): ActionMenuItem[] {
  return workspaceId ? [{
    id: "go-to-workspace",
    label: "Go to workspace",
    systemImage: "arrow.right",
    group: "navigate",
    groupLabel: "Navigate",
    onAction: () => openWorkspace(workspaceId),
  }] : [];
}

export function chatInspectionActions(
  workspaceId: string | undefined,
  openInspection: (view: ChatInspectionView) => void,
  openWorkspace: (workspaceId: string) => void,
): ActionMenuItem[] {
  return [
    ...chatInspectionViewActions(openInspection),
    ...chatWorkspaceNavigationActions(workspaceId, openWorkspace),
  ];
}
