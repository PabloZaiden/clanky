import { useState } from "react";
import { Modal } from "@pablozaiden/webapp/web";
import { getOrderedPromptTemplates, PREPARE_PLAN_TEMPLATE } from "@/shared/prompt-templates";
import { usePromptTemplates } from "../hooks";
import { ActionIcon } from "./common/Icons";

interface ConversationTemplateSelectorProps {
  onPromptChange: (prompt: string) => void;
  currentPrompt: string;
  disabled: boolean;
}

export function ConversationTemplateSelector({
  onPromptChange,
  currentPrompt,
  disabled,
}: ConversationTemplateSelectorProps) {
  const [open, setOpen] = useState(false);
  const promptTemplates = usePromptTemplates();
  const templates = getOrderedPromptTemplates(promptTemplates)
    .filter((item) => item.value !== PREPARE_PLAN_TEMPLATE.id
      || (promptTemplates.loaded && promptTemplates.planningTemplateEnabled));

  return (
    <>
      <button type="button" aria-label="Templates" title="Templates" aria-haspopup="dialog"
        disabled={disabled} onClick={() => setOpen(true)}>
        <ActionIcon name="document" size="size-5" />
      </button>
      <Modal isOpen={open} onClose={() => setOpen(false)} title="Templates" className="clanky-chat-sheet">
        {promptTemplates.error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            Failed to load templates: {promptTemplates.error}
          </p>
        )}
        {promptTemplates.loading && !promptTemplates.loaded ? (
          <p role="status">Loading…</p>
        ) : templates.length === 0 ? (
          !promptTemplates.error && <p role="status">No templates available</p>
        ) : (
          <div className="clanky-composer-choices">
            {templates.map(({ value, template }) => (
              <button key={value} type="button" disabled={disabled}
                onClick={() => {
                  onPromptChange(value === PREPARE_PLAN_TEMPLATE.id && currentPrompt.length > 0
                    ? `${template.prompt}\n\n${currentPrompt}`
                    : template.prompt);
                  setOpen(false);
                }}>
                <ActionIcon name="document" size="size-5" />
                <span>
                  {template.name}
                  <small>{template.description || template.prompt}</small>
                </span>
              </button>
            ))}
          </div>
        )}
      </Modal>
    </>
  );
}
