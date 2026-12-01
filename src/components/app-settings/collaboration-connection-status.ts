import type { WorkspaceConnectionStatus } from "@/shared/collaboration";

export function isControllerUnavailable(entry: WorkspaceConnectionStatus): boolean {
  return entry.connection.status === "active"
    && (entry.transport !== "connected" || entry.realtime !== "connected"
      || entry.errorCode !== null || entry.operationErrorCode !== null);
}

export function controllerStatusPresentation(entry: WorkspaceConnectionStatus): {
  label: string;
  variant: "success" | "warning";
} {
  if (entry.connection.status === "revoked") return { label: "Access revoked", variant: "warning" };
  if (entry.errorCode === "collaboration_connection_in_use") return { label: "Open in another tab", variant: "warning" };
  if (entry.connection.status === "pending") return { label: "Pairing pending", variant: "warning" };
  return isControllerUnavailable(entry)
    ? { label: "Unavailable", variant: "warning" }
    : { label: "Connected", variant: "success" };
}
