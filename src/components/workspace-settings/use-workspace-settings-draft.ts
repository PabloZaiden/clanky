import { useEffect, useState } from "react";
import { useUnsavedChanges } from "@pablozaiden/webapp/web";
import type { Workspace, ServerSettings, ExecutionHostRef } from "@/shared";
import { areServerSettingsEqual, executionHostRefsEqual } from "@/shared";
import type { WorkspaceIconChange } from "./workspace-icon-actions";
import type { RepositoryBaseSelection } from "@/shared/repository-group";

export interface WorkspaceSettingsDraft {
  name: string;
  description: string;
  archived: boolean;
  isPrivate: boolean;
  allowClankyContext: boolean;
  autoContinueOnProviderLimit: boolean;
  allowWorktrees: boolean;
  agentInstructions: string;
  includeUserInstructions: boolean;
  repositoryBases: RepositoryBaseSelection[];
  settings: ServerSettings;
  executionHost: ExecutionHostRef | null;
}

function readDraft(workspace: Workspace): WorkspaceSettingsDraft {
  return {
    name: workspace.name,
    description: workspace.description ?? "",
    archived: workspace.archived === true,
    isPrivate: workspace.isPrivate === true,
    allowClankyContext: workspace.allowClankyContext === true,
    autoContinueOnProviderLimit: workspace.autoContinueOnProviderLimit === true,
    allowWorktrees: workspace.allowWorktrees !== false,
    agentInstructions: workspace.agentInstructions ?? "",
    includeUserInstructions: workspace.includeUserInstructions === true,
    repositoryBases: workspace.repositoryBases ?? [],
    settings: workspace.serverSettings,
    executionHost: workspace.executionHostBinding.host,
  };
}

export function useWorkspaceSettingsDraft(workspace: Workspace) {
  const [baseline, setBaseline] = useState(() => readDraft(workspace));
  const [draft, setDraft] = useState(baseline);
  const [revision, setRevision] = useState(0);
  const [runtimeValid, setRuntimeValid] = useState(false);
  const [icon, setIcon] = useState(workspace.workspaceIcon);
  const [iconChange, setIconChange] = useState<WorkspaceIconChange | null>(null);
  const incoming = readDraft(workspace);
  const incomingKey = JSON.stringify(incoming);
  const runtimeDirty = !areServerSettingsEqual(draft.settings, baseline.settings)
    || (draft.executionHost && baseline.executionHost
      ? !executionHostRefsEqual(draft.executionHost, baseline.executionHost)
      : draft.executionHost !== baseline.executionHost);
  const settingsDirty = JSON.stringify(draft) !== JSON.stringify(baseline);
  const dirty = settingsDirty || iconChange !== null;

  function replace(next: WorkspaceSettingsDraft): void {
    setBaseline(next);
    setDraft(next);
    setRevision((current) => current + 1);
    setRuntimeValid(false);
  }

  function reset(): void {
    replace(incoming);
    setIconChange(null);
    releaseGuard();
  }

  const releaseGuard = useUnsavedChanges(dirty, reset);
  useEffect(() => {
    // Rebase only clean settings without discarding a pending icon change.
    if (!settingsDirty && incomingKey !== JSON.stringify(baseline)) {
      replace(incoming);
    }
  }, [incomingKey]);

  useEffect(() => {
    setIcon(workspace.workspaceIcon);
  }, [workspace.workspaceIcon]);

  function markIconSaved(savedIcon: Workspace["workspaceIcon"]): void {
    setIcon(savedIcon);
    setIconChange(null);
  }

  function markSaved(submitted: WorkspaceSettingsDraft): void {
    const clean = {
      ...submitted,
      name: submitted.name.trim(),
      description: submitted.description.trim(),
    };
    replace(clean);
    if (!iconChange) releaseGuard();
  }

  function patch(change: Partial<WorkspaceSettingsDraft>): void {
    setDraft((current) => ({ ...current, ...change }));
  }

  function updateRuntime(
    settings: ServerSettings,
    valid: boolean,
    executionHost: ExecutionHostRef | null,
  ): void {
    patch({ settings, executionHost });
    setRuntimeValid(valid);
  }

  return {
    draft, dirty, settingsDirty, runtimeDirty, seed: baseline, revision, runtimeValid, patch, updateRuntime, reset, markSaved,
    icon, iconChange, setIconChange, markIconSaved,
  };
}
