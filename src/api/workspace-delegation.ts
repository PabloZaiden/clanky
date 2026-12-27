/**
 * Shared reference locations declared by canonical workspace route definitions.
 */
import type { RouteDelegationMetadata } from "@/platform/server";
import type { CollaborationResourceKind } from "@/shared/collaboration-reference";

export function workspaceOperation(
  resource: CollaborationResourceKind,
  options: { parameterResource?: CollaborationResourceKind; collection?: boolean } = {},
): RouteDelegationMetadata {
  return {
    resource,
    action: "work",
    ...(options.collection ? { collection: true } : {}),
    bindings: [
      { source: "param", name: "id", resource: options.parameterResource ?? resource },
      { source: "query", name: "workspaceId", resource: "workspace" },
      { source: "query", name: "item", resource: "read-item" },
      { source: "body", name: "workspaceId", resource: "workspace" },
      { source: "body", name: "executionHost.workspaceId", resource: "workspace" },
      { source: "body", name: "chatId", resource: "chat" },
      { source: "body", name: "automationId", resource: "automation" },
      { source: "body", name: "restart.runId", resource: "automation-run" },
      { source: "body", name: "automationContext.runId", resource: "automation-run" },
      { source: "body", name: "source.workspaceId", resource: "workspace" },
    ],
  };
}

export function workspaceAdministrationOperation(
  resource: CollaborationResourceKind = "workspace",
  action = "workspace-admin",
): RouteDelegationMetadata {
  const operation = workspaceOperation(resource);
  return {
    ...operation,
    action,
    bindings: [
      ...operation.bindings!,
      { source: "query", name: "controllerId", resource: "workspace-controller" },
    ],
  };
}

export function workspacePresentationOperation(): RouteDelegationMetadata {
  return workspaceAdministrationOperation("workspace", "workspace-presentation");
}
