/**
 * Native Copilot catalog and option validation without temporary conversations.
 */

import type { Model as CopilotModel } from "@microsoft/copilot-sdk";
import type { ModelInfo } from "@/contracts";
import { HarnessError } from "../harness-errors";
import type { CopilotRuntime } from "./runtime";

export class CopilotModelCatalog {
  private cachedModels?: CopilotModel[];
  private inflightModels?: Promise<CopilotModel[]>;
  private requestVersion = 0;

  constructor(private readonly runtime: CopilotRuntime) {}

  private async listNativeModels(forceRefresh = false): Promise<CopilotModel[]> {
    if (!forceRefresh && this.cachedModels && this.runtime.isOpen()) {
      return this.cachedModels;
    }
    if (!forceRefresh && this.inflightModels) {
      return this.inflightModels;
    }
    const version = ++this.requestVersion;
    const request = this.runtime.client.listModels().then((models) => {
      if (this.runtime.isOpen() && version === this.requestVersion) {
        this.cachedModels = models;
      }
      return models;
    }).finally(() => {
      if (this.inflightModels === request) {
        this.inflightModels = undefined;
      }
    });
    this.inflightModels = request;
    return request;
  }

  async getModels(forceRefresh = false): Promise<ModelInfo[]> {
    const models = await this.listNativeModels(forceRefresh);
    return models.map((model) => ({
      providerID: "copilot",
      providerName: "GitHub Copilot",
      modelID: model.id,
      modelName: model.name,
      connected: this.runtime.isOpen() && (!model.policy || model.policy.state === "enabled"),
      variants: model.supportedReasoningEfforts ? ["", ...model.supportedReasoningEfforts] : [],
    }));
  }

  async requireModel(
    modelID: string,
    variant?: string,
    options?: { forceRefresh?: boolean },
  ): Promise<{
    model: CopilotModel;
    reasoningEffort?: NonNullable<CopilotModel["supportedReasoningEfforts"]>[number];
  }> {
    const forceRefresh = options?.forceRefresh === true;
    const usedCache = !forceRefresh && Boolean(this.cachedModels && this.runtime.isOpen());
    let models = await this.listNativeModels(forceRefresh);
    let model = models.find((entry) => entry.id === modelID);
    const missingModel = !model || (model.policy && model.policy.state !== "enabled");
    const missingVariant = Boolean(
      variant && model && !model.supportedReasoningEfforts?.some((effort) => effort === variant),
    );
    if (usedCache && (missingModel || missingVariant)) {
      models = await this.listNativeModels(true);
      model = models.find((entry) => entry.id === modelID);
    }
    if (!model || (model.policy && model.policy.state !== "enabled")) {
      throw new HarnessError("harness_model_not_available", "The selected Copilot model is unavailable.", {
        details: { modelID },
      });
    }
    if (!variant) return { model };
    const reasoningEffort = model.supportedReasoningEfforts?.find((effort) => effort === variant);
    if (!reasoningEffort) {
      throw new HarnessError("harness_invalid_model_option", "The selected Copilot reasoning effort is unavailable.", {
        details: { modelID, variant },
      });
    }
    return { model, reasoningEffort };
  }
}
