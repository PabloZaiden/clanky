import type {
  ProvisioningEvent,
  ProvisioningJob,
  ProvisioningJobSnapshot,
  ProvisioningStepEvent,
  ProvisioningUpdatedEvent,
  PublicProvisioningJob,
  PublicProvisioningJobSnapshot,
  PublicServerSettings,
  PublicWorkspace,
  PublicWorkspaceSummary,
  ServerSettings,
  Workspace,
} from "@/shared";

export function parseSensitiveFlag(value: string | null | undefined): boolean {
  return value === "true";
}

export function shouldIncludeSensitiveData(req: Request): boolean {
  return parseSensitiveFlag(new URL(req.url).searchParams.get("sensitive"));
}

export function sanitizeServerSettings(settings: ServerSettings): PublicServerSettings {
  const sanitizedAgents = settings.agents?.map((entry) => ({
    adapter: entry.adapter,
    provider: entry.provider,
  }));
  return {
    agent: {
      adapter: settings.agent.adapter,
      provider: settings.agent.provider,
    },
    ...(sanitizedAgents && sanitizedAgents.length > 1 ? { agents: sanitizedAgents } : {}),
  };
}

export function sanitizeWorkspace(workspace: Workspace): PublicWorkspace {
  return {
    ...workspace,
    serverSettings: sanitizeServerSettings(workspace.serverSettings),
  };
}

export function omitWorkspaceScratchpad<T extends { scratchpad: string; agentInstructions: string }>(
  workspace: T,
): Omit<T, "scratchpad" | "agentInstructions"> {
  const { scratchpad, agentInstructions, ...summary } = workspace;
  void scratchpad;
  void agentInstructions;
  return summary;
}

export function sanitizeWorkspaceSummary(workspace: Workspace): PublicWorkspaceSummary {
  return omitWorkspaceScratchpad(sanitizeWorkspace(workspace));
}

export function sanitizeProvisioningJob(job: ProvisioningJob): PublicProvisioningJob {
  return {
    ...job,
    state: {
      ...job.state,
      ...(job.state.serverSettings
        ? { serverSettings: sanitizeServerSettings(job.state.serverSettings) }
        : {}),
    },
  };
}

export function sanitizeProvisioningSnapshot(
  snapshot: ProvisioningJobSnapshot,
): PublicProvisioningJobSnapshot {
  return {
    ...snapshot,
    job: sanitizeProvisioningJob(snapshot.job),
    ...(snapshot.workspace ? { workspace: sanitizeWorkspace(snapshot.workspace) } : {}),
  };
}

export function sanitizeProvisioningEvent(
  event: ProvisioningStepEvent | ProvisioningUpdatedEvent,
): ProvisioningStepEvent | ProvisioningUpdatedEvent;
export function sanitizeProvisioningEvent(event: ProvisioningEvent): ProvisioningEvent;
export function sanitizeProvisioningEvent(event: ProvisioningEvent): ProvisioningEvent {
  switch (event.type) {
    case "provisioning.started":
    case "provisioning.step":
    case "provisioning.updated":
    case "provisioning.completed":
    case "provisioning.failed":
    case "provisioning.cancelled":
      return {
        ...event,
        job: sanitizeProvisioningJob(event.job),
      };
    case "provisioning.dismissed":
      return event;
    case "provisioning.output":
      return event;
  }
}
