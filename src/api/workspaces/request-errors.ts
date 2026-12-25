import { createLogger } from "@pablozaiden/webapp/server";
import { isDomainError } from "@/domain/domain-error";
import { domainErrorResponse, errorResponse } from "../helpers";

export function createWorkspaceErrorMapper<IdKey extends string>(
  scope: string,
  label: string,
  statusByCode: Readonly<Record<string, number>>,
) {
  const log = createLogger(scope);
  return (
    error: unknown,
    fallbackError: string,
    fallbackMessage: string,
    context?: { workspaceId?: string; action?: string } & Partial<Record<IdKey, string>>,
  ): Response => {
    if (isDomainError(error)) {
      const status = statusByCode[error.code];
      if (status !== undefined) {
        log.warn(`${label} request failed`, {
          ...context,
          code: error.code,
          status,
          message: error.message,
        });
        return errorResponse(error.code, error.message, status);
      }
    }
    log.error(`${label} request failed unexpectedly`, {
      ...context,
      fallbackError,
      error: error instanceof Error ? error.message : String(error),
    });
    return domainErrorResponse(error, {
      policy: "workspaces",
      fallback: { error: fallbackError, message: fallbackMessage, status: 500 },
    });
  };
}
