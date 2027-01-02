import type { MessageAttachment } from "./message-attachments";

export type HomeDispatchStatus =
  | "routing"
  | "needs_workspace"
  | "completed"
  | "failed"
  | "cancelled";

export interface HomeDispatchDelegatedChat {
  chatId: string;
  workspaceId: string;
  workspaceName: string;
  title: string;
  isNew: boolean;
}

export interface HomeDispatchActionSummary {
  id: string;
  summary: string;
  operationId?: string;
  pendingApproval?: boolean;
}

export interface HomeDispatchWorkspaceChoice {
  id: string;
  workspaceIds: string[];
  multiple: boolean;
  /** First-person message drafted by the dispatcher (defaults to original prompt). */
  message: string;
  title?: string;
  useWorktree?: boolean;
  includeAttachments: boolean;
  resolvingAt?: string;
  resolvedWorkspaceIds?: string[];
  resolvedChatIds?: string[];
  resolvedAt?: string;
}

export interface HomeDispatchRecord {
  id: string;
  status: HomeDispatchStatus;
  prompt: string;
  attachments: MessageAttachment[];
  draft?: boolean;
  originClientId: string | null;
  delegatedChats: HomeDispatchDelegatedChat[];
  actions: HomeDispatchActionSummary[];
  workspaceChoices: HomeDispatchWorkspaceChoice[];
  fallbackToQuickChat: boolean;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  dismissedAt: string | null;
}

export function isHomeDispatchChoicePending(choice: HomeDispatchWorkspaceChoice): boolean {
  return !choice.resolvedAt;
}

export function hasPersistentHomeDispatchResult(dispatch: HomeDispatchRecord): boolean {
  if (dispatch.status !== "completed" || dispatch.dismissedAt) return false;
  return dispatch.delegatedChats.length > 1 || dispatch.actions.length > 0;
}

export function isSingleChatHomeDispatch(dispatch: HomeDispatchRecord): boolean {
  return dispatch.status === "completed"
    && dispatch.delegatedChats.length === 1
    && dispatch.actions.length === 0
    && dispatch.workspaceChoices.every((choice) => !isHomeDispatchChoicePending(choice));
}
