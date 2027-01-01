import { memo, useState } from "react";
import type { ModelInfo } from "@/contracts";
import { createAgentSettings, type HarnessAdapter } from "@/shared/settings";
import {
  getBaseModelDisplayName,
  getScopedModelDisplayInfo,
  type ProviderModelGroup,
} from "../ModelSelector";
import { ProviderIcon, SlidersIcon } from "../common";
import { ActionIcon } from "../common/Icons";
import { ModelPickerSheet } from "../model-picker-sheet";

interface ComposerModelSelectorProps {
  workspaceId?: string;
  adapter?: HarnessAdapter;
  currentModelKey: string;
  value: string;
  onChange: (value: string) => void;
  models?: ModelInfo[];
  providerGroups?: readonly ProviderModelGroup[];
  discoveredVariants: Record<string, string[]>;
  onDiscoveredVariants: (baseKey: string, variants: string[]) => void;
  loading: boolean;
  disabled: boolean;
  showCurrentModelOption?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

export const ComposerModelSelector = memo(function ComposerModelSelector({
  workspaceId,
  adapter,
  currentModelKey,
  value,
  onChange,
  models = [],
  providerGroups,
  discoveredVariants,
  onDiscoveredVariants,
  loading,
  disabled,
  showCurrentModelOption = true,
  error = null,
  onRetry,
}: ComposerModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const isGrouped = providerGroups !== undefined;
  const selected = isGrouped ? value : (value || currentModelKey);
  const groupedDisplay = isGrouped && selected
    ? getScopedModelDisplayInfo(providerGroups, selected)
    : null;
  const hasAnyGroupedModels = isGrouped
    ? providerGroups.some((group) => group.models.length > 0)
    : false;
  const label = !selected && loading
    ? "Loading…"
    : !selected && !showCurrentModelOption && (isGrouped ? !hasAnyGroupedModels : models.length === 0)
      ? "No models"
      : groupedDisplay
        ? groupedDisplay.modelName
        : getBaseModelDisplayName(models, selected);
  const showProviderIcon = Boolean(isGrouped && providerGroups.length > 1 && groupedDisplay?.adapter);
  const ariaLabel = showProviderIcon && groupedDisplay?.providerLabel
    ? `Model: ${label} (${groupedDisplay.providerLabel})`
    : `Model: ${label}`;

  return (
    <>
      <button
        type="button"
        className="clanky-composer-model"
        aria-label={ariaLabel}
        title={showProviderIcon && groupedDisplay?.providerLabel ? `${label} · ${groupedDisplay.providerLabel}` : label}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {showProviderIcon && groupedDisplay?.adapter ? (
          <ProviderIcon
            provider={createAgentSettings(groupedDisplay.adapter).provider}
            size="h-[15px] w-[15px]"
            className="clanky-composer-model-provider-icon"
          />
        ) : (
          <SlidersIcon size="h-[18px] w-[18px]" className="clanky-composer-model-icon" />
        )}
        <span className="clanky-composer-model-label">{label}</span>
        <ActionIcon name="down" size="size-[15px]" className="clanky-composer-model-chevron" />
      </button>
      <ModelPickerSheet
        isOpen={open}
        onClose={() => setOpen(false)}
        workspaceId={workspaceId}
        adapter={adapter}
        currentModelKey={currentModelKey}
        showCurrentModelOption={!isGrouped && showCurrentModelOption}
        models={isGrouped ? undefined : models}
        providerGroups={providerGroups}
        value={value}
        onChange={onChange}
        discoveredVariants={discoveredVariants}
        onDiscoveredVariants={onDiscoveredVariants}
        loading={loading}
        disabled={disabled}
        showDisconnected
        error={error}
        onRetry={onRetry}
      />
    </>
  );
});
