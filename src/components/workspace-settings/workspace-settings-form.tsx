/**
 * Categorized workspace settings with one guarded, explicitly saved draft.
 */

import { useEffect, useMemo, useRef, useState, type FormEvent, type InvalidEvent } from "react";
import {
  CodeValue, ErrorState, FormSection, SettingsFieldRow, SettingsLayout,
  useHeaderActions, type SettingsCategory, type SettingsSearchItem,
} from "@pablozaiden/webapp/web";
import { ServerSettingsForm } from "../server-settings-form";
import { ProviderBinariesPanel } from "../provider-binaries";
import { WorkspaceMcpSection } from "../workspace-mcp";
import { WorkspaceSecretsSection } from "../workspace-secrets";
import {
  hasManagedWorkspaceEnvironment,
  WorkspaceEnvironmentSettingsSection,
} from "../workspace-environment";
import {
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE,
} from "@/shared/agent-instructions";
import {
  WORKSPACE_DESCRIPTION_MAX_LENGTH,
  WORKSPACE_DESCRIPTION_TOO_LONG_MESSAGE,
} from "@/shared/workspace";
import { serializeExecutionHostRef } from "@/shared/execution-host";
import { getWorkspaceAgents } from "@/shared/settings";
import { DeleteWorkspaceSection } from "./delete-workspace-section";
import { GeneralSettingsSection } from "./general-settings-section";
import { InstructionsSettingsSection } from "./instructions-settings-section";
import { useWorkspaceSettingsDraft } from "./use-workspace-settings-draft";
import { saveWorkspaceIcon } from "./workspace-icon-actions";
import type { WorkspaceSettingsFormProps } from "./types";

const CATEGORIES: SettingsCategory[] = [
  { id: "general", title: "General" },
  { id: "instructions", title: "Instructions" },
  { id: "execution", title: "Execution" },
  { id: "mcp", title: "MCP Servers" },
  { id: "secrets", title: "Secrets" },
  { id: "maintenance", title: "Maintenance" },
];

export function WorkspaceSettingsForm({
  workspace, status, executionHosts, provisioning, onNavigate,
  onSave, onWorkspaceIconChanged, onTest,
  onDeleteWorkspace,
  saving = false, testing = false, remoteOnly = false,
  formId = "workspace-settings-form", onDeleted,
}: WorkspaceSettingsFormProps) {
  const managedEnvironment = hasManagedWorkspaceEnvironment(workspace);
  const model = useWorkspaceSettingsDraft(workspace);
  const [category, setCategory] = useState("general");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [iconError, setIconError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [selectingIcon, setSelectingIcon] = useState(false);
  const busy = saving || submitting || selectingIcon;
  const invalidField = useRef<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null>(null);
  const validationFrame = useRef<number | null>(null);
  const reportingValidity = useRef(false);

  useHeaderActions({
    primary: [
      { id: "save-workspace", label: "Save", systemImage: "checkmark", form: formId, loading: busy, disabled: !model.dirty || busy },
    ],
  });

  useEffect(() => () => {
    if (validationFrame.current !== null) cancelAnimationFrame(validationFrame.current);
  }, []);

  function showInvalidField(event: InvalidEvent<HTMLFormElement>): void {
    const field = event.target;
    if (reportingValidity.current) return;
    if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement)) return;
    event.preventDefault();
    if (invalidField.current) return;
    invalidField.current = field;
    const section = field.closest<HTMLElement>("[data-workspace-settings-category]");
    if (section?.hidden) setCategory(section.dataset["workspaceSettingsCategory"]!);
    // Finish the native validation sweep before focusing its first invalid field.
    validationFrame.current = requestAnimationFrame(() => {
      validationFrame.current = null;
      invalidField.current = null;
      if (field.isConnected) {
        reportingValidity.current = true;
        try {
          field.focus();
          field.reportValidity();
        } finally {
          reportingValidity.current = false;
        }
      }
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!model.draft.name.trim()) {
      setCategory("general");
      setValidationError("Enter a workspace name.");
      return;
    }
    if (model.draft.description.trim().length > WORKSPACE_DESCRIPTION_MAX_LENGTH) {
      setCategory("general");
      setValidationError(WORKSPACE_DESCRIPTION_TOO_LONG_MESSAGE);
      return;
    }
    if (model.draft.agentInstructions.length > AGENT_INSTRUCTIONS_MAX_LENGTH) {
      setCategory("instructions");
      setValidationError(AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE);
      return;
    }
    if (model.runtimeDirty && !model.runtimeValid) {
      setCategory("execution");
      setValidationError("Select an available execution host and supported runtime.");
      return;
    }
    setValidationError(null);
    setIconError(null);
    setRefreshError(null);
    const submitted = model.draft;
    const submittedIcon = model.iconChange;
    setSubmitting(true);
    try {
      if (model.settingsDirty) {
        const descriptionChanged = submitted.description.trim() !== model.seed.description.trim();
        const success = await onSave({
          name: submitted.name.trim(),
          ...(descriptionChanged ? { description: submitted.description.trim() } : {}),
          archived: submitted.archived,
          allowClankyContext: submitted.allowClankyContext,
          autoContinueOnProviderLimit: submitted.autoContinueOnProviderLimit,
          allowWorktrees: submitted.allowWorktrees,
          isPrivate: submitted.isPrivate,
          agentInstructions: submitted.agentInstructions,
          includeUserInstructions: submitted.includeUserInstructions,
          ...(workspace.workspaceType === "multi-git" ? { repositoryBases: submitted.repositoryBases } : {}),
          ...(model.runtimeDirty ? {
            serverSettings: submitted.settings,
            ...(submitted.executionHost ? { executionHost: submitted.executionHost } : {}),
          } : {}),
        });
        if (!success) return;
        model.markSaved(submitted);
      }
      if (submittedIcon) {
        try {
          model.markIconSaved(await saveWorkspaceIcon(workspace.id, submittedIcon));
        } catch (error) {
          setCategory("general");
          setIconError(String(error));
          return;
        }
        try {
          await onWorkspaceIconChanged?.();
        } catch (error) {
          setRefreshError(`The icon was saved, but workspace views could not refresh: ${String(error)}`);
          return;
        }
      }
    } finally {
      setSubmitting(false);
    }
  }

  const searchItems = useMemo<SettingsSearchItem[]>(() => [
    { id: "ws-name", categoryId: "general", title: "Name", subtitle: "General", keywords: ["title", "rename"], targetId: "ws-name" },
    { id: "ws-description", categoryId: "general", title: "Description", subtitle: "General", keywords: ["summary", "about", "notes", "routing"], targetId: "ws-description" },
    ...(onWorkspaceIconChanged ? [{
      id: "ws-icon",
      categoryId: "general",
      title: "Icon",
      subtitle: "General",
      keywords: ["logo", "avatar", "favicon", "image", "upload", "import", "url"],
      targetId: "ws-icon",
    }] : []),
    { id: "ws-archived", categoryId: "general", title: "Archived", subtitle: "General", keywords: ["hide", "archive"], targetId: "ws-archived" },
    { id: "ws-private", categoryId: "general", title: "Private", subtitle: "General", keywords: ["privacy", "hidden"], targetId: "ws-private" },
    {
      id: "ws-clanky-access",
      categoryId: "general",
      title: "General Clanky access",
      subtitle: "General",
      keywords: ["cli", "control", "context", "tools"],
      targetId: "ws-clanky-access",
    },
    {
      id: "ws-auto-continue",
      categoryId: "general",
      title: "Auto-continue on limit",
      subtitle: "General",
      keywords: ["quota", "rate limit", "provider", "continue", "automatic", "retry"],
      targetId: "ws-auto-continue",
    },
    ...(workspace.workspaceType === "git" ? [{
      id: "ws-worktrees",
      categoryId: "general",
      title: "Worktrees",
      subtitle: "General",
      keywords: ["git", "branches", "isolation"],
      targetId: "ws-worktrees",
    }] : []),
    ...(workspace.workspaceType === "multi-git" ? [{
      id: "ws-repository-bases",
      categoryId: "general",
      title: "Default base branches",
      subtitle: "General",
      keywords: ["git", "repositories", "branches", "multi-git"],
      targetId: "ws-repository-bases",
    }] : []),
    {
      id: "ws-include-user-instructions",
      categoryId: "instructions",
      title: "Include user instructions",
      subtitle: "Instructions",
      keywords: ["instructions", "agent", "prompt", "guidance", "user", "custom"],
      targetId: "ws-include-user-instructions",
    },
    {
      id: "ws-agent-instructions",
      categoryId: "instructions",
      title: "Workspace instructions",
      subtitle: "Instructions",
      keywords: ["instructions", "agent", "prompt", "guidance", "custom", "agents.md"],
      targetId: "ws-agent-instructions",
    },
    {
      id: "ws-execution-host",
      categoryId: "execution",
      title: "Execution host",
      subtitle: "Execution",
      keywords: ["server", "worker", "mesh", "remote", "local", "host"],
      targetId: "ws-execution-host",
    },
    {
      id: "ws-adapter",
      categoryId: "execution",
      title: "Providers",
      subtitle: "Execution",
      keywords: ["runtime", "agent", "harness", "adapter", "provider", "providers", "default", "copilot", "claude", "codex", "opencode", "grok"],
      targetId: "ws-adapter",
    },
    {
      id: "ws-connection-test",
      categoryId: "execution",
      title: "Connection",
      subtitle: "Execution",
      keywords: ["test connection", "health", "verify"],
      targetId: "ws-connection-test",
    },
    {
      id: "ws-directory",
      categoryId: "execution",
      title: "Initial directory",
      subtitle: "Execution",
      keywords: ["path", "folder", "root"],
      targetId: "ws-directory",
    },
    {
      id: "ws-provider-binaries",
      categoryId: "execution",
      title: "Provider binaries",
      subtitle: "Execution",
      keywords: ["binary", "binaries", "cli", "version", "update", "upgrade", "copilot", "claude", "codex", "opencode", "grok"],
      targetId: "ws-provider-binaries",
    },
    {
      id: "ws-mcp-servers",
      categoryId: "mcp",
      title: "MCP Servers",
      keywords: ["tools", "model context protocol", "integrations", "servers"],
      targetId: "ws-mcp-servers",
    },
    {
      id: "ws-secrets",
      categoryId: "secrets",
      title: "Secrets",
      keywords: ["tokens", "keys", "credentials", "passwords", "certificates"],
      targetId: "ws-secrets",
    },
    ...(managedEnvironment ? [{
      id: "ws-environment",
      categoryId: "maintenance",
      title: "Environment",
      subtitle: "Maintenance",
      keywords: ["container", "docker", "devcontainer", "start", "stop", "restart", "rebuild", "remove"],
      targetId: "ws-environment",
    }] : []),
    ...(onDeleteWorkspace ? [{
      id: "ws-delete-workspace",
      categoryId: "maintenance",
      title: "Delete workspace",
      subtitle: "Maintenance",
      keywords: ["remove", "danger", "trash"],
      targetId: "ws-delete-workspace",
    }] : [{
      id: "ws-maintenance",
      categoryId: "maintenance",
      title: "Maintenance",
      targetId: "ws-maintenance",
    }]),
  ], [managedEnvironment, onDeleteWorkspace, onWorkspaceIconChanged, workspace.workspaceType]);

  return (
    <SettingsLayout
      categories={CATEGORIES}
      category={category}
      onCategoryChange={setCategory}
      search={{ items: searchItems, keyboardNavigation: "native" }}
    >
      {validationError ? <ErrorState title="Check workspace settings" description={validationError} /> : null}
      {iconError ? <ErrorState title="Workspace icon update failed" description={iconError} /> : null}
      {refreshError ? <ErrorState title="Workspace icon saved" description={refreshError} /> : null}
      <form id={formId} noValidate={!model.runtimeDirty}
        onSubmit={(event) => void handleSubmit(event)} onInvalidCapture={showInvalidField}>
        <fieldset disabled={busy} className="min-w-0">
          <div hidden={category !== "general"} data-workspace-settings-category="general">
            <GeneralSettingsSection workspace={workspace} draft={model.draft} onChange={model.patch}
              icon={model.icon} iconChange={model.iconChange}
              onIconLoadingChange={setSelectingIcon}
              onIconChange={onWorkspaceIconChanged ? (change) => {
                model.setIconChange(change);
                setIconError(null);
              } : undefined} formId={formId} />
          </div>
          <div hidden={category !== "instructions"} data-workspace-settings-category="instructions">
            <InstructionsSettingsSection draft={model.draft} onChange={model.patch} formId={formId} />
          </div>
          <div hidden={category !== "execution"} data-workspace-settings-category="execution">
            <FormSection title="Execution">
              <ServerSettingsForm key={model.revision}
                workspaceId={workspace.id}
                initialSettings={model.seed.settings} initialExecutionHost={model.seed.executionHost}
                onChange={model.updateRuntime} onTest={onTest} testing={testing} remoteOnly={workspace.access === "admin" ? false : remoteOnly} />
              <SettingsFieldRow settingId="ws-directory" title="Initial directory" content={<CodeValue value={workspace.directory} />} />
              {status?.error ? <ErrorState title="Connection unavailable" description={status.error} /> : null}
            </FormSection>
          </div>
        </fieldset>
      </form>
      <div hidden={category !== "execution"}>
        {category === "execution" ? (
          <ProviderBinariesPanel
            surface="section"
            settingId="ws-provider-binaries"
            disabled={busy}
            target={{
              kind: "workspace",
              workspaceId: workspace.id,
              reloadKey: `${serializeExecutionHostRef(workspace.executionHostBinding.host)}:${getWorkspaceAgents(workspace.serverSettings).map((entry) => entry.adapter).join(",")}`,
            }}
          />
        ) : null}
      </div>
      <div hidden={category !== "mcp"}>
        {category === "mcp" ? <WorkspaceMcpSection workspaceId={workspace.id} /> : null}
      </div>
      <div hidden={category !== "secrets"}>
        {category === "secrets" ? <WorkspaceSecretsSection workspaceId={workspace.id} /> : null}
      </div>
      <div hidden={category !== "maintenance"} className="space-y-6">
        {category === "maintenance" && managedEnvironment ? (
          <WorkspaceEnvironmentSettingsSection
            workspace={workspace}
            executionHosts={executionHosts}
            provisioning={provisioning}
            onNavigate={onNavigate}
            disabled={busy}
          />
        ) : null}
        <FormSection title="Maintenance" settingId="ws-maintenance">
          {onDeleteWorkspace ? <DeleteWorkspaceSection workspace={workspace} onDeleteWorkspace={onDeleteWorkspace}
            saving={busy} onDeleted={() => {
              model.reset();
              onDeleted?.();
            }} /> : null}
        </FormSection>
      </div>
    </SettingsLayout>
  );
}
