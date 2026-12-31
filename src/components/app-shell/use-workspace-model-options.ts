import { useMemo } from "react";
import {
  getChatWorkspaceId,
  isWorkspaceChat,
  resolveChatAdapter,
  type Chat,
  type HarnessAdapter,
  type Workspace,
} from "@/shared";
import type { UseWorkspaceModelsResult } from "../../hooks/dashboard-data/use-workspace-models";
import { getAvailableModelKey } from "../ModelSelector";
import { getMostRecentChat, isCreatedAfter } from "./shell-types";

export function useWorkspaceModelOptions(
  workspaceModels: Pick<
    UseWorkspaceModelsResult,
    "models" | "modelsLoading" | "modelsWorkspaceId" | "modelsAdapter" | "recentWorkspaceModel"
  >,
  workspaceId: string,
  hasWorkspace: boolean,
  chats: readonly Chat[],
  selectedModel: string,
  options?: {
    adapter?: HarnessAdapter;
    workspace?: Workspace | null;
  },
) {
  const { models, modelsLoading, modelsWorkspaceId, modelsAdapter, recentWorkspaceModel } = workspaceModels;
  const targetAdapter = options?.adapter;
  const targetWorkspace = options?.workspace ?? undefined;
  const scopeMatches = modelsWorkspaceId === workspaceId
    && (targetAdapter === undefined || modelsAdapter === targetAdapter);

  const recentModel = useMemo(() => {
    if (!workspaceId) return undefined;
    const liveRecent = getMostRecentChat(chats, (chat) =>
      isWorkspaceChat(chat)
      && getChatWorkspaceId(chat) === workspaceId
      && (targetAdapter === undefined || resolveChatAdapter(chat, targetWorkspace) === targetAdapter));
    const serverRecent = scopeMatches ? recentWorkspaceModel : null;
    if (
      liveRecent
      && (
        !serverRecent
        || liveRecent.config.id === serverRecent.chatId
        || isCreatedAfter(liveRecent.config, {
          createdAt: serverRecent.createdAt,
          id: serverRecent.chatId,
        })
      )
    ) {
      return liveRecent.config.model;
    }
    return serverRecent?.model;
  }, [chats, recentWorkspaceModel, scopeMatches, targetAdapter, targetWorkspace, workspaceId]);

  const modelOptions = scopeMatches ? models : [];
  const modelOptionsLoading = hasWorkspace && (modelsLoading || !scopeMatches);
  const effectiveSelectedModel = modelOptions.length > 0
    ? selectedModel || (recentModel && getAvailableModelKey(modelOptions, recentModel))
      || getAvailableModelKey(modelOptions)
    : "";
  return { modelOptions, modelOptionsLoading, effectiveSelectedModel };
}
