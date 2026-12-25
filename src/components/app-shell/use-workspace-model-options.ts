import { useMemo } from "react";
import { getChatWorkspaceId, isWorkspaceChat, type Chat } from "@/shared";
import type { UseWorkspaceModelsResult } from "../../hooks/dashboard-data/use-workspace-models";
import { getAvailableModelKey } from "../ModelSelector";
import { getMostRecentChat, getWorkItemLastInteractionAt } from "./shell-types";

export function useWorkspaceModelOptions(
  workspaceModels: Pick<UseWorkspaceModelsResult, "models" | "modelsLoading" | "modelsWorkspaceId" | "recentWorkspaceModel">,
  workspaceId: string,
  hasWorkspace: boolean,
  chats: readonly Chat[],
  selectedModel: string,
) {
  const { models, modelsLoading, modelsWorkspaceId, recentWorkspaceModel } = workspaceModels;
  const recentModel = useMemo(() => {
    if (!workspaceId) return undefined;
    const liveRecent = getMostRecentChat(chats, (chat) =>
      isWorkspaceChat(chat) && getChatWorkspaceId(chat) === workspaceId);
    const serverRecent = modelsWorkspaceId === workspaceId ? recentWorkspaceModel : null;
    if (
      liveRecent
      && (
        !serverRecent
        || liveRecent.config.id === serverRecent.chatId
        || getWorkItemLastInteractionAt(liveRecent) > serverRecent.lastInteractionAt
      )
    ) {
      return liveRecent.config.model;
    }
    return serverRecent?.model;
  }, [chats, modelsWorkspaceId, recentWorkspaceModel, workspaceId]);

  const modelOptions = modelsWorkspaceId === workspaceId ? models : [];
  const modelOptionsLoading = hasWorkspace && (modelsLoading || modelsWorkspaceId !== workspaceId);
  const effectiveSelectedModel = modelOptions.length > 0
    ? selectedModel || (recentModel && getAvailableModelKey(modelOptions, recentModel))
      || getAvailableModelKey(modelOptions)
    : "";
  return { modelOptions, modelOptionsLoading, effectiveSelectedModel };
}
