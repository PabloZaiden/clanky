import type { ModelInfo } from "@/contracts";
import type { ModelConfig } from "@/shared";
import type { ExecutionHostRef } from "@/shared/execution-host";
import { HARNESS_ADAPTER_IDS, type HarnessAdapter } from "@/shared/settings";
import { apiRequest } from "../lib/api-client";

export interface ProviderModelGroup {
  adapter: HarnessAdapter;
  label: string;
  models: ModelInfo[];
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  workspaceId?: string;
  authHost?: ExecutionHostRef | null;
  authHostName?: string;
}

export interface ProviderModelSelection {
  adapter: HarnessAdapter;
  model: ModelConfig;
}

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

export function makeScopedBaseModelKey(
  adapter: HarnessAdapter,
  providerID: string,
  modelID: string,
): string {
  return `${encodeURIComponent(adapter)}|${makeBaseModelKey(providerID, modelID)}`;
}

export function makeScopedModelKey(
  adapter: HarnessAdapter,
  providerID: string,
  modelID: string,
  variant?: string,
): string {
  return `${encodeURIComponent(adapter)}|${makeModelKey(providerID, modelID, variant)}`;
}

export function parseScopedModelKey(key: string): ProviderModelSelection | null {
  const separator = key.indexOf("|");
  if (separator <= 0) return null;
  let adapterRaw: string;
  try {
    adapterRaw = decodeURIComponent(key.slice(0, separator));
  } catch {
    return null;
  }
  if (!HARNESS_ADAPTER_IDS.includes(adapterRaw as HarnessAdapter)) {
    return null;
  }
  const model = parseModelKey(key.slice(separator + 1));
  if (!model) return null;
  return {
    adapter: adapterRaw as HarnessAdapter,
    model,
  };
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

  const sameModel = models.find((entry) => entry.connected
    && entry.providerID === preference.providerID
    && entry.modelID === preference.modelID);
  if (sameModel) {
    return makeModelKey(sameModel.providerID, sameModel.modelID, getDefaultModelVariant(sameModel));
  }

  return "";
}

export function findProviderGroupModel(
  groups: readonly ProviderModelGroup[],
  selection: ProviderModelSelection | null,
): { group: ProviderModelGroup; model: ModelInfo } | null {
  if (!selection) return null;
  const group = groups.find((entry) => entry.adapter === selection.adapter);
  if (!group) return null;
  const model = group.models.find(
    (entry) => entry.providerID === selection.model.providerID && entry.modelID === selection.model.modelID,
  );
  return model ? { group, model } : null;
}

export function getAvailableScopedModelKey(
  groups: readonly ProviderModelGroup[],
  preference?: ProviderModelSelection | null,
  discoveredVariants?: Record<string, string[]>,
): string {
  if (!preference) {
    for (const group of groups) {
      const firstConnected = group.models.find((entry) => entry.connected);
      if (firstConnected) {
        const scopedBaseKey = makeScopedBaseModelKey(group.adapter, firstConnected.providerID, firstConnected.modelID);
        const variants = discoveredVariants?.[scopedBaseKey] ?? firstConnected.variants;
        return makeScopedModelKey(
          group.adapter,
          firstConnected.providerID,
          firstConnected.modelID,
          getDefaultModelVariant({ variants }),
        );
      }
    }
    return "";
  }

  const group = groups.find((entry) => entry.adapter === preference.adapter);
  if (!group) return "";
  const match = group.models.find(
    (entry) => entry.connected
      && entry.providerID === preference.model.providerID
      && entry.modelID === preference.model.modelID,
  );
  if (!match) return "";
  const scopedBaseKey = makeScopedBaseModelKey(group.adapter, match.providerID, match.modelID);
  const knownVariants = discoveredVariants?.[scopedBaseKey] ?? match.variants;
  if (knownVariants && knownVariants.length > 0) {
    const variant = knownVariants.includes(preference.model.variant)
      ? preference.model.variant
      : getDefaultModelVariant({ variants: knownVariants });
    return makeScopedModelKey(group.adapter, match.providerID, match.modelID, variant);
  }
  return makeScopedModelKey(group.adapter, match.providerID, match.modelID, preference.model.variant);
}

export function scopedModelVariantExists(
  groups: readonly ProviderModelGroup[],
  selection: ProviderModelSelection | null,
): boolean {
  const found = findProviderGroupModel(groups, selection);
  if (!found || !selection) return false;
  if (!found.model.variants || found.model.variants.length === 0) {
    return true;
  }
  return found.model.variants.includes(selection.model.variant);
}

export function getBaseModelDisplayName(models: ModelInfo[], modelKey: string): string {
  if (!modelKey) return "Default";
  const parsed = parseModelKey(modelKey);
  if (!parsed) return "Unknown";
  const model = models.find((m) => m.providerID === parsed.providerID && m.modelID === parsed.modelID);
  return model?.modelName ?? parsed.modelID ?? "Unknown";
}

export function getScopedModelDisplayInfo(
  groups: readonly ProviderModelGroup[],
  scopedKey: string,
): { modelName: string; providerLabel?: string; adapter?: HarnessAdapter } {
  if (!scopedKey) return { modelName: "Default" };
  const parsed = parseScopedModelKey(scopedKey);
  if (!parsed) return { modelName: "Unknown" };
  const group = groups.find((entry) => entry.adapter === parsed.adapter);
  const model = group?.models.find(
    (entry) => entry.providerID === parsed.model.providerID && entry.modelID === parsed.model.modelID,
  );
  return {
    modelName: model?.modelName ?? parsed.model.modelID,
    providerLabel: group?.label,
    adapter: parsed.adapter,
  };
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
