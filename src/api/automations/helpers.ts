import type { ModelConfig } from "@/shared/model";
import { createLogger } from "@pablozaiden/webapp/server";
import { isModelEnabled } from "../../core/model-discovery";
import { domainErrorResponse, errorResponse, requireWorkspace } from "../helpers";

const log = createLogger("api:automations");

export function automationWriteErrorResponse(
  error: unknown,
  target: { workspaceId: string } | { automationId: string },
  failure: { error: string; message: string; rejected: string },
): Response {
  const response = domainErrorResponse(error, {
    policy: "automations",
    fallback: { error: failure.error, message: failure.message, status: 500 },
  });
  const fields = { ...target, error: String(error) };
  if (response.status >= 500) {
    log.error(failure.message, fields);
  } else {
    log.warn(failure.rejected, fields);
  }
  return response;
}

/**
 * Validate that a workspace exists and exposes the requested model.
 *
 * The route modules own request parsing and response decisions; this helper
 * only centralizes the repeated workspace/model boundary check.
 */
export async function validateAutomationModel(
  workspaceId: string,
  model: ModelConfig,
): Promise<Response | null> {
  const workspace = await requireWorkspace(workspaceId);
  if (workspace instanceof Response) {
    return workspace;
  }

  const modelValidation = await isModelEnabled(
    workspace.id,
    model.providerID,
    model.modelID,
  );
  if (!modelValidation.enabled) {
    return errorResponse(
      modelValidation.errorCode ?? "model_not_enabled",
      modelValidation.error ?? "The selected model is not available",
    );
  }
  return null;
}
