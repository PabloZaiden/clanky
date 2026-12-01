import type { ActionMenuItem } from "@pablozaiden/webapp/web";
import { getChatWorkspaceId, isWorkspaceChat, type Chat } from "@/shared";

export type ChatInspectionView = "plan" | "diff";
export type ChatInspection = { chatId: string; view: ChatInspectionView };

export function getChatInspectionWorkspaceId(chat: Chat | null): string | undefined {
  return chat && isWorkspaceChat(chat) ? getChatWorkspaceId(chat) : undefined;
}

export function chatInspectionActions(
  workspaceId: string | undefined,
  openInspection: (view: ChatInspectionView) => void,
  openWorkspace: (workspaceId: string) => void,
): ActionMenuItem[] {
  return [
    { id: "chat-plan", label: "Plan", systemImage: "list.bullet.clipboard", onAction: () => openInspection("plan") },
    { id: "chat-diff", label: "Diff", systemImage: "plus.forwardslash.minus", onAction: () => openInspection("diff") },
    ...(workspaceId ? [{
      id: "go-to-workspace",
      label: "Go to workspace",
      systemImage: "arrow.right",
      onAction: () => openWorkspace(workspaceId),
    }] : []),
  ];
}
