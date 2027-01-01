import { useEffect, useMemo, useState } from "react";
import type { ModelInfo } from "@/contracts";
import type { HarnessAdapter, ModelConfig } from "@/shared";
import { createLogger } from "@pablozaiden/webapp/web";
import { apiRequest } from "../lib/api-client";
import { EffortSlider } from "./effort-control";

// ─── Shared model utilities ───────────────────────────────────────────────────

const log = createLogger("ModelSelector");

export function makeBaseModelKey(providerID: string, modelID: string): string {
  return `${encodeURIComponent(providerID)}:${encodeURIComponent(modelID)}`;
}

export function makeModelKey(providerID: string, modelID: string, variant?: string): string {
  return `${encodeURIComponent(providerID)}:${encodeURIComponent(modelID)}:${encodeURIComponent(variant ?? "")}`;
}

export function parseModelKey(key: string): { providerID: string; modelID: string; variant: string } | null {
  const parts = key.split(":");
  if (parts.length < 2 || parts.length > 3 || !parts[0] || !parts[1]) return null;
  try {
    const providerID = decodeURIComponent(parts[0]);
    const modelID = decodeURIComponent(parts[1]);
    const variant = parts.length === 3 ? decodeURIComponent(parts[2] ?? "") : "";
    if (!providerID || !modelID) return null;
    return { providerID, modelID, variant };
  } catch {
    return null;
  }
}

export function isModelEnabled(models: ModelInfo[], parsed: ModelConfig | null): boolean {
  if (!parsed) return false;
  const model = models.find((m) => m.providerID === parsed.providerID && m.modelID === parsed.modelID);
  return model?.connected ?? false;
}

/**
 * Deduplicate provider-reported variants while preserving the provider's native
 * ordering, placing the empty default ("") first when present.
 */
export function sortModelVariants(variants: readonly string[]): string[] {
  const unique: string[] = [];
  let hasDefault = false;
  for (const variant of variants) {
    if (variant === "") {
      hasDefault = true;
      continue;
    }
    if (!unique.includes(variant)) {
      unique.push(variant);
    }
  }
  return hasDefault ? ["", ...unique] : unique;
}

/**
 * Return selectable effort/variant stops for a model in provider order, or []
 * when the model does not expose multiple effort levels.
 */
export function getModelEffortOptions(variants?: readonly string[] | null): string[] {
  if (!variants || variants.length === 0) return [];
  const ordered = sortModelVariants(variants);
  return ordered.length >= 2 ? ordered : [];
}

/** Return the model's default variant from its provider-reported variant list. */
export function getDefaultModelVariant(model: Pick<ModelInfo, "variants">): string {
  const ordered = model.variants?.length ? sortModelVariants(model.variants) : [];
  if (ordered.length === 0) return "";
  return ordered.includes("") ? "" : (ordered[0] ?? "");
}

/**
 * Preserve the currently chosen effort when switching models if the target
 * model supports that exact provider value; otherwise use the target's default.
 */
export function resolveModelVariantForSwitch(
  nextModel: Pick<ModelInfo, "variants">,
  currentVariant: string,
): string {
  const variants = nextModel.variants?.length ? sortModelVariants(nextModel.variants) : [];
  if (variants.length === 0) return "";
  if (currentVariant && variants.includes(currentVariant)) {
    return currentVariant;
  }
  return variants.includes("") ? "" : (variants[0] ?? "");
}

export function getAvailableModelKey(models: ModelInfo[], preference?: ModelConfig | null): string {
  if (!preference) {
    const firstConnected = models.find((entry) => entry.connected);
    return firstConnected
      ? makeModelKey(firstConnected.providerID, firstConnected.modelID, getDefaultModelVariant(firstConnected))
      : "";
  }

  const exactMatch = models.find((entry) => entry.connected
    && entry.providerID === preference.providerID
    && entry.modelID === preference.modelID
    && (entry.variants?.length ? entry.variants.includes(preference.variant) : !preference.variant));
  if (exactMatch) {
    return makeModelKey(exactMatch.providerID, exactMatch.modelID, preference.variant);
  }

  // If the preferred model is still connected but its saved effort is no longer
  // offered, keep the same model at its default effort before falling back.
  const sameModel = models.find((entry) => entry.connected
    && entry.providerID === preference.providerID
    && entry.modelID === preference.modelID);
  if (sameModel) {
    return makeModelKey(sameModel.providerID, sameModel.modelID, getDefaultModelVariant(sameModel));
  }

  return "";
}

export function getBaseModelDisplayName(models: ModelInfo[], modelKey: string): string {
  if (!modelKey) return "Default";
  const parsed = parseModelKey(modelKey);
  if (!parsed) return "Unknown";
  const model = models.find((m) => m.providerID === parsed.providerID && m.modelID === parsed.modelID);
  return model?.modelName ?? parsed.modelID ?? "Unknown";
}

export function getModelDisplayName(models: ModelInfo[], modelKey: string): string {
  if (!modelKey) return "Default";
  const parsed = parseModelKey(modelKey);
  if (!parsed) return "Unknown";
  const baseName = getBaseModelDisplayName(models, modelKey);
  return parsed.variant ? `${baseName} (${parsed.variant})` : baseName;
}

/** Check if a specific model+variant combination exists in the models list. */
export function modelVariantExists(
  models: ModelInfo[],
  providerID: string,
  modelID: string,
  variant: string,
): boolean {
  const model = models.find((m) => m.providerID === providerID && m.modelID === modelID);
  if (!model) return false;
  if (!model.variants || model.variants.length === 0) {
    return true;
  }
  return model.variants.includes(variant);
}

// ─── Model grouping/sorting ──────────────────────────────────────────────────

interface GroupedModels {
  modelsByProvider: Record<string, ModelInfo[]>;
  /** Provider names that have at least one connected model, sorted alphabetically. */
  connectedProviders: string[];
  /** Provider names where no models are connected, sorted alphabetically. */
  disconnectedProviders: string[];
}

/** Group models by provider, sort within each group, and classify providers. */
export function groupModelsByProvider(models: ModelInfo[]): GroupedModels {
  const modelsByProvider = models.reduce<Record<string, ModelInfo[]>>(
    (acc, model) => {
      const key = model.providerName;
      if (!acc[key]) {
        acc[key] = [];
      }
      acc[key].push(model);
      return acc;
    },
    {},
  );

  const connectedProviders: string[] = [];
  const disconnectedProviders: string[] = [];
  for (const provider of Object.keys(modelsByProvider).sort((a, b) => a.localeCompare(b))) {
    const providerModels = modelsByProvider[provider];
    if (providerModels) {
      providerModels.sort((a, b) => a.modelName.localeCompare(b.modelName));
      const group = providerModels.some((model) => model.connected) ? connectedProviders : disconnectedProviders;
      group.push(provider);
    }
  }

  return { modelsByProvider, connectedProviders, disconnectedProviders };
}

// ─── Option rendering ────────────────────────────────────────────────────────

export function getModelOptions(model: ModelInfo) {
  const variants = model.variants?.length ? sortModelVariants(model.variants) : [""];
  return variants.map((variant) => ({
    value: makeModelKey(model.providerID, model.modelID, variant),
    label: variant ? `${model.modelName} (${variant})` : model.modelName,
  }));
}

export function discoverModelVariants(
  workspaceId: string,
  modelID: string,
  signal: AbortSignal,
  adapter?: HarnessAdapter,
) {
  const params = new URLSearchParams({ workspaceId, modelID });
  if (adapter) {
    params.set("adapter", adapter);
  }
  return apiRequest<{ variants?: string[] }>(`/api/models/variants?${params.toString()}`, {
    signal,
    action: "Discover model variants",
    fallbackMessage: "Failed to discover model variants",
  });
}

function renderBaseModelOption(model: ModelInfo) {
  const baseKey = makeBaseModelKey(model.providerID, model.modelID);
  return (
    <option key={baseKey} value={baseKey} disabled={!model.connected}>
      {model.modelName}
    </option>
  );
}

// ─── ModelSelector component ─────────────────────────────────────────────────

export interface ModelSelectorProps {
  /** Currently selected model key (providerID:modelID:variant). */
  value: string;
  onChange: (modelKey: string) => void;
  models: ModelInfo[];
  loading?: boolean;
  disabled?: boolean;
  /** Show disconnected providers (with disabled options). */
  showDisconnected?: boolean;
  /** Placeholder shown when no model is selected. */
  placeholder?: string;
  /** Extra options rendered before provider groups. */
  additionalOptions?: Array<{
    value: string;
    label: string;
    disabled?: boolean;
  }>;
  emptyText?: string;
  className?: string;
  id?: string;
  /** Accessible name applied directly to the select when no external label is used. */
  ariaLabel?: string;
  /** Workspace context for lazy per-model variant discovery. */
  variantDiscovery?: {
    workspaceId: string;
    adapter?: HarnessAdapter;
  };
}

export function ModelSelector(props: ModelSelectorProps) {
  const key = props.variantDiscovery
    ? `${props.variantDiscovery.workspaceId}:${props.variantDiscovery.adapter ?? ""}`
    : undefined;
  return <WorkspaceModelSelector key={key} {...props} />;
}

function WorkspaceModelSelector({
  value,
  onChange,
  models,
  loading = false,
  disabled = false,
  showDisconnected = false,
  placeholder = "Select a model...",
  additionalOptions = [],
  emptyText = "Select a workspace to load models",
  className = "",
  id,
  ariaLabel,
  variantDiscovery,
}: ModelSelectorProps) {
  const [variantOverrides, setVariantOverrides] = useState<Record<string, string[]>>({});
  const parsedValue = useMemo(() => parseModelKey(value), [value]);
  const selectedVariantKey = parsedValue
    ? makeBaseModelKey(parsedValue.providerID, parsedValue.modelID)
    : null;
  const variantWorkspaceId = variantDiscovery?.workspaceId;
  const variantAdapter = variantDiscovery?.adapter;

  useEffect(() => {
    if (!variantWorkspaceId || !parsedValue || !selectedVariantKey) {
      return;
    }

    const selectedModel = models.find((model) =>
      model.providerID === parsedValue.providerID
      && model.modelID === parsedValue.modelID
      && model.connected
    );
    if (!selectedModel) {
      return;
    }

    const knownVariants = variantOverrides[selectedVariantKey] ?? selectedModel.variants;
    if (knownVariants && knownVariants.length > 0) {
      return;
    }

    const controller = new AbortController();
    void (async () => {
      try {
        const data = await discoverModelVariants(
          variantWorkspaceId,
          parsedValue.modelID,
          controller.signal,
          variantAdapter,
        ).catch((error) => {
          if (!(error instanceof DOMException && error.name === "AbortError")) {
            log.warn("Failed to lazily discover model variants", { error: String(error) });
          }
          return null;
        });
        if (!data) {
          if (!controller.signal.aborted) {
            setVariantOverrides((current) => ({
              ...current,
              [selectedVariantKey]: [""],
            }));
          }
          return;
        }
        if (controller.signal.aborted) {
          return;
        }
        const variants = data.variants && data.variants.length > 0 ? data.variants : [""];
        setVariantOverrides((current) => ({
          ...current,
          [selectedVariantKey]: variants,
        }));
        if (parsedValue.variant === "" && variants.length > 0 && !variants.includes("")) {
          onChange(makeModelKey(parsedValue.providerID, parsedValue.modelID, variants[0]!));
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          return;
        }
        log.warn("Failed to lazily discover model variants", {
          providerID: parsedValue.providerID,
          modelID: parsedValue.modelID,
          error: String(error),
        });
      }
    })();

    return () => controller.abort();
  }, [
    models,
    onChange,
    parsedValue,
    selectedVariantKey,
    variantAdapter,
    variantOverrides,
    variantWorkspaceId,
  ]);

  const displayModels = useMemo(() => models.map((model) => {
    const key = makeBaseModelKey(model.providerID, model.modelID);
    const override = variantOverrides[key];
    const variants = override ?? model.variants;
    if (
      parsedValue
      && parsedValue.variant
      && !override
      && parsedValue.providerID === model.providerID
      && parsedValue.modelID === model.modelID
      && (!variants || !variants.includes(parsedValue.variant))
    ) {
      return {
        ...model,
        variants: [...(variants ?? [""]), parsedValue.variant],
      };
    }
    return override ? { ...model, variants: override } : model;
  }), [models, parsedValue, variantOverrides]);

  const { modelsByProvider, connectedProviders, disconnectedProviders } =
    groupModelsByProvider(displayModels);
  const hasOptions = additionalOptions.length > 0 || displayModels.length > 0;
  const isSelectDisabled = disabled || loading || !hasOptions;

  const isAdditionalSelection = additionalOptions.some((option) => option.value === value);
  const selectedModel = !isAdditionalSelection && parsedValue
    ? displayModels.find((model) =>
      model.providerID === parsedValue.providerID && model.modelID === parsedValue.modelID)
    : undefined;
  const selectValue = isAdditionalSelection
    ? value
    : selectedModel
      ? makeBaseModelKey(selectedModel.providerID, selectedModel.modelID)
      : "";
  const effortOptions = !loading && selectedModel
    ? getModelEffortOptions(selectedModel.variants)
    : [];
  const currentEffort = parsedValue?.variant ?? "";

  function handleModelSelectChange(nextSelectValue: string): void {
    if (!nextSelectValue || additionalOptions.some((option) => option.value === nextSelectValue)) {
      onChange(nextSelectValue);
      return;
    }
    const nextModel = displayModels.find(
      (model) => makeBaseModelKey(model.providerID, model.modelID) === nextSelectValue,
    );
    if (!nextModel) {
      onChange("");
      return;
    }
    const nextVariant = resolveModelVariantForSwitch(nextModel, currentEffort);
    onChange(makeModelKey(nextModel.providerID, nextModel.modelID, nextVariant));
  }

  return (
    <>
      <select
        id={id}
        aria-label={ariaLabel}
        value={selectValue}
        onChange={(e) => handleModelSelectChange(e.target.value)}
        disabled={isSelectDisabled}
        className={className}
      >
        {loading && <option value="">Loading models...</option>}
        {!loading && !hasOptions && <option value="">{emptyText}</option>}
        {!loading && hasOptions && (
          <>
            {!additionalOptions.some((option) => option.value === "") && (
              <option value="">{placeholder}</option>
            )}
            {additionalOptions.map((option) => (
              <option key={option.value} value={option.value} disabled={option.disabled}>
                {option.label}
              </option>
            ))}
            {connectedProviders.map((provider) => {
              const providerModels = modelsByProvider[provider] ?? [];
              return (
                <optgroup key={provider} label={provider}>
                  {providerModels.map(renderBaseModelOption)}
                </optgroup>
              );
            })}
            {showDisconnected &&
              disconnectedProviders.map((provider) => {
                const providerModels = modelsByProvider[provider] ?? [];
                return (
                  <optgroup
                    key={provider}
                    label={`${provider} (not connected)`}
                  >
                    {providerModels.map(renderBaseModelOption)}
                  </optgroup>
                );
              })}
            {displayModels.length > 0 && connectedProviders.length === 0 && (
              <option disabled>
                No connected providers available
              </option>
            )}
          </>
        )}
      </select>
      {selectedModel && effortOptions.length >= 2 ? (
        <EffortSlider
          id={id ? `${id}-effort` : undefined}
          label="Effort"
          options={effortOptions}
          value={currentEffort}
          disabled={isSelectDisabled || !selectedModel.connected}
          className="clanky-effort-form-section"
          onChange={(nextEffort) => {
            onChange(makeModelKey(selectedModel.providerID, selectedModel.modelID, nextEffort));
          }}
        />
      ) : null}
    </>
  );
}
