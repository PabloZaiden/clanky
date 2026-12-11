import type {
  RouteAutomationExclusionCategory,
  RouteAutomationExecutionPolicy,
  RouteAutomationMetadata,
} from "@/platform/server";

export function executionAutomation(
  policy: "read" | "write" | "confirm",
  reason: string,
  options: Omit<RouteAutomationExecutionPolicy, "policy"> = {},
): RouteAutomationMetadata {
  return {
    policy: "excluded",
    reason,
    execution: {
      policy,
      ...(options.privateResponse ? { responseFormat: "file" as const } : {}),
      ...options,
    },
  };
}

export function excludeFromAllAutomation(
  category: RouteAutomationExclusionCategory,
  reason: string,
): RouteAutomationMetadata {
  return {
    policy: "excluded",
    reason,
    execution: { policy: "excluded", category },
  };
}
