import type { Chat } from "@/shared/chat";
import { isQuestionOpen } from "@/shared/harness-questions";
import { providerLimitLabel } from "@/shared/provider-limit";
import type { BadgeVariant } from "../common";
import type { SidebarActiveWorkItem } from "./shell-types";

export interface OverviewAttention {
  label: string;
  variant: BadgeVariant;
}

const ATTENTION = {
  question: { label: "Question", variant: "warning" },
  permission: { label: "Permission", variant: "warning" },
  error: { label: "Error", variant: "error" },
} satisfies Record<string, OverviewAttention>;

export function getChatOverviewAttention(chat: Chat): OverviewAttention | null {
  const state = chat.state;
  const hasQuestion = state.harness?.questions?.some((question) => (
    isQuestionOpen(question) && question.status !== "queued" && question.status !== "submitting"
  ));
  if (hasQuestion) return ATTENTION.question;
  if (state.pendingPermissionRequests?.some((request) => request.status === "pending")) {
    return ATTENTION.permission;
  }
  if (state.status === "blocked") {
    const limit = state.harness?.providerLimit;
    return { label: limit ? providerLimitLabel(limit) : "Blocked", variant: "warning" };
  }
  if (state.status === "failed" || state.error) return ATTENTION.error;
  return null;
}

export function getOverviewAttention(item: SidebarActiveWorkItem): OverviewAttention | null {
  if (item.kind === "terminal-session" || item.kind === "execution-host-terminal") {
    return item.sessionNode.session.state.status === "failed" ? ATTENTION.error : null;
  }
  return getChatOverviewAttention(item.chatNode.chat);
}
