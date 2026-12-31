import { CheckboxField, FormSection, Input, SettingsFieldRow, TextAreaField } from "@pablozaiden/webapp/web";
import type { Workspace } from "@/shared";
import {
  WORKSPACE_DESCRIPTION_MAX_LENGTH,
  WORKSPACE_DESCRIPTION_TOO_LONG_MESSAGE,
} from "@/shared/workspace";
import { WorkspaceIconSection } from "./workspace-icon-section";
import type { WorkspaceSettingsDraft } from "./use-workspace-settings-draft";
import type { WorkspaceIconChange } from "./workspace-icon-actions";
import { RepositoryBaseFields } from "../common/repository-base-fields";

export function GeneralSettingsSection({ workspace, draft, onChange, icon, iconChange, onIconChange, onIconLoadingChange, formId }: {
  workspace: Workspace;
  draft: WorkspaceSettingsDraft;
  onChange: (change: Partial<WorkspaceSettingsDraft>) => void;
  icon: Workspace["workspaceIcon"];
  iconChange: WorkspaceIconChange | null;
  onIconChange?: (change: WorkspaceIconChange | null) => void;
  onIconLoadingChange: (loading: boolean) => void;
  formId: string;
}) {
  const descriptionTooLong = draft.description.trim().length > WORKSPACE_DESCRIPTION_MAX_LENGTH;
  return (<>
    <FormSection title="General">
      <SettingsFieldRow settingId="ws-name" title="Name" labelFor={`${formId}-workspace-name`} content={
        <Input id={`${formId}-workspace-name`} fieldWidth="normal" required value={draft.name}
          onChange={(event) => onChange({ name: event.currentTarget.value })} />
      } />
      <SettingsFieldRow settingId="ws-description" title="Description" labelFor={`${formId}-workspace-description`}
        contentPlacement="below" content={
          <TextAreaField
            id={`${formId}-workspace-description`}
            label=""
            aria-label="Workspace description"
            rows={3}
            value={draft.description}
            error={descriptionTooLong ? WORKSPACE_DESCRIPTION_TOO_LONG_MESSAGE : undefined}
            onChange={(event) => onChange({ description: event.currentTarget.value })}
          />
        } />
      {onIconChange ? <WorkspaceIconSection workspace={workspace} icon={icon}
        change={iconChange} onChange={onIconChange} onLoadingChange={onIconLoadingChange} /> : null}
      <SettingsFieldRow settingId="ws-archived" title="Archived" labelFor={`${formId}-archived`}
        content={<CheckboxField id={`${formId}-archived`} label="" aria-label="Archived workspace"
          checked={draft.archived} onChange={(event) => onChange({ archived: event.currentTarget.checked })} />} />
      <SettingsFieldRow settingId="ws-private" title="Private" labelFor={`${formId}-private`}
        content={<CheckboxField id={`${formId}-private`} label="" aria-label="Private workspace"
          checked={draft.isPrivate} onChange={(event) => onChange({ isPrivate: event.currentTarget.checked })} />} />
      <SettingsFieldRow settingId="ws-clanky-access" title="General Clanky access" labelFor={`${formId}-cli-access`}
        content={<CheckboxField id={`${formId}-cli-access`} label="" aria-label="Allow general Clanky access"
          checked={draft.allowClankyContext} onChange={(event) => onChange({ allowClankyContext: event.currentTarget.checked })} />} />
      <SettingsFieldRow settingId="ws-auto-continue" title="Auto-continue on limit" labelFor={`${formId}-auto-continue`}
        content={<CheckboxField id={`${formId}-auto-continue`} label="" aria-label="Auto-continue chats on provider limit"
          checked={draft.autoContinueOnProviderLimit} onChange={(event) => onChange({ autoContinueOnProviderLimit: event.currentTarget.checked })} />} />
      {workspace.workspaceType === "git" ? (
        <SettingsFieldRow settingId="ws-worktrees" title="Worktrees" labelFor={`${formId}-worktrees`}
          content={<CheckboxField id={`${formId}-worktrees`} label="" aria-label="Allow worktrees"
            checked={draft.allowWorktrees} onChange={(event) => onChange({ allowWorktrees: event.currentTarget.checked })} />} />
      ) : null}
    </FormSection>
    {workspace.workspaceType === "multi-git" ? (
      <FormSection title="Default base branches" settingId="ws-repository-bases">
        <RepositoryBaseFields workspace={workspace} value={draft.repositoryBases}
          onChange={(repositoryBases) => onChange({ repositoryBases })} preferences />
      </FormSection>
    ) : null}
  </>);
}
