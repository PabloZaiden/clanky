import type { ChangeEvent } from "react";
import { Select, SelectField, SettingsFieldRow } from "@pablozaiden/webapp/web";
import {
  createAgentSettings,
  HARNESS_ADAPTER_IDS,
  type HarnessAdapter,
} from "@/shared";
import { ProviderIcon } from "./common";

const ADAPTER_LABELS: Record<HarnessAdapter, string> = {
  copilot: "GitHub Copilot",
  codex: "Codex",
  opencode2: "OpenCode 2",
  claude: "Claude Agent",
  grok: "Grok",
};

export function getHarnessAdapterLabel(adapter: HarnessAdapter): string {
  return ADAPTER_LABELS[adapter];
}

export function HarnessRuntimeSelector({
  defaultAdapter,
  selectedAdapters,
  supportedAdapters,
  onChange,
  idPrefix = "",
  layout = "fields",
}: {
  defaultAdapter: HarnessAdapter;
  selectedAdapters: readonly HarnessAdapter[];
  supportedAdapters: readonly HarnessAdapter[];
  onChange: (next: { defaultAdapter: HarnessAdapter; selectedAdapters: HarnessAdapter[] }) => void;
  idPrefix?: string;
  layout?: "fields" | "settings";
}) {
  const effectiveSelected = selectedAdapters.length > 0 ? selectedAdapters : [defaultAdapter];
  const effectiveDefault = effectiveSelected.includes(defaultAdapter)
    ? defaultAdapter
    : effectiveSelected[0]!;

  function toggleAdapter(candidate: HarnessAdapter, checked: boolean): void {
    if (checked) {
      if (effectiveSelected.includes(candidate)) return;
      onChange({
        defaultAdapter: effectiveDefault,
        selectedAdapters: [...effectiveSelected, candidate],
      });
      return;
    }
    if (effectiveSelected.length <= 1) return;
    const nextSelected = effectiveSelected.filter((entry) => entry !== candidate);
    const nextDefault = effectiveDefault === candidate ? nextSelected[0]! : effectiveDefault;
    onChange({
      defaultAdapter: nextDefault,
      selectedAdapters: nextSelected,
    });
  }

  const providerCheckboxes = (
    <div
      id={`${idPrefix}harness-adapter`}
      role="group"
      aria-label="Providers"
      className="grid grid-cols-1 gap-2 sm:grid-cols-2"
    >
      {HARNESS_ADAPTER_IDS.map((candidate) => {
        const checked = effectiveSelected.includes(candidate);
        const supported = supportedAdapters.includes(candidate);
        const disabled = (!supported && !checked) || (checked && effectiveSelected.length === 1);
        const inputId = `${idPrefix}harness-adapter-${candidate}`;
        return (
          <label
            key={candidate}
            htmlFor={inputId}
            className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm transition-colors ${
              checked
                ? "border-[var(--color-accent)] bg-[var(--color-accent)]/8 font-medium"
                : "border-[var(--color-border)] bg-transparent"
            } ${disabled && !checked ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
          >
            <input
              id={inputId}
              type="checkbox"
              checked={checked}
              disabled={disabled}
              onChange={(event) => toggleAdapter(candidate, event.currentTarget.checked)}
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <ProviderIcon provider={createAgentSettings(candidate).provider} size="h-3.5 w-4" />
            <span className="min-w-0 truncate">{ADAPTER_LABELS[candidate]}</span>
          </label>
        );
      })}
    </div>
  );

  const defaultSelectProps = {
    id: `${idPrefix}harness-default-adapter`,
    value: effectiveDefault,
    onChange: (event: ChangeEvent<HTMLSelectElement>) =>
      onChange({
        defaultAdapter: event.currentTarget.value as HarnessAdapter,
        selectedAdapters: [...effectiveSelected],
      }),
  };

  const defaultOptions = effectiveSelected.map((candidate) => (
    <option key={candidate} value={candidate}>
      {ADAPTER_LABELS[candidate]}
    </option>
  ));

  if (layout === "settings") {
    return (
      <>
        <SettingsFieldRow
          settingId="ws-adapter"
          title="Providers"
          content={providerCheckboxes}
        />
        {effectiveSelected.length > 1 ? (
          <SettingsFieldRow
            settingId="ws-default-adapter"
            title="Default provider"
            labelFor={defaultSelectProps.id}
            content={<Select {...defaultSelectProps} fieldWidth="normal">{defaultOptions}</Select>}
          />
        ) : null}
      </>
    );
  }

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <span className="block text-sm font-medium">Providers</span>
        {providerCheckboxes}
      </div>
      {effectiveSelected.length > 1 ? (
        <SelectField {...defaultSelectProps} label="Default provider">
          {defaultOptions}
        </SelectField>
      ) : null}
    </div>
  );
}

