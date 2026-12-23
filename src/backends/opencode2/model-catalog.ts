/**
 * Waits for provider activation before querying native model/variant metadata.
 */

import type { OpenCodeClient, ModelInfo as NativeModel } from "@opencode/client";
import type { ModelInfo } from "@/contracts";
import { HarnessError } from "../harness-errors";

export class OpenCodeModelCatalog {
  private cachedModels?: NativeModel[];
  private inflightModels?: Promise<NativeModel[]>;

  constructor(private readonly dependencies: {
    client: OpenCodeClient;
    directory: string;
    ensureLocationReady: (signal?: AbortSignal) => Promise<void>;
  }) {}

  async list(forceRefresh = false): Promise<NativeModel[]> {
    if (!forceRefresh && this.cachedModels) {
      return this.cachedModels;
    }
    if (!forceRefresh && this.inflightModels) {
      return this.inflightModels;
    }
    const request = (async () => {
      const location = { directory: this.dependencies.directory };
      await this.dependencies.ensureLocationReady();
      const models = (await this.dependencies.client.model.list({ location })).data;
      this.cachedModels = models;
      return models;
    })().finally(() => {
      if (this.inflightModels === request) {
        this.inflightModels = undefined;
      }
    });
    this.inflightModels = request;
    return request;
  }
  async getModels(): Promise<ModelInfo[]> {
    return (await this.list()).map((model) => ({
      providerID: model.providerID, providerName: model.providerID,
      modelID: model.id, modelName: model.name, connected: model.enabled,
      variants: ["", ...model.variants.map((variant) => variant.id)],
    }));
  }
  async requireModel(id: string, variant?: string, providerID?: string): Promise<NativeModel> {
    const usedCache = this.cachedModels !== undefined;
    let models = await this.list();
    let model = models.find((entry) => entry.id === id && (!providerID || entry.providerID === providerID));
    const missingVariant = Boolean(variant && model && !model.variants.some((entry) => entry.id === variant));
    if (usedCache && (!model?.enabled || missingVariant)) {
      models = await this.list(true);
      model = models.find((entry) => entry.id === id && (!providerID || entry.providerID === providerID));
    }
    if (!model?.enabled) throw new HarnessError("harness_model_not_available", "The native OpenCode model is unavailable.");
    if (variant && !model.variants.some((entry) => entry.id === variant)) throw new HarnessError("harness_invalid_model_option", "The native OpenCode variant is unavailable.");
    return model;
  }
}
