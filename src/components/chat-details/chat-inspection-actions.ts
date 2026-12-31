import { createElement } from "react";
import type { ActionMenuItem } from "@pablozaiden/webapp/web";
import { getChatWorkspaceId, isWorkspaceChat, type Chat } from "@/shared";
import { InfoIcon } from "../common";

export type ChatInspectionView = "info" | "activity" | "side_chat" | "plan" | "diff";
export type ChatInspection = { chatId: string; view: ChatInspectionView; sideChatId?: string };

export function getChatInspectionWorkspaceId(chat: Chat | null): string | undefined {
  return chat && isWorkspaceChat(chat) ? getChatWorkspaceId(chat) : undefined;
}

export function chatInfoAction(
  onAction: () => void,
  options?: { quick?: boolean },
): ActionMenuItem {
  return {
    id: "chat-info",
    label: "Info",
    icon: createElement(InfoIcon),
    systemImage: "info.circle",
    group: "inspect",
    groupLabel: "Inspect",
    ...(options?.quick ? { quick: true } : {}),
    onAction,
  };
}

export function chatInspectionViewActions(
  openInspection: (view: ChatInspectionView) => void,
  options?: { quickInfo?: boolean },
): ActionMenuItem[] {
  return [
    chatInfoAction(() => openInspection("info"), { quick: options?.quickInfo }),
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
