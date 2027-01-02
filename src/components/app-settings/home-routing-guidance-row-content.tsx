import { useEffect, useState } from "react";
import { Button, FormActions, TextAreaField } from "@pablozaiden/webapp/web";
import type { QuickChatSettings } from "@/shared/preferences";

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
  const saved = settings.homeRoutingGuidance ?? "";
  const [draft, setDraft] = useState<string | null>(null);

  const value = draft ?? saved;
  const dirty = value !== saved;

  useEffect(() => {
    if (draft !== null && draft === saved) {
      setDraft(null);
    }
  }, [draft, saved]);

  async function handleSave(): Promise<void> {
    if (!dirty || saving) return;
    const savedResult = await onUpdate({
      ...settings,
      homeRoutingGuidance: value,
    });
    if (savedResult) {
      setDraft(null);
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
        disabled={disabled || saving}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      {dirty ? (
        <FormActions>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={saving}
            disabled={disabled || saving}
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
