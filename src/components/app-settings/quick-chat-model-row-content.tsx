import { useMemo } from "react";
import { hasWorkspaceAdapter, type PublicWorkspace } from "@/shared";
import type { QuickChatSettings } from "@/shared/preferences";
import { useMultiProviderWorkspaceModels } from "../../hooks/useMultiProviderWorkspaceModels";
import {
  makeScopedModelKey,
  ModelSelector,
  parseScopedModelKey,
  scopedModelVariantExists,
} from "../ModelSelector";
import { SettingsError } from "./settings-row-controls";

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
  const workspaceModels = useMultiProviderWorkspaceModels({
    workspace,
    includeRecent: false,
  });

  const savedAdapter = useMemo(() => {
    if (!workspace) return null;
    return settings.adapter ?? workspace.serverSettings.agent.adapter;
  }, [settings.adapter, workspace]);

  const savedAdapterDisabled = Boolean(
    workspace
    && savedAdapter
    && !hasWorkspaceAdapter(workspace.serverSettings, savedAdapter),
  );

  const selectedModelKey = useMemo(() => {
    if (!workspace || !savedAdapter || !settings.model) return "";
    return makeScopedModelKey(
      savedAdapter,
      settings.model.providerID,
      settings.model.modelID,
      settings.model.variant,
    );
  }, [savedAdapter, settings.model, workspace]);

  const savedModelUnavailable = Boolean(
    selectedModelKey
    && settings.model
    && savedAdapter
    && (
      savedAdapterDisabled
      || (
        workspaceModels.allSettled
        && !workspaceModels.error
        && !scopedModelVariantExists(workspaceModels.providerGroups, {
          adapter: savedAdapter,
          model: settings.model,
        })
      )
    ),
  );

  const additionalOptions = useMemo(() => {
    const options: Array<{ value: string; label: string; disabled?: boolean }> = [
      { value: "", label: "No quick chat model" },
    ];
    if (savedModelUnavailable) {
      options.push({
        value: selectedModelKey,
        label: "Saved model is unavailable",
        disabled: true,
      });
    }
    return options;
  }, [savedModelUnavailable, selectedModelKey]);

  async function handleModelChange(modelKey: string): Promise<void> {
    const parsed = parseScopedModelKey(modelKey);
    await onUpdate({
      workspaceId: workspace?.id ?? "",
      adapter: workspace ? (parsed?.adapter ?? null) : null,
      model: workspace ? (parsed?.model ?? null) : null,
      useWorktree: workspace?.workspaceType === "git" && workspace.allowWorktrees !== false
        ? settings.useWorktree
        : false,
      homeRoutingGuidance: settings.homeRoutingGuidance,
    });
  }

  return (
    <div className="w-[22rem] max-w-full space-y-2">
      <ModelSelector
        id="quick-chat-model"
        ariaLabel="Quick Chat model"
        value={selectedModelKey}
        onChange={(modelKey) => void handleModelChange(modelKey)}
        providerGroups={workspaceModels.providerGroups}
        loading={workspaceModels.loading}
        disabled={loading || saving || !workspace}
        showDisconnected
        placeholder="Select a quick chat model..."
        emptyText={workspace ? "No models available" : "Select a workspace to load models"}
        additionalOptions={additionalOptions}
        className="wapp-input wapp-input-full"
      />
      {workspaceModels.error ? <SettingsError>{workspaceModels.error}</SettingsError> : null}
      {savedModelUnavailable ? (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          Saved model unavailable. Select another model.
        </p>
      ) : null}
    </div>
  );
}
