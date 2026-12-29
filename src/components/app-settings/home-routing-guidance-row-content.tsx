import { useEffect, useState } from "react";
import { Button, FormActions, TextAreaField, useToast } from "@pablozaiden/webapp/web";
import {
  HOME_ROUTING_GUIDANCE_MAX_LENGTH,
  type QuickChatSettings,
} from "@/shared/preferences";

interface HomeRoutingGuidanceRowContentProps {
  settings: QuickChatSettings;
  disabled: boolean;
  saving: boolean;
  onUpdate: (settings: QuickChatSettings) => Promise<QuickChatSettings | null>;
}

export function HomeRoutingGuidanceRowContent({
  settings,
  disabled,
  saving,
  onUpdate,
}: HomeRoutingGuidanceRowContentProps) {
  const toast = useToast();
  const saved = settings.homeRoutingGuidance ?? "";
  const [draft, setDraft] = useState<string | null>(null);

  const value = draft ?? saved;
  const dirty = value !== saved;
  const tooLong = value.length > HOME_ROUTING_GUIDANCE_MAX_LENGTH;

  useEffect(() => {
    if (draft !== null && draft === saved) {
      setDraft(null);
    }
  }, [draft, saved]);

  async function handleSave(): Promise<void> {
    if (!dirty || saving || tooLong) return;
    const savedResult = await onUpdate({
      ...settings,
      homeRoutingGuidance: value,
    });
    if (savedResult) {
      setDraft(null);
      toast.success("Home routing guidance saved.");
    }
  }

  return (
    <div className="space-y-2.5">
      <TextAreaField
        id="home-routing-guidance"
        label=""
        aria-label="Home routing guidance"
        rows={5}
        value={value}
        maxLength={HOME_ROUTING_GUIDANCE_MAX_LENGTH}
        disabled={disabled || saving}
        error={tooLong ? `Guidance cannot exceed ${HOME_ROUTING_GUIDANCE_MAX_LENGTH} characters.` : undefined}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      {dirty ? (
        <FormActions>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={saving}
            disabled={disabled || saving || tooLong}
            onClick={() => void handleSave()}
          >
            Save
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={saving}
            onClick={() => setDraft(null)}
          >
            Cancel
          </Button>
        </FormActions>
      ) : null}
    </div>
  );
}
