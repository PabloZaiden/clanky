/**
 * Maps Grok Build's ACP `modelState` and `configOptions` into Clanky models and variants.
 */

import type { ModelInfo } from "@/contracts";
import type { ConfigOption } from "../types";
import { HarnessError } from "../harness-errors";
import type {
  GrokConfigOptionWire,
  GrokModelInfoWire,
  GrokModelStateWire,
} from "./protocol";

export interface NormalizedGrokModel {
  id: string;
  name: string;
  description?: string;
  reasoningEfforts: string[];
  defaultReasoningEffort?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

const EFFORT_INTENSITY_RANK: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

function sortReasoningEfforts(efforts: readonly string[]): string[] {
  return efforts
    .map((value, index) => ({
      value,
      index,
      rank: EFFORT_INTENSITY_RANK[value.toLowerCase()],
    }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
      if (a.rank !== undefined) return -1;
      if (b.rank !== undefined) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.value);
}

function formatEffortLabel(effort: string): string {
  if (effort === "xhigh") return "Extra high";
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

function extractReasoningEfforts(
  rawList: GrokModelInfoWire["reasoningEfforts"],
): { efforts: string[]; defaultEffort?: string } {
  if (!Array.isArray(rawList)) return { efforts: [] };
  const efforts: string[] = [];
  const seen = new Set<string>();
  let defaultEffort: string | undefined;
  for (const item of rawList) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        efforts.push(trimmed);
      }
      continue;
    }
    if (item && typeof item === "object") {
      const value = typeof item.value === "string" && item.value.trim()
        ? item.value.trim()
        : typeof item.id === "string" && item.id.trim()
          ? item.id.trim()
          : "";
      if (value && !seen.has(value)) {
        seen.add(value);
        efforts.push(value);
      }
      if (item.default === true && value) {
        defaultEffort = value;
      }
    }
  }
  return { efforts: sortReasoningEfforts(efforts), defaultEffort };
}

function normalizeModel(raw: GrokModelInfoWire): NormalizedGrokModel {
  const meta = raw._meta;
  const candidateWindows = [
    ...(typeof raw.contextWindow === "number" && raw.contextWindow > 0 ? [raw.contextWindow] : []),
    ...(typeof meta?.totalContextTokens === "number" && meta.totalContextTokens > 0 ? [meta.totalContextTokens] : []),
    ...(typeof meta?.contextWindow === "number" && meta.contextWindow > 0 ? [meta.contextWindow] : []),
    ...(Array.isArray(raw.contextWindows) ? raw.contextWindows.filter((v) => typeof v === "number" && v > 0) : []),
    ...(Array.isArray(meta?.contextWindows) ? meta.contextWindows.filter((v) => typeof v === "number" && v > 0) : []),
  ];
  const contextWindow = candidateWindows.length > 0 ? Math.max(...candidateWindows) : undefined;

  const fromTop = extractReasoningEfforts(raw.reasoningEfforts);
  const fromMeta = extractReasoningEfforts(meta?.reasoningEfforts);
  const reasoningEfforts = fromMeta.efforts.length > 0 ? fromMeta.efforts : fromTop.efforts;
  const defaultReasoningEffort = raw.defaultReasoningEffort
    ?? meta?.defaultReasoningEffort
    ?? meta?.reasoningEffort
    ?? fromMeta.defaultEffort
    ?? fromTop.defaultEffort;
  const maxOutputTokens = typeof raw.maxOutputTokens === "number" && raw.maxOutputTokens > 0
    ? raw.maxOutputTokens
    : typeof meta?.maxOutputTokens === "number" && meta.maxOutputTokens > 0
      ? meta.maxOutputTokens
      : undefined;

  return {
    id: raw.modelId,
    name: raw.name?.trim() || raw.modelId,
    ...(raw.description ? { description: raw.description } : {}),
    reasoningEfforts,
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  };
}

export class GrokModelCatalog {
  private models: NormalizedGrokModel[] = [];
  private defaultModelId?: string;

  constructor(initialState?: GrokModelStateWire) {
    if (initialState) this.updateFromModelState(initialState);
  }

  updateFromModelState(state: GrokModelStateWire | undefined): void {
    if (!state) return;
    if (typeof state.currentModelId === "string" && state.currentModelId.trim().length > 0) {
      this.defaultModelId = state.currentModelId.trim();
    }
    if (Array.isArray(state.availableModels) && state.availableModels.length > 0) {
      const seen = new Set<string>();
      const next: NormalizedGrokModel[] = [];
      for (const raw of state.availableModels) {
        if (!raw || typeof raw.modelId !== "string" || !raw.modelId.trim() || seen.has(raw.modelId)) continue;
        seen.add(raw.modelId);
        next.push(normalizeModel(raw));
      }
      if (next.length > 0) this.models = next;
    }
  }

  updateFromConfigOptions(options: readonly GrokConfigOptionWire[] | undefined): void {
    if (!Array.isArray(options) || options.length === 0) return;
    const modelOption = options.find((opt) => opt.id === "model" || opt.category === "model");
    const effortOption = options.find((opt) => opt.id === "reasoning_effort" || opt.category === "thought_level");
    const efforts = sortReasoningEfforts(
      Array.from(new Set(
        effortOption?.options
          ?.map((opt: { value: string }) => opt.value.trim())
          .filter((value: string): value is string => value.length > 0) ?? [],
      )),
    );

    if (modelOption?.currentValue && !this.defaultModelId) {
      this.defaultModelId = modelOption.currentValue;
    }
    if (this.models.length === 0 && modelOption?.options?.length) {
      this.models = modelOption.options.map((opt: { value: string; name?: string; description?: string }) => ({
        id: opt.value,
        name: opt.name?.trim() || opt.value,
        ...(opt.description ? { description: opt.description } : {}),
        reasoningEfforts: efforts,
      }));
    } else if (efforts.length > 0) {
      for (const model of this.models) {
        if (model.reasoningEfforts.length === 0) {
          model.reasoningEfforts = [...efforts];
        }
      }
    }
  }

  getDefaultModelId(): string | undefined {
    return this.defaultModelId ?? this.models[0]?.id;
  }

  getModels(): ModelInfo[] {
    return this.models.map((model) => ({
      providerID: "grok",
      providerName: "Grok",
      modelID: model.id,
      modelName: model.name,
      connected: true,
      ...(model.reasoningEfforts.length > 0 ? { variants: ["", ...model.reasoningEfforts] } : {}),
    }));
  }

  getModelVariants(modelId: string): string[] {
    const model = this.models.find((entry) => entry.id === modelId);
    if (!model) {
      throw new HarnessError("harness_invalid_model_option", `Unknown Grok model: ${modelId}`);
    }
    return ["", ...model.reasoningEfforts];
  }

  requireModel(modelId: string, reasoningEffort?: string): NormalizedGrokModel {
    const model = this.models.find((entry) => entry.id === modelId);
    if (!model) {
      throw new HarnessError("harness_invalid_model_option", `Unknown Grok model: ${modelId}`);
    }
    if (
      reasoningEffort !== undefined
      && reasoningEffort !== ""
      && model.reasoningEfforts.length > 0
      && !model.reasoningEfforts.includes(reasoningEffort)
    ) {
      throw new HarnessError(
        "harness_invalid_model_option",
        `Reasoning effort '${reasoningEffort}' is not supported by ${modelId}.`,
      );
    }
    return model;
  }

  buildConfigOptions(
    activeModelId: string | undefined,
    activeEffort: string | undefined,
    wireOptions?: readonly GrokConfigOptionWire[],
  ): ConfigOption[] {
    if (wireOptions?.length) {
      this.updateFromConfigOptions(wireOptions);
    }
    const resolvedModelId = activeModelId ?? this.getDefaultModelId() ?? "";
    const activeModel = this.models.find((entry) => entry.id === resolvedModelId);
    const options: ConfigOption[] = [];

    if (this.models.length > 0) {
      options.push({
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: resolvedModelId,
        options: this.models.map((entry) => ({
          value: entry.id,
          name: entry.name,
          ...(entry.description ? { description: entry.description } : {}),
        })),
      });
    }

    const efforts = activeModel?.reasoningEfforts ?? [];
    if (efforts.length > 0) {
      const wireEffort = wireOptions?.find((opt) => opt.id === "reasoning_effort" || opt.category === "thought_level")?.currentValue;
      const currentEffort = activeEffort ?? wireEffort ?? activeModel?.defaultReasoningEffort ?? "";
      options.push({
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select",
        currentValue: currentEffort,
        options: [
          { value: "", name: "Default" },
          ...efforts.map((effort) => ({
            value: effort,
            name: formatEffortLabel(effort),
          })),
        ],
      });
    }

    return options;
  }
}
