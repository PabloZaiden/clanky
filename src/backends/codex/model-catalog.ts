/**
 * Native catalog pagination and reasoning-effort validation.
 */

import type { ModelInfo } from "@/contracts";
import type { ReasoningEffort } from "./generated/ReasoningEffort";
import type { Model } from "./generated/v2/Model";
import type { CodexRpcSession } from "./rpc-session";
import { HarnessError } from "../harness-errors";

export class CodexModelCatalog {
  private cachedModels?: Model[];
  private inflightModels?: Promise<Model[]>;
  private requestVersion = 0;

  constructor(private readonly rpc: CodexRpcSession) {}

  async list(forceRefresh = false): Promise<Model[]> {
    if (!forceRefresh && this.cachedModels && this.rpc.isOpen()) {
      return this.cachedModels;
    }
    if (!forceRefresh && this.inflightModels) {
      return this.inflightModels;
    }
    const version = ++this.requestVersion;
    const request = (async () => {
      const models: Model[] = [];
      let cursor: string | null | undefined;
      for (let page = 0; page < 100; page += 1) {
        const result = await this.rpc.request("model/list", { cursor, limit: 50, includeHidden: false });
        models.push(...result.data);
        if (!result.nextCursor) {
          if (this.rpc.isOpen() && version === this.requestVersion) {
            this.cachedModels = models;
          }
          return models;
        }
        cursor = result.nextCursor;
      }
      throw new HarnessError("harness_request_failed", "The native model catalog exceeded its pagination limit.");
    })().finally(() => {
      if (this.inflightModels === request) {
        this.inflightModels = undefined;
      }
    });
    this.inflightModels = request;
    return request;
  }

  hasCachedModels(): boolean {
    return Boolean(this.cachedModels && this.rpc.isOpen());
  }

  async getModels(forceRefresh = false): Promise<ModelInfo[]> {
    return (await this.list(forceRefresh)).map((model) => ({
      providerID: "codex",
      providerName: "Codex",
      modelID: model.model,
      modelName: model.displayName,
      connected: true,
      variants: ["", ...model.supportedReasoningEfforts.map((option) => option.reasoningEffort)],
    }));
  }

  async requireModel(
    modelID: string,
    variant?: string,
    options?: { forceRefresh?: boolean },
  ): Promise<{ model: Model; effort?: ReasoningEffort }> {
    const forceRefresh = options?.forceRefresh === true;
    const usedCache = !forceRefresh && this.hasCachedModels();
    let models = await this.list(forceRefresh);
    let model = models.find((entry) => entry.model === modelID);
    const missingEffort = Boolean(
      variant && model && !model.supportedReasoningEfforts.some((option) => option.reasoningEffort === variant),
    );
    if (usedCache && (!model || missingEffort)) {
      models = await this.list(true);
      model = models.find((entry) => entry.model === modelID);
    }
    if (!model) throw new HarnessError("harness_model_not_available", "The native Codex model is unavailable.");
    const effort = variant ? model.supportedReasoningEfforts.find((entry) => entry.reasoningEffort === variant)?.reasoningEffort : undefined;
    if (variant && !effort) throw new HarnessError("harness_invalid_model_option", "The native Codex effort is unavailable.");
    return { model, effort };
  }
}
