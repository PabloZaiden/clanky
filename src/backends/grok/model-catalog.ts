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

function formatEffortLabel(effort: string): string {
  if (effort === "xhigh") return "Extra high";
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

function normalizeModel(raw: GrokModelInfoWire): NormalizedGrokModel {
  const contextWindow = typeof raw.contextWindow === "number" && raw.contextWindow > 0
    ? raw.contextWindow
    : Array.isArray(raw.contextWindows) && raw.contextWindows.length > 0
      ? Math.max(...raw.contextWindows.filter((value) => typeof value === "number" && value > 0))
      : undefined;
  const reasoningEfforts = Array.isArray(raw.reasoningEfforts)
    ? raw.reasoningEfforts.filter((effort): effort is string => typeof effort === "string" && effort.length > 0)
    : [];
  return {
    id: raw.modelId,
    name: raw.name?.trim() || raw.modelId,
    ...(raw.description ? { description: raw.description } : {}),
    reasoningEfforts,
    ...(raw.defaultReasoningEffort ? { defaultReasoningEffort: raw.defaultReasoningEffort } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(typeof raw.maxOutputTokens === "number" && raw.maxOutputTokens > 0 ? { maxOutputTokens: raw.maxOutputTokens } : {}),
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
    const efforts = effortOption?.options
      ?.map((opt: { value: string }) => opt.value)
      .filter((value: string): value is string => typeof value === "string" && value.length > 0) ?? [];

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
