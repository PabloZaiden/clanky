import { useState } from "react";
import { Modal } from "@pablozaiden/webapp/web";
import { getOrderedPromptTemplates, PREPARE_PLAN_TEMPLATE } from "@/shared/prompt-templates";
import { usePromptTemplates } from "../hooks";
import { ChatIcon } from "./common";

interface ConversationTemplateSelectorProps {
  selectedTemplate: string;
  onChange: (templateValue: string) => void;
  onPromptChange: (prompt: string) => void;
  currentPrompt: string;
  disabled: boolean;
}

function TemplateIcon() {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
      <path d="M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4" />
    </svg>
  );
}

export function ConversationTemplateSelector({
  selectedTemplate,
  onChange,
  onPromptChange,
  currentPrompt,
  disabled,
}: ConversationTemplateSelectorProps) {
  const [open, setOpen] = useState(false);
  const promptTemplates = usePromptTemplates();
  const templates = getOrderedPromptTemplates(promptTemplates)
    .filter((item) => item.value !== PREPARE_PLAN_TEMPLATE.id
      || (promptTemplates.loaded && promptTemplates.planningTemplateEnabled));
  const hasTemplate = templates.some((item) => item.value === selectedTemplate);

  return (
    <>
      <button type="button" aria-label="Templates" title="Templates" aria-haspopup="dialog"
        aria-pressed={hasTemplate} disabled={disabled} onClick={() => setOpen(true)}>
        <TemplateIcon />
      </button>
      <Modal isOpen={open} onClose={() => setOpen(false)} title="Templates" className="clanky-chat-sheet">
        {promptTemplates.error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            Failed to load templates: {promptTemplates.error}
          </p>
        )}
        {promptTemplates.loading && !promptTemplates.loaded && <p role="status">Loading…</p>}
        <div className="clanky-composer-templates">
          <button type="button" aria-pressed={!hasTemplate} disabled={disabled}
            onClick={() => { onChange(""); setOpen(false); }}>
            <ChatIcon size="h-5 w-5" />
            None
          </button>
          {templates.map(({ value, template }) => (
            <button key={value} type="button" aria-pressed={selectedTemplate === value} disabled={disabled}
              onClick={() => {
                onChange(value);
                onPromptChange(value === PREPARE_PLAN_TEMPLATE.id && currentPrompt.length > 0
                  ? `${template.prompt}\n\n${currentPrompt}`
                  : template.prompt);
                setOpen(false);
              }}>
              <TemplateIcon />
              <span>
                {template.name}
                <small>{template.description || template.prompt}</small>
              </span>
            </button>
          ))}
        </div>
      </Modal>
    </>
  );
}
