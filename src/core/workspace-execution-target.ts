/**
 * Single authority for resolving a workspace's canonical execution host.
 */

import type { ExecutionHostBinding, ExecutionHostRef, Workspace } from "@/shared";

export interface ResolvedWorkspaceExecutionTarget {
  kind: ExecutionHostRef["kind"];
  binding: ExecutionHostBinding;
  targetKey: string;
}

export async function resolveWorkspaceExecutionTarget(
  workspace: Pick<Workspace, "executionHostBinding">,
): Promise<ResolvedWorkspaceExecutionTarget> {
  const binding = workspace.executionHostBinding;
  return {
    kind: binding.host.kind,
    binding,
    targetKey: binding.targetKey,
  };
}
