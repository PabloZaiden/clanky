import { useEffect, useId, useState, type FormEvent } from "react";
import {
  Button,
  FormActions,
  LoadingState,
  SettingsFieldRow,
  TextAreaField,
  useToast,
  useUnsavedChanges,
} from "@pablozaiden/webapp/web";
import {
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE,
} from "@/shared/agent-instructions";
import { useAgentInstructions } from "../../hooks";
import { SettingsError } from "./settings-row-controls";

export function AgentInstructionsSettingsContent() {
  const formId = useId();
  const toast = useToast();
  const query = useAgentInstructions();
  const saved = query.data?.instructions ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const value = draft ?? saved;
  const dirty = query.data !== undefined && value !== saved;
  const tooLong = value.length > AGENT_INSTRUCTIONS_MAX_LENGTH;

  function reset(): void {
    setDraft(null);
    setSaveError(null);
  }

  useUnsavedChanges(dirty, reset);

  useEffect(() => {
    if (draft !== null && draft === saved) {
      setDraft(null);
    }
  }, [draft, saved]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!dirty || query.saving || tooLong) return;
    setSaveError(null);
    try {
      await query.save(value);
      setDraft(null);
      toast.success("Agent instructions saved.");
    } catch (error) {
      setSaveError(error instanceof Error && error.message ? error.message : "Failed to save agent instructions.");
    }
  }

  if (query.data === undefined) {
    if (query.error) {
      return (
        <div className="space-y-2">
          <SettingsError>Could not load agent instructions.</SettingsError>
          <Button type="button" onClick={() => void query.refresh()} disabled={query.loading}>Retry</Button>
        </div>
      );
    }
    return <LoadingState title="Loading agent instructions" />;
  }

  return (
    <form id={formId} onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
      <SettingsFieldRow
        settingId="user-agent-instructions"
        title="User instructions"
        labelFor="user-agent-instructions"
        contentPlacement="below"
        content={
          <TextAreaField
            id="user-agent-instructions"
            label=""
            aria-label="User instructions"
            rows={10}
            value={value}
            maxLength={AGENT_INSTRUCTIONS_MAX_LENGTH}
            disabled={query.saving}
            error={tooLong ? AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE : undefined}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              setSaveError(null);
            }}
          />
        }
      />
      {saveError ? <SettingsError>{saveError}</SettingsError> : null}
      <FormActions>
        <Button type="submit" variant="primary" loading={query.saving} disabled={!dirty || query.saving || tooLong}>
          Save
        </Button>
        <Button type="button" disabled={!dirty || query.saving} onClick={reset}>
          Cancel
        </Button>
      </FormActions>
    </form>
  );
}
