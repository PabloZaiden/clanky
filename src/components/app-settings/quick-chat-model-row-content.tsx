import { useMemo } from "react";
import { getWorkspaceAgents, type PublicWorkspace } from "@/shared";
import type { QuickChatSettings } from "@/shared/preferences";
import { createLogger } from "@pablozaiden/webapp/web";
import { fetchQuickChatModels } from "../../hooks/quick-chat-api";
import { useAvailableModels } from "../../hooks/useAvailableModels";
import {
  makeModelKey,
  ModelSelector,
  modelVariantExists,
  parseModelKey,
} from "../ModelSelector";
import { SettingsError } from "./settings-row-controls";

const log = createLogger("QuickChatModelRowContent");

function warnModelLoadFailure(workspaceId: string, error: string): void {
  log.warn("Failed to load quick chat models", { workspaceId, error });
}

function getModelKey(settings: QuickChatSettings): string {
  if (!settings.model) {
    return "";
  }
  return makeModelKey(settings.model.providerID, settings.model.modelID, settings.model.variant);
}

export function QuickChatModelRowContent({
  workspace,
  settings,
  loading,
  saving,
  onUpdate,
}: {
  workspace: PublicWorkspace | null;
  settings: QuickChatSettings;
  loading: boolean;
  saving: boolean;
  onUpdate: (settings: QuickChatSettings) => Promise<QuickChatSettings | null>;
}) {
  const effectiveAdapter = useMemo(() => {
    if (!workspace) return undefined;
    const enabled = getWorkspaceAgents(workspace.serverSettings);
    if (settings.adapter && enabled.some((agent) => agent.adapter === settings.adapter)) {
      return settings.adapter;
    }
    return workspace.serverSettings.agent.adapter;
  }, [settings.adapter, workspace]);

  const request = useMemo(() => workspace
    ? (signal: AbortSignal) => fetchQuickChatModels(workspace, { signal, adapter: effectiveAdapter })
    : undefined, [effectiveAdapter, workspace?.directory, workspace?.id, workspace?.workspaceType]);
  const { models, modelsLoading, modelsError } = useAvailableModels({
    workspaceId: workspace?.id,
    adapter: effectiveAdapter,
    request,
    onError: warnModelLoadFailure,
  });

  const selectedModelKey = getModelKey(settings);
  const savedModelUnavailable = Boolean(
    selectedModelKey
    && models.length > 0
    && settings.model
    && !modelVariantExists(
      models,
      settings.model.providerID,
      settings.model.modelID,
      settings.model.variant,
    ),
  );

  const modelOptions = useMemo(() => ({
    showDisconnected: true,
    variantDiscovery: workspace ? { workspaceId: workspace.id, adapter: effectiveAdapter } : undefined,
    placeholder: "Select a quick chat model...",
    emptyText: workspace ? "No models available" : "Select a workspace to load models",
    additionalOptions: savedModelUnavailable
      ? [{
          value: selectedModelKey,
          label: "Saved model is unavailable",
          disabled: true,
        }]
      : [],
  }), [effectiveAdapter, savedModelUnavailable, selectedModelKey, workspace]);

  async function handleModelChange(modelKey: string): Promise<void> {
    const parsedModel = parseModelKey(modelKey);
    await onUpdate({
      workspaceId: workspace?.id ?? "",
      adapter: workspace ? (effectiveAdapter ?? null) : null,
      model: workspace ? parsedModel : null,
      useWorktree: workspace?.workspaceType === "git" && workspace.allowWorktrees !== false
        ? settings.useWorktree
        : false,
      homeRoutingGuidance: settings.homeRoutingGuidance,
    });
  }

  return (
    <div className="space-y-2">
      <ModelSelector
        id="quick-chat-model"
        ariaLabel="Quick Chat model"
        value={selectedModelKey}
        onChange={(modelKey) => void handleModelChange(modelKey)}
        models={models}
        loading={modelsLoading}
        disabled={loading || saving || !workspace}
        className="wapp-input"
        {...modelOptions}
      />
      {modelsError ? <SettingsError>{modelsError}</SettingsError> : null}
      {savedModelUnavailable ? (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          Saved model unavailable. Select another model.
        </p>
      ) : null}
    </div>
  );
}
