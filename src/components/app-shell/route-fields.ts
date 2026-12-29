import type { WebAppRoute } from "@pablozaiden/webapp/web";

export function getRouteString(route: WebAppRoute, key: string): string | undefined {
  const value = route[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function automationContextFields({ workspaceId, contextChatId, branch, repository }: WebAppRoute) {
  return {
    ...(workspaceId && { workspaceId }),
    ...(contextChatId && { contextChatId }),
    ...(branch && { branch }),
    ...(repository && { repository }),
  };
}

export function automationBackRoute(route: WebAppRoute): WebAppRoute | undefined {
  const { automationId, runId, step } = route;
  if (!automationId) return;
  return {
    view: runId ? "automation-run" : "automation", automationId, ...automationContextFields(route),
    ...(runId && { runId }), ...(step && { step }),
  };
}

export function getProvisioningReturnRoute(route: WebAppRoute): WebAppRoute {
  const returnView = getRouteString(route, "returnView");
  const returnId = getRouteString(route, "returnId");
  if (returnView === "workspace" && returnId) {
    return { view: "workspace", workspaceId: returnId };
  }
  if (returnView === "workspace-settings" && returnId) {
    return { view: "workspace-settings", workspaceId: returnId };
  }
  const returnKind = getRouteString(route, "returnKind");
  if (
    returnView === "execution-host"
    && returnId
    && (returnKind === "local" || returnKind === "mesh")
  ) {
    return { view: "execution-host", hostKind: returnKind, hostId: returnId };
  }
  return { view: "home" };
}
