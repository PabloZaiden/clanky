/**
 * Executes one-shot commands on the host selected by a workspace.
 */

import type { WorkspaceExecRequest, WorkspaceExecResponse } from "@/contracts";
import { backendManager } from "./backend-manager";
import { executeCommand } from "./command-execution-service";
import { DomainError } from "../domain/domain-error";
import { executionHostService } from "./execution-host-service";
import { workspaceManager } from "./workspace-manager";

export class WorkspaceCommandService {
  async execute(
    workspaceId: string,
    request: WorkspaceExecRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceExecResponse> {
    const workspace = await workspaceManager.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DomainError("workspace_not_found", "Workspace not found", {
        details: { workspaceId },
      });
    }

    await executionHostService.requireBindingCapability(
      workspace.executionHostBinding,
      "commandExecution",
    );
    const executor = await backendManager.getCommandExecutorAsync(
      workspace.id,
      workspace.directory,
    );
    return {
      workspaceId: workspace.id,
      ...await executeCommand(executor, workspace.directory, request, signal, {
        cwdInvalid: "workspace_exec_cwd_invalid",
        cwdNotFound: "workspace_exec_cwd_not_found",
        outputLimitExceeded: "workspace_exec_output_limit_exceeded",
        targetLabel: "workspace",
      }),
    };
  }
}

export const workspaceCommandService = new WorkspaceCommandService();
