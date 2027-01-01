import { useCallback, useEffect, useMemo, useState } from "react";
import type { ModelInfo } from "@/contracts";
import { createAgentSettings, type HarnessAdapter } from "@/shared/settings";
import { createLogger } from "@pablozaiden/webapp/web";
import { ProviderIcon } from "./common";
import { ActionIcon } from "./common/Icons";
import { EffortSlider } from "./effort-control";
import { ModelPickerSheet, type ModelAdditionalOption } from "./model-picker-sheet";
import {
  discoverModelVariants,
  findProviderGroupModel,
  getBaseModelDisplayName,
  getModelEffortOptions,
  getScopedModelDisplayInfo,
  makeBaseModelKey,
  makeModelKey,
  makeScopedBaseModelKey,
  makeScopedModelKey,
  parseModelKey,
  parseScopedModelKey,
  type ProviderModelGroup,
} from "./model-utils";

export {
  discoverModelVariants,
  findProviderGroupModel,
  getAvailableModelKey,
  getAvailableScopedModelKey,
  getBaseModelDisplayName,
  getDefaultModelVariant,
  getModelDisplayName,
  getModelEffortOptions,
  getModelOptions,
  getScopedModelDisplayInfo,
  groupModelsByProvider,
  isModelEnabled,
  makeBaseModelKey,
  makeModelKey,
  makeScopedBaseModelKey,
  makeScopedModelKey,
  modelVariantExists,
  parseModelKey,
  parseScopedModelKey,
  resolveModelVariantForSwitch,
  scopedModelVariantExists,
  sortModelVariants,
  type ProviderModelGroup,
  type ProviderModelSelection,
} from "./model-utils";

const log = createLogger("ModelSelector");

export interface ModelSelectorProps {
  /** Currently selected model key (unscoped in single-provider mode, scoped adapter|providerID:modelID:variant in multi-provider mode). */
  value: string;
  onChange: (modelKey: string) => void;
  /** Single-provider model list (used when providerGroups is omitted). */
  models?: ModelInfo[];
  /** Multi-provider grouped catalog. When provided, value and onChange use scoped keys. */
  providerGroups?: readonly ProviderModelGroup[];
  loading?: boolean;
  disabled?: boolean;
  /** Show disconnected providers (with disabled options). */
  showDisconnected?: boolean;
  /** Placeholder shown when no model is selected. */
  placeholder?: string;
  /** Extra options rendered before provider groups. */
  additionalOptions?: readonly ModelAdditionalOption[];
  emptyText?: string;
  error?: string | null;
  onRetry?: () => void;
  className?: string;
  id?: string;
  /** Accessible name applied directly to the trigger button when no external label is used. */
  ariaLabel?: string;
  /** Workspace context for lazy per-model variant discovery in single-provider mode. */
  variantDiscovery?: {
    workspaceId: string;
    adapter?: HarnessAdapter;
  };
}

export function ModelSelector(props: ModelSelectorProps) {
  const scopeKey = props.providerGroups
    ? props.providerGroups.map((group) => `${group.workspaceId ?? ""}:${group.adapter}`).join(",")
    : props.variantDiscovery
      ? `${props.variantDiscovery.workspaceId}:${props.variantDiscovery.adapter ?? ""}`
      : undefined;
  return <SheetModelSelector key={scopeKey} {...props} />;
}

function SheetModelSelector({
  value,
  onChange,
  models = [],
  providerGroups,
  loading = false,
  disabled = false,
  showDisconnected = false,
  placeholder = "Select a model...",
  additionalOptions = [],
  emptyText = "Select a workspace to load models",
  error = null,
  onRetry,
  className = "",
  id,
  ariaLabel,
  variantDiscovery,
}: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const [variantOverrides, setVariantOverrides] = useState<Record<string, string[]>>({});
  const isGrouped = providerGroups !== undefined;

  const isAdditionalSelection = additionalOptions.some((option) => option.value === value);
  const selectedAdditional = isAdditionalSelection
    ? additionalOptions.find((option) => option.value === value)
    : undefined;

  const parsedScoped = useMemo(
    () => (isGrouped && !isAdditionalSelection ? parseScopedModelKey(value) : null),
    [isAdditionalSelection, isGrouped, value],
  );
  const parsedSingle = useMemo(
    () => (!isGrouped && !isAdditionalSelection ? parseModelKey(value) : null),
    [isAdditionalSelection, isGrouped, value],
  );

  const selectedGroupedEntry = useMemo(
    () => (isGrouped && parsedScoped ? findProviderGroupModel(providerGroups, parsedScoped) : null),
    [isGrouped, parsedScoped, providerGroups],
  );

  const selectedSingleModel = useMemo(
    () => (!isGrouped && parsedSingle
      ? models.find(
          (model) => model.providerID === parsedSingle.providerID && model.modelID === parsedSingle.modelID,
        ) ?? null
      : null),
    [isGrouped, models, parsedSingle],
  );

  const activeDiscovery = useMemo(() => {
    if (isGrouped && parsedScoped && selectedGroupedEntry?.model.connected && selectedGroupedEntry.group.workspaceId) {
      return {
        workspaceId: selectedGroupedEntry.group.workspaceId,
        adapter: selectedGroupedEntry.group.adapter,
        providerID: parsedScoped.model.providerID,
        modelID: parsedScoped.model.modelID,
        variant: parsedScoped.model.variant,
        overrideKey: makeScopedBaseModelKey(
          selectedGroupedEntry.group.adapter,
          parsedScoped.model.providerID,
          parsedScoped.model.modelID,
        ),
        knownVariants: variantOverrides[
          makeScopedBaseModelKey(
            selectedGroupedEntry.group.adapter,
            parsedScoped.model.providerID,
            parsedScoped.model.modelID,
          )
        ] ?? selectedGroupedEntry.model.variants,
      };
    }
    if (!isGrouped && parsedSingle && selectedSingleModel?.connected && variantDiscovery?.workspaceId) {
      const overrideKey = makeBaseModelKey(parsedSingle.providerID, parsedSingle.modelID);
      return {
        workspaceId: variantDiscovery.workspaceId,
        adapter: variantDiscovery.adapter,
        providerID: parsedSingle.providerID,
        modelID: parsedSingle.modelID,
        variant: parsedSingle.variant,
        overrideKey,
        knownVariants: variantOverrides[overrideKey] ?? selectedSingleModel.variants,
      };
    }
    return null;
  }, [
    isGrouped,
    parsedScoped,
    parsedSingle,
    selectedGroupedEntry,
    selectedSingleModel,
    variantDiscovery?.adapter,
    variantDiscovery?.workspaceId,
    variantOverrides,
  ]);

  useEffect(() => {
    if (!activeDiscovery) return;
    if (activeDiscovery.knownVariants && activeDiscovery.knownVariants.length > 0) return;

    const controller = new AbortController();
    void (async () => {
      try {
        const data = await discoverModelVariants(
          activeDiscovery.workspaceId,
          activeDiscovery.modelID,
          controller.signal,
          activeDiscovery.adapter,
        ).catch((err) => {
          if (!(err instanceof DOMException && err.name === "AbortError")) {
            log.warn("Failed to lazily discover model variants", { error: String(err) });
          }
          return null;
        });
        if (controller.signal.aborted) return;
        const variants = data?.variants && data.variants.length > 0 ? data.variants : [""];
        setVariantOverrides((current) => ({
          ...current,
          [activeDiscovery.overrideKey]: variants,
        }));
        if (activeDiscovery.variant === "" && variants.length > 0 && !variants.includes("")) {
          const nextKey = isGrouped && activeDiscovery.adapter
            ? makeScopedModelKey(activeDiscovery.adapter, activeDiscovery.providerID, activeDiscovery.modelID, variants[0]!)
            : makeModelKey(activeDiscovery.providerID, activeDiscovery.modelID, variants[0]!);
          onChange(nextKey);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        log.warn("Failed to lazily discover model variants", {
          providerID: activeDiscovery.providerID,
          modelID: activeDiscovery.modelID,
          error: String(err),
        });
      }
    })();

    return () => controller.abort();
  }, [activeDiscovery, isGrouped, onChange]);

  const handleDiscoveredVariants = useCallback((variantKey: string, variants: string[]) => {
    setVariantOverrides((current) => ({ ...current, [variantKey]: variants }));
  }, []);

  const hasAnyLoadedModels = isGrouped
    ? providerGroups.some((group) => group.models.length > 0)
    : models.length > 0;
  const allGroupsLoading = isGrouped
    ? (loading || (providerGroups.length > 0 && providerGroups.every((group) => group.loading && group.models.length === 0)))
    : loading;
  const hasAnyOptions = additionalOptions.length > 0
    || hasAnyLoadedModels
    || (isGrouped && providerGroups.some((group) => Boolean(group.error) || group.loading || Boolean(group.onRetry)));
  const isTriggerDisabled = disabled || (allGroupsLoading && !hasAnyLoadedModels && additionalOptions.length === 0) || (!allGroupsLoading && !hasAnyOptions);

  const selectedModelVariants = useMemo(() => {
    if (isGrouped && parsedScoped && selectedGroupedEntry) {
      const key = makeScopedBaseModelKey(
        selectedGroupedEntry.group.adapter,
        selectedGroupedEntry.model.providerID,
        selectedGroupedEntry.model.modelID,
      );
      const baseVariants = variantOverrides[key] ?? selectedGroupedEntry.model.variants;
      if (parsedScoped.model.variant && !variantOverrides[key] && (!baseVariants || !baseVariants.includes(parsedScoped.model.variant))) {
        return [...(baseVariants ?? [""]), parsedScoped.model.variant];
      }
      return baseVariants;
    }
    if (!isGrouped && parsedSingle && selectedSingleModel) {
      const key = makeBaseModelKey(selectedSingleModel.providerID, selectedSingleModel.modelID);
      const baseVariants = variantOverrides[key] ?? selectedSingleModel.variants;
      if (parsedSingle.variant && !variantOverrides[key] && (!baseVariants || !baseVariants.includes(parsedSingle.variant))) {
        return [...(baseVariants ?? [""]), parsedSingle.variant];
      }
      return baseVariants;
    }
    return undefined;
  }, [isGrouped, parsedScoped, parsedSingle, selectedGroupedEntry, selectedSingleModel, variantOverrides]);

  const effortOptions = !allGroupsLoading && (selectedGroupedEntry?.model ?? selectedSingleModel)
    ? getModelEffortOptions(selectedModelVariants)
    : [];
  const currentEffort = parsedScoped?.model.variant ?? parsedSingle?.variant ?? "";
  const selectedModelConnected = isGrouped
    ? Boolean(selectedGroupedEntry?.model.connected)
    : Boolean(selectedSingleModel?.connected);

  const groupedDisplay = isGrouped && !selectedAdditional && parsedScoped
    ? getScopedModelDisplayInfo(providerGroups, value)
    : null;
  const showProviderLabel = Boolean(isGrouped && providerGroups.length > 1 && groupedDisplay?.providerLabel);
  const triggerAdapter = groupedDisplay?.adapter ?? variantDiscovery?.adapter;

  let triggerLabel: string;
  let isPlaceholder = false;
  if (allGroupsLoading && !hasAnyLoadedModels && !selectedAdditional) {
    triggerLabel = "Loading models…";
    isPlaceholder = true;
  } else if (selectedAdditional) {
    triggerLabel = selectedAdditional.label;
    isPlaceholder = selectedAdditional.value === "";
  } else if (groupedDisplay) {
    triggerLabel = groupedDisplay.modelName;
  } else if (!isGrouped && parsedSingle) {
    triggerLabel = getBaseModelDisplayName(models, value);
  } else if (!hasAnyOptions) {
    triggerLabel = emptyText;
    isPlaceholder = true;
  } else {
    triggerLabel = placeholder;
    isPlaceholder = true;
  }

  return (
    <>
      <button
        id={id}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={isTriggerDisabled}
        onClick={() => setOpen(true)}
        className={`${className} clanky-model-field-trigger`.trim()}
      >
        <span className="clanky-model-field-trigger-main">
          {triggerAdapter && !isPlaceholder && !selectedAdditional ? (
            <ProviderIcon provider={createAgentSettings(triggerAdapter).provider} size="h-4 w-4" />
          ) : null}
          <span
            className={`clanky-model-field-trigger-label${isPlaceholder ? " clanky-model-field-trigger-placeholder" : ""}`}
          >
            {triggerLabel}
          </span>
        </span>
        <span className="clanky-model-field-trigger-meta">
          {showProviderLabel ? (
            <span className="clanky-model-field-trigger-provider">
              {groupedDisplay?.providerLabel}
            </span>
          ) : null}
          <ActionIcon name="down" size="size-4" className="shrink-0 text-[var(--wapp-muted)]" />
        </span>
      </button>

      <ModelPickerSheet
        isOpen={open}
        onClose={() => setOpen(false)}
        models={isGrouped ? undefined : models}
        providerGroups={providerGroups}
        workspaceId={variantDiscovery?.workspaceId}
        adapter={variantDiscovery?.adapter}
        additionalOptions={additionalOptions}
        value={value}
        onChange={onChange}
        discoveredVariants={variantOverrides}
        onDiscoveredVariants={handleDiscoveredVariants}
        loading={allGroupsLoading}
        disabled={disabled}
        showDisconnected={showDisconnected}
        emptyText={emptyText}
        error={error}
        onRetry={onRetry}
      />

      {effortOptions.length >= 2 && (selectedGroupedEntry || selectedSingleModel) ? (
        <EffortSlider
          id={id ? `${id}-effort` : undefined}
          label="Effort"
          options={effortOptions}
          value={currentEffort}
          disabled={disabled || !selectedModelConnected}
          className="clanky-effort-form-section"
          onChange={(nextEffort) => {
            if (isGrouped && selectedGroupedEntry) {
              onChange(
                makeScopedModelKey(
                  selectedGroupedEntry.group.adapter,
                  selectedGroupedEntry.model.providerID,
                  selectedGroupedEntry.model.modelID,
                  nextEffort,
                ),
              );
            } else if (selectedSingleModel) {
              onChange(makeModelKey(selectedSingleModel.providerID, selectedSingleModel.modelID, nextEffort));
            }
          }}
        />
      ) : null}
    </>
  );
}
