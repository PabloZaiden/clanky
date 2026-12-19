import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  Button,
  CheckboxField,
  FormActions,
  FormGroup,
  IconButton,
  Input,
  LoadingState,
  SelectField,
  SettingsFieldRow,
  TextAreaField,
  TextField,
  useHeaderActions,
  useUnsavedChanges,
} from "@pablozaiden/webapp/web";
import {
  formatLiveVoiceLabel,
  LIVE_VOICE_MAX_PERSONAL_INSTRUCTIONS_CHARS,
  LIVE_VOICE_OPTIONS,
  VOICE_CAPABILITIES,
  VOICE_LANGUAGE_HINTS,
  type LiveVoiceOption,
  type LiveVoiceSelection,
  type VoiceApiKeyResponse,
  type VoiceCapability,
  type VoiceLanguageHint,
  type VoiceSettings,
} from "@/shared";
import type { UseVoiceSettingsResult } from "../../hooks";
import { apiRequest } from "../../lib/api-client";
import { PASSWORD_INPUT_PROPS } from "../common";
import { EyeIcon, EyeOffIcon } from "../server-settings-form/icons";
import { SettingsError } from "./settings-row-controls";

const LIVE_VOICE_GROUPS: ReadonlyArray<{ language: string; options: readonly LiveVoiceOption[] }> = (() => {
  const groups = new Map<string, LiveVoiceOption[]>();
  for (const option of LIVE_VOICE_OPTIONS) {
    const existing = groups.get(option.language);
    if (existing) existing.push(option);
    else groups.set(option.language, [option]);
  }
  return Array.from(groups, ([language, options]) => ({ language, options }));
})();

interface VoiceApiKeyPair {
  apiKey: string;
  liveApiKey: string;
}

function toDraft(settings: VoiceSettings, keys: VoiceApiKeyPair) {
  return {
    baseUrl: settings.baseUrl,
    apiKey: keys.apiKey,
    transcription: settings.models.transcription,
    text: settings.models.text,
    languageHints: settings.languageHints,
    liveModel: settings.live.model,
    liveVoice: settings.live.voice,
    livePersonalInstructions: settings.live.personalInstructions,
    liveUseVoiceProvider: settings.live.useVoiceProvider,
    liveBaseUrl: settings.live.baseUrl,
    liveApiKey: keys.liveApiKey,
  };
}

function ApiKeyField({
  label,
  value,
  revealed,
  disabled,
  onChange,
  onToggleReveal,
}: {
  label: string;
  value: string;
  revealed: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
  onToggleReveal: () => void;
}) {
  const inputId = useId();
  const toggleLabel = revealed ? `Hide ${label}` : `Show ${label}`;
  return (
    <div className="wapp-field wapp-field-full">
      <label htmlFor={inputId} className="mb-1.5 block text-[0.8125rem] font-medium">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <Input
          {...PASSWORD_INPUT_PROPS}
          id={inputId}
          type={revealed ? "text" : "password"}
          fieldWidth="full"
          className="min-w-0 flex-1"
          value={value}
          disabled={disabled}
          placeholder="API key"
          onChange={(event) => onChange(event.currentTarget.value)}
        />
        <IconButton
          active={revealed}
          disabled={disabled}
          aria-label={toggleLabel}
          aria-pressed={revealed}
          title={toggleLabel}
          onClick={onToggleReveal}
        >
          {revealed ? <EyeOffIcon className="h-4 w-4" /> : <EyeIcon className="h-4 w-4" />}
        </IconButton>
      </div>
    </div>
  );
}

const CAPABILITY_LABELS: Record<VoiceCapability, string> = {
  transcription: "Transcription",
  text: "Text generation",
  live: "Live Voice",
};

export function VoiceSettingsRowContent({ voiceSettings }: { voiceSettings: UseVoiceSettingsResult }) {
  const formId = useId();
  const { settings, loading, saving, validating, error } = voiceSettings;
  const [savedKeys, setSavedKeys] = useState<VoiceApiKeyPair>({ apiKey: "", liveApiKey: "" });
  const [loadingKeys, setLoadingKeys] = useState(true);
  const [keysLoaded, setKeysLoaded] = useState(false);
  const [draft, setDraft] = useState(() => toDraft(settings, savedKeys));
  const [showApiKey, setShowApiKey] = useState(false);
  const [showLiveApiKey, setShowLiveApiKey] = useState(false);
  const current = useRef(draft);
  const synced = useRef(JSON.stringify(toDraft(settings, savedKeys)));
  current.current = draft;
  const dirty = JSON.stringify(draft) !== synced.current;
  const busy = loading || loadingKeys || saving || validating !== null;
  const isInitialLoading = (loading || loadingKeys) && !settings.baseUrl && !dirty;

  useEffect(() => {
    const controller = new AbortController();
    setLoadingKeys(true);
    void Promise.all([
      apiRequest<VoiceApiKeyResponse>("/api/voice/settings/api-key", {
        signal: controller.signal,
        action: "Load voice API key",
        fallbackMessage: "Failed to load voice API key",
      }),
      apiRequest<VoiceApiKeyResponse>("/api/voice/settings/live-api-key", {
        signal: controller.signal,
        action: "Load Live Voice API key",
        fallbackMessage: "Failed to load Live Voice API key",
      }),
    ]).then(([sharedKey, liveKey]) => {
      if (controller.signal.aborted) return;
      setSavedKeys({
        apiKey: sharedKey.apiKey ?? "",
        liveApiKey: liveKey.apiKey ?? "",
      });
      setKeysLoaded(true);
    }).catch(() => {
      if (controller.signal.aborted) return;
      setKeysLoaded(false);
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingKeys(false);
    });
    return () => controller.abort();
  }, []);

  useHeaderActions({
    primary: isInitialLoading
      ? []
      : [{ id: "save-voice-settings", label: "Save", systemImage: "checkmark", form: formId, loading: saving, disabled: busy || !dirty }],
  });
  function updateDraft(patch: Partial<ReturnType<typeof toDraft>>): void {
    setDraft((value) => ({ ...value, ...patch }));
  }
  function resetDraft(): void {
    const next = toDraft(settings, savedKeys);
    synced.current = JSON.stringify(next);
    setDraft(next);
    setShowApiKey(false);
    setShowLiveApiKey(false);
  }
  useUnsavedChanges(dirty, resetDraft);

  useEffect(() => {
    const next = toDraft(settings, savedKeys);
    if (JSON.stringify(current.current) === synced.current) setDraft(next);
    synced.current = JSON.stringify(next);
  }, [settings, savedKeys]);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    try {
      const trimmedApiKey = draft.apiKey.trim();
      const trimmedLiveApiKey = draft.liveApiKey.trim();
      const saved = await voiceSettings.updateSettings({
        baseUrl: draft.baseUrl,
        apiKey: trimmedApiKey || undefined,
        clearApiKey: keysLoaded && !trimmedApiKey,
        models: { transcription: draft.transcription, text: draft.text },
        languageHints: draft.languageHints,
        live: {
          useVoiceProvider: draft.liveUseVoiceProvider,
          baseUrl: draft.liveBaseUrl,
          apiKey: trimmedLiveApiKey || undefined,
          clearApiKey: keysLoaded && !trimmedLiveApiKey,
          model: draft.liveModel,
          voice: draft.liveVoice,
          personalInstructions: draft.livePersonalInstructions,
        },
      });
      const nextKeys: VoiceApiKeyPair = {
        apiKey: trimmedApiKey || (keysLoaded ? "" : savedKeys.apiKey),
        liveApiKey: trimmedLiveApiKey || (keysLoaded ? "" : savedKeys.liveApiKey),
      };
      setSavedKeys(nextKeys);
      const next = toDraft(saved, nextKeys);
      synced.current = JSON.stringify(next);
      setDraft(next);
      setShowApiKey(false);
      setShowLiveApiKey(false);
    } catch {
      // The shared hook exposes the failure inline and retains this draft.
    }
  }

  async function validate(capability: VoiceCapability): Promise<void> {
    try {
      await voiceSettings.validateCapability(capability);
    } catch {
      // The shared hook exposes provider and browser validation failures.
    }
  }

  function toggleLanguage(language: VoiceLanguageHint, checked: boolean): void {
    setDraft((value) => ({
      ...value,
      languageHints: checked
        ? [...value.languageHints, language]
        : value.languageHints.filter((hint) => hint !== language),
    }));
  }

  if (isInitialLoading) return <LoadingState title="Loading Voice settings" />;

  return (
    <form id={formId} onSubmit={(event) => void save(event)} className="grid gap-5">
      <FormGroup title="Provider">
        <TextField label="Base URL" type="url" fieldWidth="full" value={draft.baseUrl} disabled={busy}
          placeholder="https://api.openai.com/v1"
          onChange={(event) => updateDraft({ baseUrl: event.currentTarget.value })} />
        <ApiKeyField
          label="API key"
          value={draft.apiKey}
          revealed={showApiKey}
          disabled={busy}
          onChange={(apiKey) => updateDraft({ apiKey })}
          onToggleReveal={() => setShowApiKey((visible) => !visible)}
        />
      </FormGroup>

      <FormGroup title="Models">
        {VOICE_CAPABILITIES.map((capability) => {
          const field = capability === "live" ? "liveModel" : capability;
          const status = settings.capabilities[capability];
          return (
            <SettingsFieldRow key={capability} title={CAPABILITY_LABELS[capability]}
              labelFor={`voice-model-${capability}`}
              content={<Input id={`voice-model-${capability}`} value={draft[field]} disabled={busy}
                onChange={(event) => updateDraft({ [field]: event.currentTarget.value })} />}
              actions={<Button loading={validating === capability} disabled={busy || dirty || !status.configured}
                title={dirty ? "Save changes to validate" : undefined}
                onClick={() => void validate(capability)}>Validate</Button>}
              feedback={!dirty ? <small role="status" className={status.error ? "text-red-600 dark:text-red-400" : "text-gray-500 dark:text-gray-400"}>
                {status.validated ? "Validated" : status.error ?? (status.configured ? "Not validated" : "Not configured")}
              </small> : undefined} />
          );
        })}
      </FormGroup>

      <FormGroup title="Live Voice connection">
        <CheckboxField label="Use provider URL and key" checked={draft.liveUseVoiceProvider} disabled={busy}
          onChange={(event) => {
            const useProvider = event.currentTarget.checked;
            updateDraft({ liveUseVoiceProvider: useProvider });
            if (useProvider) setShowLiveApiKey(false);
          }} />
        {!draft.liveUseVoiceProvider ? <>
          <TextField label="Live URL" type="url" fieldWidth="full" value={draft.liveBaseUrl} disabled={busy}
            onChange={(event) => updateDraft({ liveBaseUrl: event.currentTarget.value })} />
          <ApiKeyField
            label="Live API key"
            value={draft.liveApiKey}
            revealed={showLiveApiKey}
            disabled={busy}
            onChange={(liveApiKey) => updateDraft({ liveApiKey })}
            onToggleReveal={() => setShowLiveApiKey((visible) => !visible)}
          />
        </> : null}
      </FormGroup>

      <FormGroup title="Live Voice">
        <SelectField id="voice-live-voice" label="Voice" value={draft.liveVoice} disabled={busy}
          onChange={(event) => updateDraft({ liveVoice: event.currentTarget.value as LiveVoiceSelection })}>
          <option value="">Provider default (Marin — English, US)</option>
          {LIVE_VOICE_GROUPS.map((group) => (
            <optgroup key={group.language} label={group.language}>
              {group.options.map((option) => (
                <option key={option.id} value={option.id}>{formatLiveVoiceLabel(option)}</option>
              ))}
            </optgroup>
          ))}
        </SelectField>
        <TextAreaField label="Personal instructions" rows={6}
          value={draft.livePersonalInstructions} disabled={busy}
          maxLength={LIVE_VOICE_MAX_PERSONAL_INSTRUCTIONS_CHARS}
          hint={`${draft.livePersonalInstructions.length.toLocaleString()} / ${LIVE_VOICE_MAX_PERSONAL_INSTRUCTIONS_CHARS.toLocaleString()} characters.`}
          onChange={(event) => updateDraft({ livePersonalInstructions: event.currentTarget.value })} />
      </FormGroup>

      <FormGroup title="Languages">
        <div className="grid grid-cols-2 gap-x-5">
          {VOICE_LANGUAGE_HINTS.map((language) => <CheckboxField key={language}
            label={language === "es" ? "Spanish" : "English"} checked={draft.languageHints.includes(language)}
            disabled={busy} onChange={(event) => toggleLanguage(language, event.currentTarget.checked)} />)}
        </div>
      </FormGroup>
      <SettingsFieldRow title="Local speech" content={settings.piper.available ? "Available" : "Unavailable"} />
      {error ? <SettingsError>{error}</SettingsError> : null}
      <FormActions>
        <Button disabled={busy || !dirty} onClick={resetDraft}>Cancel</Button>
        <span role="status" className="text-sm text-gray-500 dark:text-gray-400">{dirty ? "Unsaved changes" : error ? "" : "Saved"}</span>
      </FormActions>
    </form>
  );
}
