import { CheckboxField, FormSection, SettingsFieldRow, TextAreaField } from "@pablozaiden/webapp/web";
import {
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE,
} from "@/shared/agent-instructions";
import type { WorkspaceSettingsDraft } from "./use-workspace-settings-draft";

export function InstructionsSettingsSection({ draft, onChange, formId }: {
  draft: WorkspaceSettingsDraft;
  onChange: (change: Partial<WorkspaceSettingsDraft>) => void;
  formId: string;
}) {
  const tooLong = draft.agentInstructions.length > AGENT_INSTRUCTIONS_MAX_LENGTH;
  return (
    <FormSection title="Instructions">
      <SettingsFieldRow
        settingId="ws-include-user-instructions"
        title="Include user instructions"
        labelFor={`${formId}-include-user-instructions`}
        content={
          <CheckboxField
            id={`${formId}-include-user-instructions`}
            label=""
            aria-label="Include user instructions"
            checked={draft.includeUserInstructions}
            onChange={(event) => onChange({ includeUserInstructions: event.currentTarget.checked })}
          />
        }
      />
      <SettingsFieldRow
        settingId="ws-agent-instructions"
        title="Workspace instructions"
        labelFor={`${formId}-agent-instructions`}
        contentPlacement="below"
        content={
          <TextAreaField
            id={`${formId}-agent-instructions`}
            label=""
            aria-label="Workspace instructions"
            rows={10}
            value={draft.agentInstructions}
            maxLength={AGENT_INSTRUCTIONS_MAX_LENGTH}
            error={tooLong ? AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE : undefined}
            onChange={(event) => onChange({ agentInstructions: event.currentTarget.value })}
          />
        }
      />
    </FormSection>
  );
}
