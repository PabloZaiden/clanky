import { useEffect, useMemo, useRef, useState } from "react";
import { log, Modal } from "@pablozaiden/webapp/web";
import type { ModelInfo } from "@/contracts";
import { createAgentSettings, type HarnessAdapter } from "@/shared/settings";
import { Button, ProviderIcon, SlidersIcon } from "./common";
import { ActionIcon } from "./common/Icons";
import { ActivitySpinner } from "./log-viewer/activity-spinner";
import { ProviderAuthBanner } from "./provider-auth";
import {
  discoverModelVariants,
  getBaseModelDisplayName,
  groupModelsByProvider,
  makeBaseModelKey,
  makeModelKey,
  makeScopedBaseModelKey,
  makeScopedModelKey,
  parseModelKey,
  parseScopedModelKey,
  resolveModelVariantForSwitch,
  type ProviderModelGroup,
} from "./model-utils";
import "./chat-details/chat-sheet.css";
import "./model-selector.css";

export interface ModelAdditionalOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface ModelPickerSheetProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string;
  /** Single-provider model list (used when providerGroups is omitted). */
  models?: ModelInfo[];
  /** Multi-provider grouped model catalog. When provided, value/onSelect use scoped keys. */
  providerGroups?: readonly ProviderModelGroup[];
  workspaceId?: string;
  adapter?: HarnessAdapter;
  /** Current chat model key (single-provider mode with showCurrentModelOption). */
  currentModelKey?: string;
  showCurrentModelOption?: boolean;
  /** Extra top-level options (e.g. "No node preference" or unavailable saved model). */
  additionalOptions?: readonly ModelAdditionalOption[];
  /** Selected key: unscoped model key in single-provider mode, scoped key or additional option in multi-provider mode. */
  value: string;
  onChange: (nextValue: string) => void;
  discoveredVariants: Record<string, string[]>;
  onDiscoveredVariants: (variantKey: string, variants: string[]) => void;
  loading?: boolean;
  disabled?: boolean;
  showDisconnected?: boolean;
  emptyText?: string;
  error?: string | null;
  onRetry?: () => void;
}

function getGroupPriority(group: ProviderModelGroup): number {
  if (group.models.some((model) => model.connected)) return 0;
  if (group.loading) return 1;
  if (group.models.length > 0) return 2;
  return 3;
}

export function ModelPickerSheet({
  isOpen,
  onClose,
  title = "Model",
  models = [],
  providerGroups,
  workspaceId,
  adapter,
  currentModelKey = "",
  showCurrentModelOption = false,
  additionalOptions = [],
  value,
  onChange,
  discoveredVariants,
  onDiscoveredVariants,
  loading = false,
  disabled = false,
  showDisconnected = true,
  emptyText = "No models available",
  error = null,
  onRetry,
}: ModelPickerSheetProps) {
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const isGrouped = providerGroups !== undefined;

  useEffect(() => {
    if (!isOpen || disabled) {
      request.current?.abort();
      setPending(null);
      setFailed(null);
    }
    return () => request.current?.abort();
  }, [disabled, isOpen]);

  function close() {
    request.current?.abort();
    setPending(null);
    setFailed(null);
    onClose();
  }

  const orderedGroups = useMemo(() => {
    if (!providerGroups) return [];
    return [...providerGroups]
      .map((group, index) => ({ group, index }))
      .sort((a, b) => getGroupPriority(a.group) - getGroupPriority(b.group) || a.index - b.index)
      .map((entry) => entry.group);
  }, [providerGroups]);

  // Single-provider selection metadata
  const singleSelected = !isGrouped ? (value || currentModelKey) : "";
  const singleSelectedParsed = !isGrouped ? parseModelKey(singleSelected) : null;
  const singleCurrentParsed = !isGrouped && showCurrentModelOption ? parseModelKey(currentModelKey) : null;
  const singleSelectedBaseKey = singleSelectedParsed
    ? makeBaseModelKey(singleSelectedParsed.providerID, singleSelectedParsed.modelID)
    : "";
  const singleCurrentBaseKey = singleCurrentParsed
    ? makeBaseModelKey(singleCurrentParsed.providerID, singleCurrentParsed.modelID)
    : "";

  // Grouped selection metadata
  const isAdditionalSelection = additionalOptions.some((option) => option.value === value);
  const groupedSelectedParsed = isGrouped && !isAdditionalSelection ? parseScopedModelKey(value) : null;
  const groupedSelectedBaseKey = groupedSelectedParsed
    ? makeScopedBaseModelKey(
        groupedSelectedParsed.adapter,
        groupedSelectedParsed.model.providerID,
        groupedSelectedParsed.model.modelID,
      )
    : "";

  async function chooseSingleModel(model: ModelInfo) {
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
      } catch (err) {
        if (!controller.signal.aborted) {
          log.warn("Failed to load model variants", { error: String(err) });
          setFailed(baseKey);
        }
        return;
      } finally {
        if (!controller.signal.aborted) setPending(null);
      }
    }

    const nextVariant = resolveModelVariantForSwitch(
      { variants: knownVariants },
      singleSelectedParsed?.variant ?? "",
    );
    const nextKey = makeModelKey(model.providerID, model.modelID, nextVariant);
    onChange(showCurrentModelOption && nextKey === currentModelKey ? "" : nextKey);
    close();
  }

  async function chooseGroupedModel(group: ProviderModelGroup, model: ModelInfo) {
    request.current?.abort();
    setFailed(null);
    const scopedBaseKey = makeScopedBaseModelKey(group.adapter, model.providerID, model.modelID);
    let knownVariants = discoveredVariants[scopedBaseKey] ?? model.variants;

    if (group.workspaceId && !knownVariants?.length) {
      const controller = new AbortController();
      request.current = controller;
      setPending(scopedBaseKey);
      try {
        const result = await discoverModelVariants(
          group.workspaceId,
          model.modelID,
          controller.signal,
          group.adapter,
        );
        if (controller.signal.aborted) return;
        knownVariants = result.variants?.length ? result.variants : [""];
        onDiscoveredVariants(scopedBaseKey, knownVariants);
      } catch (err) {
        if (!controller.signal.aborted) {
          log.warn("Failed to load model variants", { error: String(err) });
          setFailed(scopedBaseKey);
        }
        return;
      } finally {
        if (!controller.signal.aborted) setPending(null);
      }
    }

    const nextVariant = resolveModelVariantForSwitch(
      { variants: knownVariants },
      groupedSelectedParsed?.model.variant ?? "",
    );
    onChange(makeScopedModelKey(group.adapter, model.providerID, model.modelID, nextVariant));
    close();
  }

  function chooseCurrentBaseModel() {
    if (!singleCurrentParsed) {
      onChange("");
      close();
      return;
    }
    const currentEntry = models.find(
      (entry) => entry.providerID === singleCurrentParsed.providerID && entry.modelID === singleCurrentParsed.modelID,
    );
    const knownVariants = discoveredVariants[singleCurrentBaseKey] ?? currentEntry?.variants;
    if (!currentEntry || !knownVariants?.length) {
      onChange("");
      close();
      return;
    }
    const nextVariant = resolveModelVariantForSwitch(
      { variants: knownVariants },
      singleSelectedParsed?.variant ?? singleCurrentParsed.variant,
    );
    const nextKey = makeModelKey(singleCurrentParsed.providerID, singleCurrentParsed.modelID, nextVariant);
    onChange(nextKey === currentModelKey ? "" : nextKey);
    close();
  }

  const singleGrouped = useMemo(() => groupModelsByProvider(models), [models]);
  const singleLocked = disabled || loading;

  return (
    <Modal isOpen={isOpen} onClose={close} title={title} className="clanky-chat-sheet">
      <div className="clanky-composer-choices clanky-model-choices">
        {!isGrouped && showCurrentModelOption ? (
          <button
            type="button"
            aria-pressed={singleSelectedBaseKey === singleCurrentBaseKey}
            disabled={singleLocked}
            onClick={chooseCurrentBaseModel}
          >
            <SlidersIcon size="h-5 w-5" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {getBaseModelDisplayName(models, currentModelKey)}
              <small>Current model</small>
            </span>
          </button>
        ) : null}

        {additionalOptions.map((option) => {
          const isSelected = value === option.value;
          return (
            <button
              key={`extra:${option.value}`}
              type="button"
              aria-pressed={isSelected}
              disabled={disabled || option.disabled}
              onClick={() => {
                onChange(option.value);
                close();
              }}
            >
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                {option.label}
                {option.description ? <small>{option.description}</small> : null}
              </span>
              {isSelected ? <ActionIcon name="check" size="size-5" /> : null}
            </button>
          );
        })}

        {isGrouped ? (
          orderedGroups.length === 0 ? (
            loading ? (
              <p role="status" className="py-2 text-sm text-[var(--wapp-muted)]">Loading models…</p>
            ) : (
              <p role={error ? "alert" : "status"} className={error ? "py-2 text-sm text-[var(--wapp-danger)]" : "py-2 text-sm text-[var(--wapp-muted)]"}>
                {error || emptyText}
              </p>
            )
          ) : (
            orderedGroups.map((group) => {
              const agentProvider = createAgentSettings(group.adapter).provider;
              const { modelsByProvider, connectedProviders, disconnectedProviders } = groupModelsByProvider(group.models);
              const visibleProviders = showDisconnected
                ? [...connectedProviders, ...disconnectedProviders]
                : connectedProviders;

              if (group.loading && group.models.length === 0) {
                return (
                  <fieldset key={group.adapter} className="mt-4 first:mt-1 min-w-0">
                    <legend className="clanky-model-group-legend">
                      <ProviderIcon provider={agentProvider} size="h-4 w-4" />
                      <span>{group.label}</span>
                    </legend>
                    <p role="status" className="px-2 py-2 text-sm text-[var(--wapp-muted)]">
                      Loading models…
                    </p>
                  </fieldset>
                );
              }

              if (visibleProviders.length === 0) {
                return (
                  <fieldset key={group.adapter} className="mt-4 first:mt-1 min-w-0">
                    <legend className="clanky-model-group-legend">
                      <ProviderIcon provider={agentProvider} size="h-4 w-4" />
                      <span>{group.label}</span>
                    </legend>
                    <p
                      role={group.error ? "alert" : "status"}
                      className={group.error ? "px-2 py-1.5 text-sm text-[var(--wapp-danger)]" : "px-2 py-1.5 text-sm text-[var(--wapp-muted)]"}
                    >
                      {group.error || "No models available"}
                    </p>
                    {group.authHost ? (
                      <div className="mt-1 px-2">
                        <ProviderAuthBanner
                          host={group.authHost}
                          hostName={group.authHostName}
                          providerID={agentProvider}
                          onAuthenticated={group.onRetry ? () => group.onRetry?.() : undefined}
                        />
                      </div>
                    ) : null}
                    {group.onRetry ? (
                      <div className="mt-1.5 px-2">
                        <Button type="button" size="sm" disabled={disabled} onClick={group.onRetry}>
                          Retry
                        </Button>
                      </div>
                    ) : null}
                  </fieldset>
                );
              }

              return visibleProviders.map((innerProvider) => {
                const entries = modelsByProvider[innerProvider] ?? [];
                if (!entries.length) return null;
                const isDisconnected = disconnectedProviders.includes(innerProvider);
                const heading = group.adapter === "opencode2"
                  && innerProvider.toLowerCase() !== group.label.toLowerCase()
                  ? `${group.label} · ${innerProvider}`
                  : group.label;
                return (
                  <fieldset key={`${group.adapter}:${innerProvider}`} className="mt-4 first:mt-1 min-w-0">
                    <legend className="clanky-model-group-legend">
                      <ProviderIcon provider={agentProvider} size="h-4 w-4" />
                      <span>
                        {heading}
                        {isDisconnected ? " (not connected)" : ""}
                      </span>
                    </legend>
                    {entries.map((entry) => {
                      const scopedBaseKey = makeScopedBaseModelKey(group.adapter, entry.providerID, entry.modelID);
                      const isSelected = scopedBaseKey === groupedSelectedBaseKey;
                      return (
                        <button
                          key={scopedBaseKey}
                          type="button"
                          aria-pressed={isSelected}
                          disabled={disabled || !entry.connected || pending === scopedBaseKey}
                          aria-busy={pending === scopedBaseKey || undefined}
                          onClick={() => void chooseGroupedModel(group, entry)}
                        >
                          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                            {entry.modelName}
                            {failed === scopedBaseKey ? (
                              <small role="alert">Could not load variants. Try again.</small>
                            ) : null}
                          </span>
                          {pending === scopedBaseKey ? (
                            <ActivitySpinner label="Loading variants" />
                          ) : isSelected ? (
                            <ActionIcon name="check" size="size-5" />
                          ) : null}
                        </button>
                      );
                    })}
                  </fieldset>
                );
              });
            })
          )
        ) : loading ? (
          <p role="status" className="py-2 text-sm text-[var(--wapp-muted)]">Loading models…</p>
        ) : models.length === 0 ? (
          <p role={error ? "alert" : "status"} className={error ? "py-2 text-sm text-[var(--wapp-danger)]" : "py-2 text-sm text-[var(--wapp-muted)]"}>
            {error || emptyText}
          </p>
        ) : (
          (showDisconnected
            ? [...singleGrouped.connectedProviders, ...singleGrouped.disconnectedProviders]
            : singleGrouped.connectedProviders
          ).map((provider) => {
            const entries = (singleGrouped.modelsByProvider[provider] ?? []).filter(
              (model) => !showCurrentModelOption
                || makeBaseModelKey(model.providerID, model.modelID) !== singleCurrentBaseKey,
            );
            if (!entries.length) return null;
            return (
              <fieldset key={provider} className="mt-4 first:mt-1 min-w-0">
                <legend className="clanky-model-group-legend">
                  <span>
                    {provider}
                    {singleGrouped.disconnectedProviders.includes(provider) ? " (not connected)" : ""}
                  </span>
                </legend>
                {entries.map((entry) => {
                  const baseKey = makeBaseModelKey(entry.providerID, entry.modelID);
                  const isSelected = baseKey === singleSelectedBaseKey;
                  return (
                    <button
                      key={baseKey}
                      type="button"
                      aria-pressed={isSelected}
                      disabled={singleLocked || !entry.connected || pending === baseKey}
                      aria-busy={pending === baseKey || undefined}
                      onClick={() => void chooseSingleModel(entry)}
                    >
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        {entry.modelName}
                        {failed === baseKey ? (
                          <small role="alert">Could not load variants. Try again.</small>
                        ) : null}
                      </span>
                      {pending === baseKey ? (
                        <ActivitySpinner label="Loading variants" />
                      ) : isSelected ? (
                        <ActionIcon name="check" size="size-5" />
                      ) : null}
                    </button>
                  );
                })}
              </fieldset>
            );
          })
        )}
      </div>

      {!isGrouped && !loading && onRetry && (Boolean(error) || !models.some((entry) => entry.connected)) ? (
        <div className="mt-3">
          <Button type="button" size="sm" disabled={disabled} onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : null}
      {isGrouped && !loading && onRetry && orderedGroups.length === 0 ? (
        <div className="mt-3">
          <Button type="button" size="sm" disabled={disabled} onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : null}
    </Modal>
  );
}
