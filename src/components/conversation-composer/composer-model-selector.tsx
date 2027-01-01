import { memo, useEffect, useRef, useState } from "react";
import { log, Modal } from "@pablozaiden/webapp/web";
import type { ModelInfo } from "@/contracts";
import type { HarnessAdapter } from "@/shared";
import {
  discoverModelVariants,
  getBaseModelDisplayName,
  groupModelsByProvider,
  makeBaseModelKey,
  makeModelKey,
  parseModelKey,
  resolveModelVariantForSwitch,
} from "../ModelSelector";
import { Button, SlidersIcon } from "../common";
import { ActionIcon } from "../common/Icons";
import { ActivitySpinner } from "../log-viewer/activity-spinner";

interface ComposerModelSelectorProps {
  workspaceId?: string;
  adapter?: HarnessAdapter;
  currentModelKey: string;
  value: string;
  onChange: (value: string) => void;
  models: ModelInfo[];
  discoveredVariants: Record<string, string[]>;
  onDiscoveredVariants: (baseKey: string, variants: string[]) => void;
  loading: boolean;
  disabled: boolean;
  showCurrentModelOption?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

export const ComposerModelSelector = memo(function ComposerModelSelector({
  workspaceId,
  adapter,
  currentModelKey,
  value,
  onChange,
  models,
  discoveredVariants,
  onDiscoveredVariants,
  loading,
  disabled,
  showCurrentModelOption = true,
  error = null,
  onRetry,
}: ComposerModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const locked = disabled || loading;
  const selected = value || currentModelKey;
  const selectedParsed = parseModelKey(selected);
  const currentParsed = showCurrentModelOption ? parseModelKey(currentModelKey) : null;
  const selectedBaseKey = selectedParsed
    ? makeBaseModelKey(selectedParsed.providerID, selectedParsed.modelID)
    : "";
  const currentBaseKey = currentParsed
    ? makeBaseModelKey(currentParsed.providerID, currentParsed.modelID)
    : "";
  const label = !selected && loading
    ? "Loading…"
    : !selected && !showCurrentModelOption && models.length === 0
      ? "No models"
      : getBaseModelDisplayName(models, selected);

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

  async function choose(model: ModelInfo) {
    request.current?.abort();
    setFailed(null);
    const baseKey = makeBaseModelKey(model.providerID, model.modelID);
    let knownVariants = discoveredVariants[baseKey] ?? model.variants;

    if (workspaceId && !knownVariants?.length) {
      const controller = new AbortController();
      request.current = controller;
      setPending(baseKey);
      try {
        const result = await discoverModelVariants(workspaceId, model.modelID, controller.signal, adapter);
        if (controller.signal.aborted) return;
        knownVariants = result.variants?.length ? result.variants : [""];
        onDiscoveredVariants(baseKey, knownVariants);
      } catch (error) {
        if (!controller.signal.aborted) {
          log.warn("Failed to load model variants", { error: String(error) });
          setFailed(baseKey);
        }
        return;
      } finally {
        if (!controller.signal.aborted) setPending(null);
      }
    }

    const nextVariant = resolveModelVariantForSwitch(
      { variants: knownVariants },
      selectedParsed?.variant ?? "",
    );
    const nextKey = makeModelKey(model.providerID, model.modelID, nextVariant);
    onChange(showCurrentModelOption && nextKey === currentModelKey ? "" : nextKey);
    close();
  }

  function chooseCurrentBaseModel() {
    if (!currentParsed) {
      onChange("");
      close();
      return;
    }
    const currentEntry = models.find(
      (entry) => entry.providerID === currentParsed.providerID && entry.modelID === currentParsed.modelID,
    );
    const knownVariants = discoveredVariants[currentBaseKey] ?? currentEntry?.variants;
    if (!currentEntry || !knownVariants?.length) {
      onChange("");
      close();
      return;
    }
    const nextVariant = resolveModelVariantForSwitch(
      { variants: knownVariants },
      selectedParsed?.variant ?? currentParsed.variant,
    );
    const nextKey = makeModelKey(currentParsed.providerID, currentParsed.modelID, nextVariant);
    onChange(nextKey === currentModelKey ? "" : nextKey);
    close();
  }

  const { modelsByProvider, connectedProviders, disconnectedProviders } = groupModelsByProvider(models);
  return (
    <>
      <button type="button" className="clanky-composer-model" aria-label={`Model: ${label}`} title={label}
        aria-haspopup="dialog" disabled={disabled} onClick={() => setOpen(true)}>
        <SlidersIcon size="h-[18px] w-[18px]" className="clanky-composer-model-icon" />
        <span className="clanky-composer-model-label">{label}</span>
        <ActionIcon name="down" size="size-[15px]" className="clanky-composer-model-chevron" />
      </button>
      <Modal isOpen={open} onClose={close} title="Model" className="clanky-chat-sheet">
        <div className="clanky-composer-choices">
          {showCurrentModelOption ? (
            <button type="button" aria-pressed={selectedBaseKey === currentBaseKey} disabled={locked}
              onClick={chooseCurrentBaseModel}>
              <SlidersIcon size="h-5 w-5" />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {getBaseModelDisplayName(models, currentModelKey)}
                <small>Current model</small>
              </span>
            </button>
          ) : null}
          {loading ? <p role="status">Loading models…</p> : models.length === 0 ? (
            <p role={error ? "alert" : "status"} className={error ? "text-sm text-[var(--wapp-danger)]" : undefined}>
              {error || "No models available"}
            </p>
          ) : [...connectedProviders, ...disconnectedProviders].map((provider) => {
            const entries = (modelsByProvider[provider] ?? []).filter(
              (model) => !showCurrentModelOption
                || makeBaseModelKey(model.providerID, model.modelID) !== currentBaseKey,
            );
            if (!entries.length) return null;
            return (
              <fieldset key={provider} className="mt-4 min-w-0">
                <legend className="mb-1 text-sm text-[var(--wapp-muted)]">
                  {provider}{disconnectedProviders.includes(provider) && " (not connected)"}
                </legend>
                {entries.map((entry) => {
                  const baseKey = makeBaseModelKey(entry.providerID, entry.modelID);
                  const isSelected = baseKey === selectedBaseKey;
                  return (
                    <button key={baseKey} type="button" aria-pressed={isSelected}
                      disabled={locked || !entry.connected || pending === baseKey}
                      aria-busy={pending === baseKey || undefined}
                      onClick={() => void choose(entry)}>
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        {entry.modelName}
                        {failed === baseKey && <small role="alert">Could not load variants. Try again.</small>}
                      </span>
                      {pending === baseKey ? <ActivitySpinner label="Loading variants" /> : isSelected && (
                        <ActionIcon name="check" size="size-5" />
                      )}
                    </button>
                  );
                })}
              </fieldset>
            );
          })}
        </div>
        {!loading && onRetry && (Boolean(error) || !models.some((entry) => entry.connected)) ? (
          <div className="mt-3">
            <Button type="button" size="sm" disabled={disabled} onClick={onRetry}>
              Retry
            </Button>
          </div>
        ) : null}
      </Modal>
    </>
  );
});
