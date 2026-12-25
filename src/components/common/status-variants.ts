import {
  getChatDisplayStatus,
  type AutomationStatus,
  type ChatDisplayStatus,
  type ChatState,
  type ProvisioningJobStatus,
  type TerminalSessionStatus,
  type WorkerUpdateJobStatus,
  type WorkerUpdateStepStatus,
} from "@/shared";
import { providerLimitLabel } from "@/shared/provider-limit";
import { formatStatusLabel, type BadgeVariant } from "@pablozaiden/webapp/web";

export function getChatStatusBadgeVariant(status: ChatDisplayStatus): BadgeVariant {
  switch (status) {
    case "background":
      return "planning";
    case "starting":
    case "streaming":
    case "reconnecting":
      return "info";
    case "interrupting":
    case "waiting":
    case "blocked":
      return "warning";
    case "failed":
      return "error";
    case "stopped":
      return "stopped";
    case "done":
      return "completed";
    case "idle":
    default:
      return "success";
  }
}

export function getChatStatusLabel(state: Pick<ChatState, "status" | "harness">): string {
  if (state.status === "blocked" && state.harness?.providerLimit) {
    return providerLimitLabel(state.harness.providerLimit);
  }
  const displayStatus = getChatDisplayStatus(state);
  if (displayStatus === "background") {
    return "Background";
  }
  return formatStatusLabel(displayStatus);
}

export function getAutomationStatusBadgeVariant(status: AutomationStatus | string): BadgeVariant {
  switch (status) {
    case "enabled":
    case "completed":
      return "success";
    case "running":
    case "starting":
    case "scheduled":
      return "info";
    case "failed":
    case "error":
      return "error";
    case "paused":
    case "skipped":
    case "interrupted":
    case "cancelled":
      return "warning";
    default:
      return "default";
  }
}

export function getTerminalSessionStatusBadgeVariant(status: TerminalSessionStatus): BadgeVariant {
  switch (status) {
    case "connected":
      return "success";
    case "connecting":
      return "info";
    case "failed":
      return "error";
    case "disconnected":
      return "warning";
    case "ready":
    default:
      return "default";
  }
}

export function getTerminalSessionStatusLabel(status: TerminalSessionStatus): string {
  switch (status) {
    case "connected": return "Running";
    case "connecting": return "Starting";
    case "disconnected": return "Stopped";
    case "failed": return "Failed";
    case "ready": return "Ready";
  }
}

export function getProvisioningStatusBadgeVariant(status: ProvisioningJobStatus): BadgeVariant {
  switch (status) {
    case "cancelled": return "warning";
    default: return getWorkerUpdateStatusBadgeVariant(status);
  }
}

export function getProvisioningStatusLabel(status: ProvisioningJobStatus): string {
  switch (status) {
    case "verifying": return "Verifying recovery";
    case "cancelled": return "Cancelled";
    default: return getWorkerUpdateStatusLabel(status);
  }
}

export function getWorkerUpdateStatusBadgeVariant(status: WorkerUpdateJobStatus): BadgeVariant {
  switch (status) {
    case "pending":
    case "connecting":
    case "running":
    case "verifying":
      return "running";
    case "completed":
      return "completed";
    case "connection_failed":
    case "failed":
      return "failed";
    case "interrupted":
    case "not_started":
    case "skipped_active":
    case "unconfirmed":
      return "warning";
  }
}

export function getWorkerUpdateStatusLabel(status: WorkerUpdateJobStatus): string {
  switch (status) {
    case "pending": return "Pending";
    case "connecting": return "Connecting";
    case "running": return "Running";
    case "verifying": return "Verifying restart";
    case "completed": return "Completed";
    case "not_started": return "Not started";
    case "skipped_active": return "Skipped (active)";
    case "connection_failed": return "Could not connect";
    case "failed": return "Failed";
    case "interrupted": return "Interrupted";
    case "unconfirmed": return "Outcome unconfirmed";
  }
}

export function getWorkerUpdateStepStatusBadgeVariant(status: WorkerUpdateStepStatus): BadgeVariant {
  switch (status) {
    case "pending": return "default";
    case "succeeded": return "completed";
    case "skipped": return "warning";
    default: return getWorkerUpdateStatusBadgeVariant(status);
  }
}

export function getWorkerUpdateStepStatusLabel(status: WorkerUpdateStepStatus): string {
  switch (status) {
    case "verifying": return "Verifying";
    case "succeeded": return "Succeeded";
    case "skipped": return "Skipped";
    default: return getWorkerUpdateStatusLabel(status);
  }
}
