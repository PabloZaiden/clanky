/**
 * Core workspace operations.
 *
 * This service owns workspace validation, persistence coordination, and
 * connection lifecycle side effects. API modules should only adapt its
 * domain results to HTTP responses.
 */

import {
  createWorkspace as createWorkspaceRecord,
  deleteWorkspace as deleteWorkspaceRecord,
  getWorkspace as getWorkspaceRecord,
  listWorkspaces as listWorkspaceRecords,
  updateWorkspace as updateWorkspaceRecord,
} from "../persistence/workspaces";
import {
  areServerSettingsEqual,
  getDefaultServerSettings,
  getWorkspaceAgents,
  normalizeServerSettings,
  type ServerSettings,
} from "@/shared/settings";
import {
  executionHostBindingsEqual,
  executionHostRefsEqual,
  getAgentExecutionHostCapability,
  getUnavailableGitCommandCapability,
  isPrivateMeshExecutionHostRef,
  type ExecutionHostBinding,
  type ExecutionHostDescriptor,
  type ExecutionHostRef,
  type Workspace,
  type WorkspaceType,
} from "@/shared";
import { DEFAULT_WORKSPACE_TYPE, normalizeWorkspaceDescription } from "@/shared/workspace";
import { backendManager } from "./backend-manager";
import { assertHarnessHostPolicy } from "./backend/harness-host-policy";
import { DomainError } from "../domain/domain-error";
import { resourcePrivacyEventEmitter } from "./event-emitter";
import { getAutomationEnabled } from "../persistence/automations";
import { refreshSources } from "./automation-catalog";
import { getWorkerPathsForSupervisor } from "./provisioning/worker-assets";
import { prepareWorkerRuntimeAssets } from "./provisioning/worker-runtime-assets";
import {
  deleteWorkspaceWithOptions,
  type DeleteWorkspaceOptions,
  type DeleteWorkspaceResult,
} from "./workspace-deletion";
import { createLogger } from "@pablozaiden/webapp/server";
import { countTerminalSessionsByWorkspace } from "../persistence/terminal-sessions";
import { withWorkspaceExecutionLock, withWorkspaceRuntimeLock } from "./workspace-execution-lock";
import { executionHostService } from "./execution-host-service";
import { closeCommandExecutor } from "./command-executor";
import { bindWorkspaceRepositoryBases } from "./repository-group-service";
import { workspaceWorkerEnrollmentService } from "./workspace-worker-enrollment-service";
import { initializeWorkspaceIcon } from "./workspace-icon-service";
import { meshManager } from "./mesh-manager";
import {
  getCollaborationActor,
  getWorkspaceAccessAuthority,
  requireExecutionOwnerUserId,
  requireResourceOwnerUser,
  runWithExecutionOwner,
} from "../context/user-context";
import { requireWorkspaceAccess } from "./collaboration-authority";
import { requireWorkspaceUpdateUserId } from "../persistence/ownership";
import { workspaceHasRepositoryGroups } from "../persistence/chats/crud";

const log = createLogger("core:workspace-manager");

function withEffectiveWorkspaceAccess(workspace: Workspace): Workspace {
  const authority = getWorkspaceAccessAuthority();
  return authority?.guestId && authority.workspaceId === workspace.id
    ? { ...workspace, access: authority.capabilities.includes("admin") ? "admin" : authority.capabilities.includes("work") ? "work" : "read" }
    : workspace;
}

export interface CreateWorkspaceInput {
  name: string;
  description?: string | null;
  directory: string;
  workspaceType?: WorkspaceType;
  serverSettings?: ServerSettings;
  executionHost?: ExecutionHostRef;
  workspaceWorkerEnrollmentId?: string;
  workspaceWorkerEnrollmentClaimedBy?: string;
  provisioningHost?: ExecutionHostRef;
  skipValidation?: boolean;
  archived?: boolean;
  isPrivate?: boolean;
  allowClankyContext?: boolean;
  autoContinueOnProviderLimit?: boolean;
  allowWorktrees?: boolean;
  agentInstructions?: string;
  includeUserInstructions?: boolean;
  sourceDirectory?: string;
  repoUrl?: string;
  basePath?: string;
  devcontainerSubpath?: string;
}

export type UpdateWorkspaceInput = Partial<
  Pick<Workspace, "name" | "directory" | "scratchpad" | "agentInstructions" | "includeUserInstructions" | "serverSettings" | "executionTargetRevision" | "executionHostBinding" | "isPrivate" | "archived" | "allowClankyContext" | "autoContinueOnProviderLimit" | "devcontainerSubpath" | "repositoryBases">
> & {
  description?: string | null;
  executionHost?: ExecutionHostRef;
  allowExecutionTargetChangeWithTerminals?: boolean;
  allowWorktrees?: boolean;
};

export type WorkspaceDirectoryValidation = Awaited<
  ReturnType<typeof backendManager.validateRemoteDirectory>
>;

interface NormalizedCreateWorkspaceInput {
  name: string;
  description?: string;
  directory: string;
  workspaceType: WorkspaceType;
  serverSettings: ServerSettings;
  executionHost?: ExecutionHostRef;
  workspaceWorkerEnrollmentId?: string;
  workspaceWorkerEnrollmentClaimedBy?: string;
  provisioningHost?: ExecutionHostRef;
  skipValidation: boolean;
  archived?: boolean;
  isPrivate?: boolean;
  allowClankyContext: boolean;
  autoContinueOnProviderLimit: boolean;
  allowWorktrees: boolean;
  agentInstructions: string;
  includeUserInstructions: boolean;
  sourceDirectory?: string;
  repoUrl?: string;
  basePath?: string;
  devcontainerSubpath?: string;
}

function normalizeCreateInput(input: CreateWorkspaceInput): NormalizedCreateWorkspaceInput {
  return {
    name: input.name.trim(),
    description: normalizeWorkspaceDescription(input.description),
    directory: input.directory.trim(),
    workspaceType: input.workspaceType ?? DEFAULT_WORKSPACE_TYPE,
    serverSettings: normalizeServerSettings(input.serverSettings ?? getDefaultServerSettings()),
    executionHost: input.executionHost,
    workspaceWorkerEnrollmentId: input.workspaceWorkerEnrollmentId,
    workspaceWorkerEnrollmentClaimedBy: input.workspaceWorkerEnrollmentClaimedBy,
    provisioningHost: input.provisioningHost,
    skipValidation: input.skipValidation === true,
    archived: input.archived,
    isPrivate: input.isPrivate,
    allowClankyContext: input.allowClankyContext === true,
    autoContinueOnProviderLimit: input.autoContinueOnProviderLimit === true,
    allowWorktrees: input.allowWorktrees !== false,
    agentInstructions: input.agentInstructions ?? "",
    includeUserInstructions: input.includeUserInstructions === true,
    sourceDirectory: input.sourceDirectory,
    repoUrl: input.repoUrl,
    basePath: input.basePath,
    devcontainerSubpath: input.devcontainerSubpath,
  };
}

async function resolveWorkspaceExecutionHostBinding(
  workspace: Workspace,
  ref: ExecutionHostRef,
  userId: string,
): Promise<ExecutionHostBinding> {
  if (
    isPrivateMeshExecutionHostRef(ref)
    && executionHostRefsEqual(ref, workspace.executionHostBinding.host)
  ) {
    await executionHostService.validateBinding(workspace.executionHostBinding, userId);
    return workspace.executionHostBinding;
  }
  return executionHostService.getBinding(ref, "global");
}

function getValidationFailure(
  validation: WorkspaceDirectoryValidation,
  workspaceType: WorkspaceType,
): { code: "validation_failed" | "directory_not_found" | "not_git_repo"; message: string } | null {
  if (!validation.success) {
    return {
      code: "validation_failed",
      message: `Failed to validate directory: ${validation.error ?? "Unknown validation error"}`,
    };
  }

  if (validation.directoryExists === false) {
    return {
      code: "directory_not_found",
      message: "Directory does not exist on the remote server",
    };
  }

  if (workspaceType === "git" && !validation.isGitRepo) {
    return {
      code: "not_git_repo",
      message: "Directory must be a git repository",
    };
  }
  if (workspaceType === "multi-git" && validation.isGitRepo) {
    return {
      code: "validation_failed",
      message: "A multirepository workspace must be outside a Git working tree",
    };
  }

  return null;
}

async function requireWorkspaceExecutionCapabilities(
  binding: ExecutionHostBinding,
  userId: string,
  workspaceType: WorkspaceType,
  allowWorktrees: boolean,
  serverSettings: ServerSettings,
): Promise<void> {
  const persisted = await executionHostService.requireBindingCapability(
    binding,
    "fileOperations",
    userId,
  );
  for (const agent of getWorkspaceAgents(serverSettings)) {
    await executionHostService.requireBindingCapability(
      binding,
      getAgentExecutionHostCapability(agent.adapter),
      userId,
      1,
    );
  }
  const unavailableGitCapability = workspaceType === "git"
    ? getUnavailableGitCommandCapability(
        persisted.runtime.capabilities,
        allowWorktrees ? "managedWorktrees" : "repository",
      )
    : null;
  if (unavailableGitCapability) {
    throw new DomainError(
      "execution_host_capability_unavailable",
      `The selected execution host does not provide the ${unavailableGitCapability} capability.`,
      { details: { capability: unavailableGitCapability } },
    );
  }
}

async function resolveWorkspaceExecutionBinding(
  ref: ExecutionHostRef,
  userId: string,
  workspaceType: WorkspaceType,
  allowWorktrees: boolean,
  serverSettings: ServerSettings,
): Promise<ExecutionHostBinding> {
  const descriptor = await executionHostService.requireCapability(
    ref,
    "fileOperations",
    "global",
    userId,
  );
  const binding = {
    host: descriptor.ref,
    targetKey: descriptor.targetKey,
    revision: descriptor.revision,
  };
  await requireWorkspaceExecutionCapabilities(
    binding,
    userId,
    workspaceType,
    allowWorktrees,
    serverSettings,
  );
  return binding;
}

function createWorkspaceRecordFromInput(
  input: NormalizedCreateWorkspaceInput,
  workspaceId: string,
  executionHostBinding: Workspace["executionHostBinding"],
  provisioningHostBinding?: Workspace["provisioningHostBinding"],
): Workspace {
  const now = new Date().toISOString();
  return {
    id: workspaceId,
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    directory: input.directory,
    scratchpad: "",
    agentInstructions: input.agentInstructions,
    includeUserInstructions: input.includeUserInstructions,
    workspaceType: input.workspaceType,
    allowWorktrees: input.allowWorktrees,
    executionTargetRevision: 1,
    executionHostBinding,
    ...(provisioningHostBinding ? { provisioningHostBinding } : {}),
    serverSettings: input.serverSettings,
    createdAt: now,
    updatedAt: now,
    ...(input.archived !== undefined ? { archived: input.archived } : { archived: false }),
    ...(input.isPrivate !== undefined ? { isPrivate: input.isPrivate } : {}),
    allowClankyContext: input.allowClankyContext,
    autoContinueOnProviderLimit: input.autoContinueOnProviderLimit,
    ...(input.sourceDirectory ? { sourceDirectory: input.sourceDirectory } : {}),
    ...(input.repoUrl ? { repoUrl: input.repoUrl } : {}),
    ...(input.basePath ? { basePath: input.basePath } : {}),
    ...(input.devcontainerSubpath ? { devcontainerSubpath: input.devcontainerSubpath } : {}),
  };
}

export class WorkspaceManager {
  async getWorkspace(id: string): Promise<Workspace | null> {
    const workspace = await getWorkspaceRecord(id);
    return workspace ? withEffectiveWorkspaceAccess(workspace) : null;
  }

  async requireWorkspace(id: string): Promise<Workspace> {
    const workspace = await this.getWorkspace(id);
    if (!workspace) {
      throw new DomainError("workspace_not_found", "Workspace not found", {
        details: { workspaceId: id },
      });
    }
    return workspace;
  }

  async listWorkspaces(): Promise<Workspace[]> {
    return (await listWorkspaceRecords()).map(withEffectiveWorkspaceAccess);
  }

  async validateRemoteDirectory(
    serverSettings: ServerSettings,
    executionHost: ExecutionHostRef | undefined,
    directory: string,
    bindingOverride?: ExecutionHostBinding,
  ): Promise<WorkspaceDirectoryValidation> {
    return await backendManager.validateRemoteDirectory(
      serverSettings,
      directory,
      executionHost,
      bindingOverride,
    );
  }

  async listExecutionTargets(context: {
    workspaceId?: string;
    workspaceWorkerEnrollmentId?: string;
  } = {}): Promise<ExecutionHostDescriptor[]> {
    const userId = requireExecutionOwnerUserId();
    if (getCollaborationActor()?.kind === "guest") {
      if (!context.workspaceId || context.workspaceWorkerEnrollmentId) {
        throw new DomainError("collaboration_operation_forbidden", "Only the configured workspace host is available.");
      }
      const workspace = await this.requireWorkspace(context.workspaceId);
      const host = await executionHostService.validateBinding(workspace.executionHostBinding, userId);
      return [{
        ref: host.ref, targetKey: host.targetKey, name: workspace.name,
        endpoint: null, meshRouteKind: null, meshRelayName: null, repositoriesBasePath: null, preferredModel: null,
        configurationRevision: host.revision, revision: host.revision,
        accessRequirement: { kind: "none" }, acceptRemoteExecution: true,
        platform: host.runtime.platform, capabilities: host.runtime.capabilities,
        harnessAdapters: getWorkspaceAgents(workspace.serverSettings).map((agent) => agent.adapter),
      }];
    }
    let additionalHost: ExecutionHostRef | undefined;
    if (context.workspaceId) {
      additionalHost = (await this.requireWorkspace(context.workspaceId)).executionHostBinding.host;
    }
    if (context.workspaceWorkerEnrollmentId) {
      const status = await workspaceWorkerEnrollmentService.getStatus(userId, context.workspaceWorkerEnrollmentId);
      if (status.enrollment.status === "connected") {
        additionalHost = (await workspaceWorkerEnrollmentService.getExecutionHostBinding(userId, context.workspaceWorkerEnrollmentId)).host;
      }
    }
    return await executionHostService.listHosts("global", {
      userId,
      additionalPrivateHost: additionalHost,
    });
  }

  async createWorkspace(input: CreateWorkspaceInput): Promise<Workspace> {
    const normalized = normalizeCreateInput(input);
    const userId = requireExecutionOwnerUserId();
    if (
      !normalized.executionHost
      && !normalized.workspaceWorkerEnrollmentId
    ) {
      throw new DomainError(
        "execution_target_required",
        "An execution host or dedicated worker enrollment is required.",
      );
    }
    if (
      [
        Boolean(normalized.executionHost),
        Boolean(normalized.workspaceWorkerEnrollmentId),
      ].filter(Boolean).length > 1
    ) {
      throw new DomainError(
        "execution_target_ambiguous",
        "Choose either an execution host or a dedicated worker enrollment.",
      );
    }
    log.debug("Creating workspace", {
      name: normalized.name,
      directory: normalized.directory,
      provider: normalized.serverSettings.agent.provider,
      transport: normalized.workspaceWorkerEnrollmentId
          ? "mesh-dedicated"
          : normalized.executionHost?.kind,
    });

    const enrollmentBinding = normalized.workspaceWorkerEnrollmentId
      ? await workspaceWorkerEnrollmentService.getExecutionHostBinding(
          userId,
          normalized.workspaceWorkerEnrollmentId,
        )
      : undefined;
    const registeredBinding = normalized.executionHost
      ? await resolveWorkspaceExecutionBinding(
          normalized.executionHost,
          userId,
          normalized.workspaceType,
          normalized.allowWorktrees,
          normalized.serverSettings,
        )
      : undefined;
    if (enrollmentBinding) {
      await requireWorkspaceExecutionCapabilities(
        enrollmentBinding,
        userId,
        normalized.workspaceType,
        normalized.allowWorktrees,
        normalized.serverSettings,
      );
    }
    const validationExecutionHost = registeredBinding?.host
      ?? enrollmentBinding?.host;
    for (const agent of getWorkspaceAgents(normalized.serverSettings)) {
      assertHarnessHostPolicy(agent, validationExecutionHost!.kind);
    }
    const validation = normalized.skipValidation
      ? { success: true, directoryExists: true, isGitRepo: true }
      : await this.validateRemoteDirectory(
        normalized.serverSettings,
        validationExecutionHost,
        normalized.directory,
        enrollmentBinding,
      );
    const failure = getValidationFailure(validation, normalized.workspaceType);
    if (failure) {
      throw new DomainError(failure.code, failure.message, {
        details: {
          directory: normalized.directory,
          validation,
        },
      });
    }

    let provisioningHostBinding: Workspace["provisioningHostBinding"];
    if (normalized.provisioningHost && !isPrivateMeshExecutionHostRef(normalized.provisioningHost)) {
      provisioningHostBinding = await executionHostService.getBinding(normalized.provisioningHost, "global");
    }
    const workspaceId = crypto.randomUUID();
    let executionHostBinding: Workspace["executionHostBinding"];
    let workspaceCreated = false;
    let dedicatedWorkerClaimed = false;
    try {
      if (normalized.workspaceWorkerEnrollmentId) {
        executionHostBinding = await workspaceWorkerEnrollmentService.claimForWorkspace(
          userId,
          normalized.workspaceWorkerEnrollmentId,
          workspaceId,
          normalized.workspaceWorkerEnrollmentClaimedBy,
        );
        dedicatedWorkerClaimed = true;
      } else {
        executionHostBinding = registeredBinding!;
      }
      if (!enrollmentBinding) {
        await requireWorkspaceExecutionCapabilities(
          executionHostBinding,
          userId,
          normalized.workspaceType,
          normalized.allowWorktrees,
          normalized.serverSettings,
        );
      }
      if (normalized.provisioningHost && !provisioningHostBinding) {
        provisioningHostBinding = executionHostBinding;
      }
      const workspace = createWorkspaceRecordFromInput(
        normalized,
        workspaceId,
        executionHostBinding,
        provisioningHostBinding,
      );
      await createWorkspaceRecord(workspace);
      workspaceCreated = true;
      if (normalized.workspaceWorkerEnrollmentId && dedicatedWorkerClaimed) {
        await workspaceWorkerEnrollmentService.attach(
          userId,
          normalized.workspaceWorkerEnrollmentId,
          workspaceId,
        );
      }
      try {
        const icon = await initializeWorkspaceIcon(workspace);
        if (icon) workspace.workspaceIcon = icon;
      } catch (error) {
        log.warn("Failed to initialize workspace icon", {
          workspaceId: workspace.id,
          error: String(error),
        });
      }
      log.info("Workspace created", {
        workspaceId: workspace.id,
        name: workspace.name,
        directory: workspace.directory,
      });
      return withEffectiveWorkspaceAccess(workspace);
    } catch (error) {
      if (workspaceCreated) {
        await deleteWorkspaceRecord(workspaceId);
      }
      if (normalized.workspaceWorkerEnrollmentId && dedicatedWorkerClaimed) {
        try {
          await meshManager.revokeDedicatedWorker(
            userId,
            normalized.workspaceWorkerEnrollmentId,
          );
          const status = await workspaceWorkerEnrollmentService.getStatus(
            userId,
            normalized.workspaceWorkerEnrollmentId,
          );
          if (status.enrollment.workerNodeId) {
            await meshManager.removeDedicatedWorker(
              userId,
              status.enrollment.workerNodeId,
            );
          }
        } catch (cleanupError) {
          log.error("Failed to clean up dedicated worker enrollment", {
            enrollmentId: normalized.workspaceWorkerEnrollmentId,
            error: String(cleanupError),
          });
        }
      }
      throw error;
    }
  }

  async updateWorkspace(
    id: string,
    updates: UpdateWorkspaceInput,
  ): Promise<Workspace | null> {
    requireWorkspaceUpdateUserId(id, updates);
    const update = async () => await withWorkspaceExecutionLock(id, async () => {
      return await this.updateWorkspaceUnlocked(id, updates);
    });
    return updates.serverSettings ? await withWorkspaceRuntimeLock(id, update) : await update();
  }

  private async updateWorkspaceUnlocked(
    id: string,
    updates: UpdateWorkspaceInput,
  ): Promise<Workspace | null> {
    const current = await this.getWorkspace(id);
    if (!current) {
      return null;
    }
    const userId = requireExecutionOwnerUserId();
    const nextAllowWorktrees = updates.allowWorktrees
      ?? (current.allowWorktrees !== false);

    const nameChanged = updates.name !== undefined && updates.name !== current.name;
    const nextDescription = updates.description === undefined
      ? undefined
      : normalizeWorkspaceDescription(updates.description);
    const descriptionChanged = updates.description !== undefined && nextDescription !== current.description;
    const directoryChanged = updates.directory !== undefined && updates.directory !== current.directory;
    const nextServerSettings = updates.serverSettings !== undefined
      ? normalizeServerSettings(updates.serverSettings)
      : undefined;
    const serverSettingsChanged = nextServerSettings !== undefined
      && !areServerSettingsEqual(current.serverSettings, nextServerSettings);
    const nextExecutionHostBinding = updates.executionHost === undefined
      ? current.executionHostBinding
      : await resolveWorkspaceExecutionHostBinding(current, updates.executionHost, userId);
    const executionTargetChanged = !executionHostBindingsEqual(current.executionHostBinding, nextExecutionHostBinding);
    if (executionTargetChanged) {
      if (current.workspaceType === "multi-git" && await workspaceHasRepositoryGroups(id, true)) {
        throw new DomainError(
          "workspace_repository_groups_in_use",
          "Permanently remove existing chats and automation runs before changing the execution host.",
        );
      }
      const terminalCount = await countTerminalSessionsByWorkspace(id);
      if (terminalCount > 0 && updates.allowExecutionTargetChangeWithTerminals !== true) {
        throw new DomainError(
          "workspace_execution_target_in_use",
          "Delete existing workspace terminals before changing the execution target.",
          { details: { workspaceId: id, terminalCount } },
        );
      }
      const { previewSessionManager } = await import("./preview-session-manager");
      await previewSessionManager.closeWorkspacePreviews(id);
    }
    let workspace: Workspace | null;
    let runtimeAssets: Awaited<ReturnType<typeof prepareWorkerRuntimeAssets>> | undefined;
    const effectiveServerSettings = nextServerSettings ?? current.serverSettings;
    try {
      for (const agent of getWorkspaceAgents(effectiveServerSettings)) {
        assertHarnessHostPolicy(agent, nextExecutionHostBinding.host.kind);
      }
      if (
        executionTargetChanged
        || (
          updates.allowWorktrees === true
          && current.allowWorktrees === false
        )
        || serverSettingsChanged
      ) {
        await requireWorkspaceExecutionCapabilities(
          nextExecutionHostBinding,
          userId,
          current.workspaceType,
          nextAllowWorktrees,
          effectiveServerSettings,
        );
      }
      const privateChanged = updates.isPrivate !== undefined
        && updates.isPrivate !== (current.isPrivate === true);
      const archivedChanged = updates.archived !== undefined
        && updates.archived !== (current.archived === true);
      const allowClankyContextChanged = updates.allowClankyContext !== undefined
        && updates.allowClankyContext !== (current.allowClankyContext === true);
      const autoContinueOnProviderLimitChanged = updates.autoContinueOnProviderLimit !== undefined
        && updates.autoContinueOnProviderLimit !== (current.autoContinueOnProviderLimit === true);
      const allowWorktreesChanged = updates.allowWorktrees !== undefined
        && updates.allowWorktrees !== (current.allowWorktrees !== false);

      const devcontainerSubpathChanged = updates.devcontainerSubpath !== undefined
        && updates.devcontainerSubpath !== current.devcontainerSubpath;
      const scratchpadChanged = updates.scratchpad !== undefined
        && updates.scratchpad !== current.scratchpad;
      const agentInstructionsChanged = updates.agentInstructions !== undefined
        && updates.agentInstructions !== current.agentInstructions;
      const includeUserInstructionsChanged = updates.includeUserInstructions !== undefined
        && updates.includeUserInstructions !== (current.includeUserInstructions === true);
      const repositoryBasesChanged = updates.repositoryBases !== undefined
        && JSON.stringify(updates.repositoryBases) !== JSON.stringify(current.repositoryBases ?? []);
      if (updates.repositoryBases !== undefined && current.workspaceType !== "multi-git") {
        throw new DomainError("repository_group_unavailable", "Per-repository bases require a multirepository workspace.");
      }

      if (!nameChanged && !descriptionChanged && !directoryChanged && !scratchpadChanged && !agentInstructionsChanged && !includeUserInstructionsChanged && !serverSettingsChanged && !executionTargetChanged && !privateChanged && !archivedChanged && !allowClankyContextChanged && !autoContinueOnProviderLimitChanged && !allowWorktreesChanged && !devcontainerSubpathChanged && !repositoryBasesChanged) {
        return current;
      }

      const normalizedUpdates: UpdateWorkspaceInput = {};
      if (nameChanged) {
        normalizedUpdates.name = updates.name;
      }
      if (descriptionChanged) {
        normalizedUpdates.description = nextDescription ?? null;
      }
      if (directoryChanged) {
        normalizedUpdates.directory = updates.directory;
      }
      if (scratchpadChanged) {
        normalizedUpdates.scratchpad = updates.scratchpad;
      }
      if (agentInstructionsChanged) {
        normalizedUpdates.agentInstructions = updates.agentInstructions;
      }
      if (includeUserInstructionsChanged) {
        normalizedUpdates.includeUserInstructions = updates.includeUserInstructions;
      }
      if (repositoryBasesChanged && updates.repositoryBases) {
        normalizedUpdates.repositoryBases = updates.repositoryBases;
        if (updates.repositoryBases.length > 0) {
          const directory = updates.directory ?? current.directory;
          const executor = await executionHostService.getCommandExecutor(nextExecutionHostBinding, {
            operationId: `workspace-repository-bases:${id}`,
            directory,
            provider: (updates.serverSettings ?? current.serverSettings).agent.provider,
          });
          try {
            normalizedUpdates.repositoryBases = await bindWorkspaceRepositoryBases(executor, directory, updates.repositoryBases);
          } finally {
            closeCommandExecutor(executor);
          }
        }
      }
      if (serverSettingsChanged && nextServerSettings) {
        normalizedUpdates.serverSettings = nextServerSettings;
      }
      if (executionTargetChanged) {
        normalizedUpdates.executionTargetRevision = current.executionTargetRevision + 1;
        normalizedUpdates.executionHostBinding = nextExecutionHostBinding;
      }
      if (privateChanged) {
        normalizedUpdates.isPrivate = updates.isPrivate;
      }
      if (archivedChanged) {
        normalizedUpdates.archived = updates.archived;
      }
      if (allowClankyContextChanged) {
        normalizedUpdates.allowClankyContext = updates.allowClankyContext;
      }
      if (autoContinueOnProviderLimitChanged) {
        normalizedUpdates.autoContinueOnProviderLimit = updates.autoContinueOnProviderLimit;
      }
      if (allowWorktreesChanged) {
        normalizedUpdates.allowWorktrees = updates.allowWorktrees;
      }
      if (devcontainerSubpathChanged) {
        normalizedUpdates.devcontainerSubpath = updates.devcontainerSubpath;
      }

      if (serverSettingsChanged && !executionTargetChanged && current.sourceDirectory && current.provisioningHostBinding
        && current.executionHostBinding?.host.kind === "mesh" && "scope" in current.executionHostBinding.host
        && current.executionHostBinding.host.scope === "workspace") {
        const executor = await backendManager.getCommandExecutorAsync(id, current.directory);
        const workerDirectory = (await workspaceWorkerEnrollmentService.getByWorkspace(userId, id))?.worker?.workerDirectory;
        if (!workerDirectory) throw new DomainError("workspace_runtime_assets_failed", "The managed worker directory is unavailable.");
        const paths = getWorkerPathsForSupervisor("/var/lib/clanky/supervisor.sh");
        const directory = await executor.exec("mkdir", ["-p", paths.hostRoot]);
        if (!directory.success) throw new DomainError("workspace_runtime_assets_failed", "Cannot prepare the workspace runtime directory.");
        runtimeAssets = await prepareWorkerRuntimeAssets(executor, { paths, runtime: nextServerSettings!, install: true });
      }
      workspace = await updateWorkspaceRecord(id, normalizedUpdates);
      if (!workspace) {
        await runtimeAssets?.rollback();
        return workspace;
      }
      if (privateChanged) resourcePrivacyEventEmitter.emit({ type: "resource.privacy_changed" });
    } catch (error) {
      if (runtimeAssets) {
        try { await runtimeAssets.rollback(); }
        catch (rollbackError) {
          throw new DomainError("workspace_runtime_rollback_failed", "Workspace update failed and runtime rollback failed.", {
            cause: new AggregateError([error, rollbackError]),
          });
        }
      }
      throw error;
    }

    if (workspace && (serverSettingsChanged || executionTargetChanged)) {
      await backendManager.resetWorkspaceConnection(id);
    }
    if (workspace && (serverSettingsChanged || executionTargetChanged || updates.repositoryBases || updates.allowWorktrees !== undefined)) {
      if (await getAutomationEnabled(workspace.id)) refreshSources(workspace, true);
    }
    return workspace ? withEffectiveWorkspaceAccess(workspace) : null;
  }

  async deleteWorkspace(
    id: string,
    options: DeleteWorkspaceOptions = {},
  ): Promise<DeleteWorkspaceResult> {
    if (getCollaborationActor()?.kind === "guest") {
      await requireWorkspaceAccess(id, "admin");
    }
    return await runWithExecutionOwner(requireResourceOwnerUser(id), async () => {
      const result = await deleteWorkspaceWithOptions(id, options);
      if (result.success) {
        await backendManager.resetWorkspaceConnection(id);
      }
      return result;
    });
  }

  async getWorkspaceStatus(
    id: string,
  ): Promise<Awaited<ReturnType<typeof backendManager.getWorkspaceStatus>>> {
    await this.requireWorkspace(id);
    return await backendManager.getWorkspaceStatus(id);
  }

  async testConnection(
    serverSettings: ServerSettings,
    directory: string,
    executionHost?: ExecutionHostRef,
    workspaceWorkerEnrollmentId?: string,
    bindingOverride?: ExecutionHostBinding,
  ): Promise<Awaited<ReturnType<typeof backendManager.testConnection>>> {
    try {
      const binding = bindingOverride
        ?? (workspaceWorkerEnrollmentId
          ? await workspaceWorkerEnrollmentService.getExecutionHostBinding(
              requireExecutionOwnerUserId(),
              workspaceWorkerEnrollmentId,
            )
          : undefined);
      return await backendManager.testConnection(
        serverSettings,
        directory,
        executionHost,
        binding,
      );
    } catch (error) {
      return { success: false, error: String(error) };
    }
  }

  async testWorkspaceConnection(
    workspaceId: string,
    serverSettings: ServerSettings,
    directory: string,
    executionHost?: ExecutionHostRef,
    workspaceWorkerEnrollmentId?: string,
  ): Promise<Awaited<ReturnType<typeof backendManager.testConnection>>> {
    const workspace = await this.requireWorkspace(workspaceId);
    const bindingOverride = executionHost
      && isPrivateMeshExecutionHostRef(executionHost)
      && executionHostRefsEqual(executionHost, workspace.executionHostBinding.host)
      ? workspace.executionHostBinding
      : undefined;
    return await this.testConnection(
      serverSettings,
      directory,
      executionHost,
      workspaceWorkerEnrollmentId,
      bindingOverride,
    );
  }
}

export const workspaceManager = new WorkspaceManager();
