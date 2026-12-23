import { memo, useEffect, useRef, useState } from "react";
import { log, Modal } from "@pablozaiden/webapp/web";
import type { ModelInfo } from "@/contracts";
import {
  discoverModelVariants, getModelDisplayName, getModelOptions, groupModelsByProvider, makeModelKey,
} from "../ModelSelector";
import { SlidersIcon } from "../common";
import { ActivitySpinner } from "../log-viewer/activity-spinner";

interface ComposerModelSelectorProps {
  workspaceId?: string;
  currentModelKey: string;
  value: string;
  onChange: (value: string) => void;
  models: ModelInfo[];
  loading: boolean;
  disabled: boolean;
  active: boolean;
}

export const ComposerModelSelector = memo(function ComposerModelSelector({
  workspaceId, currentModelKey, value, onChange, models, loading, disabled, active,
}: ComposerModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const [variants, setVariants] = useState<Record<string, string[]>>({});
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const locked = disabled || active || loading;
  const selected = value || currentModelKey;
  const label = getModelDisplayName(models, selected);

  useEffect(() => {
    if (locked) setPending(null);
    return () => request.current?.abort();
  }, [locked]);

  function close() {
    request.current?.abort();
    setPending(null);
    setFailed(null);
    setOpen(false);
  }

  async function choose(model: ModelInfo, key: string) {
    request.current?.abort();
    setFailed(null);
    if (workspaceId && !model.variants?.length) {
      const controller = new AbortController();
      request.current = controller;
      setPending(key);
      try {
        const result = await discoverModelVariants(workspaceId, model.modelID, controller.signal);
        if (controller.signal.aborted) return;
        const choices = result.variants?.length ? result.variants : [""];
        setVariants((current) => ({ ...current, [key]: choices }));
        if (choices.length > 1) return;
        key = makeModelKey(model.providerID, model.modelID, choices[0]);
      } catch (error) {
        if (!controller.signal.aborted) {
          log.warn("Failed to load model variants", { error: String(error) });
          setFailed(key);
        }
        return;
      } finally {
        if (!controller.signal.aborted) setPending(null);
      }
    }
    onChange(key === currentModelKey ? "" : key);
    close();
  }

  const { modelsByProvider, connectedProviders, disconnectedProviders } = groupModelsByProvider(models);
  return (
    <>
      <button type="button" className="clanky-composer-model" aria-label="Model" title={label}
        aria-haspopup="dialog" disabled={disabled} onClick={() => setOpen(true)}>
        <span>{label}</span>
        <svg width="15" height="15" aria-hidden="true" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      <Modal isOpen={open} onClose={close} title="Model" className="clanky-chat-sheet">
        <div className="clanky-composer-choices">
          <button type="button" aria-pressed={!value} disabled={locked}
            onClick={() => { onChange(""); close(); }}>
            <SlidersIcon size="h-5 w-5" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {getModelDisplayName(models, currentModelKey)}
              <small>Current model</small>
            </span>
          </button>
          {loading ? <p role="status">Loading models…</p> : models.length === 0 ? (
            <p role="status">No models available</p>
          ) : [...connectedProviders, ...disconnectedProviders].map((provider) => {
            const options = modelsByProvider[provider]?.flatMap((model) => {
              const discovered = variants[makeModelKey(model.providerID, model.modelID)];
              const entry = discovered ? { ...model, variants: discovered } : model;
              return getModelOptions(entry).filter((option) => option.value !== currentModelKey)
                .map((option) => ({ ...option, entry }));
            });
            if (!options?.length) return null;
            return (
              <fieldset key={provider} className="mt-4 min-w-0">
                <legend className="mb-1 text-sm text-[var(--wapp-muted)]">
                  {provider}{disconnectedProviders.includes(provider) && " (not connected)"}
                </legend>
                {options.map(({ value: key, label: name, entry }) => (
                  <button key={key} type="button" aria-pressed={key === selected}
                    disabled={locked || !entry.connected || pending === key}
                    aria-busy={pending === key || undefined}
                    onClick={() => void choose(entry, key)}>
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      {name}
                      {failed === key && <small role="alert">Could not load variants. Try again.</small>}
                    </span>
                    {pending === key ? <ActivitySpinner label="Loading variants" /> : key === selected && (
                      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none"
                        stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m5 12 4 4L19 6" />
                      </svg>
                    )}
                  </button>
                ))}
              </fieldset>
            );
          })}
        </div>
      </Modal>
    </>
  );
});
