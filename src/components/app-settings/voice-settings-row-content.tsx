import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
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

type VoiceKeyField = keyof VoiceApiKeyPair;

interface VoiceKeyLoadState {
  value: string;
  known: boolean;
  loading: boolean;
  error: string | null;
}

const VOICE_KEY_ENDPOINTS: Record<VoiceKeyField, { url: string; action: string; fallbackMessage: string }> = {
  apiKey: {
    url: "/api/voice/settings/api-key",
    action: "Load voice API key",
    fallbackMessage: "Failed to load voice API key.",
  },
  liveApiKey: {
    url: "/api/voice/settings/live-api-key",
    action: "Load Live Voice API key",
    fallbackMessage: "Failed to load Live Voice API key.",
  },
};

function initialKeyLoadState(): VoiceKeyLoadState {
  return { value: "", known: false, loading: true, error: null };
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
  error,
  retrying,
  onChange,
  onToggleReveal,
  onRetry,
}: {
  label: string;
  value: string;
  revealed: boolean;
  disabled: boolean;
  error: string | null;
  retrying: boolean;
  onChange: (value: string) => void;
  onToggleReveal: () => void;
  onRetry: () => void;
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
      {error ? (
        <div className="mt-1.5 flex items-center gap-2">
          <SettingsError>{error}</SettingsError>
          <Button type="button" size="sm" loading={retrying} disabled={disabled} onClick={onRetry}>Retry</Button>
        </div>
      ) : null}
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
  const [keyStates, setKeyStates] = useState<Record<VoiceKeyField, VoiceKeyLoadState>>({
    apiKey: initialKeyLoadState(),
    liveApiKey: initialKeyLoadState(),
  });
  const savedKeys: VoiceApiKeyPair = {
    apiKey: keyStates.apiKey.value,
    liveApiKey: keyStates.liveApiKey.value,
  };
  const loadingKeys = keyStates.apiKey.loading || keyStates.liveApiKey.loading;
  const [draft, setDraft] = useState(() => toDraft(settings, savedKeys));
  const [showApiKey, setShowApiKey] = useState(false);
  const [showLiveApiKey, setShowLiveApiKey] = useState(false);
  const current = useRef(draft);
  const synced = useRef(JSON.stringify(toDraft(settings, savedKeys)));
  const keyControllers = useRef<Partial<Record<VoiceKeyField, AbortController>>>({});
  current.current = draft;
  const dirty = JSON.stringify(draft) !== synced.current;
  const busy = loading || loadingKeys || saving || validating !== null;
  const isInitialLoading = (loading || loadingKeys) && !settings.baseUrl && !dirty;

  const loadKey = useCallback((field: VoiceKeyField): void => {
    keyControllers.current[field]?.abort();
    const controller = new AbortController();
    keyControllers.current[field] = controller;
    const endpoint = VOICE_KEY_ENDPOINTS[field];
    setKeyStates((prev) => ({
      ...prev,
      [field]: { ...prev[field], loading: true, error: null },
    }));
    void apiRequest<VoiceApiKeyResponse>(endpoint.url, {
      signal: controller.signal,
      action: endpoint.action,
      fallbackMessage: endpoint.fallbackMessage,
    }).then((response) => {
      if (controller.signal.aborted) return;
      const loadedValue = response.apiKey ?? "";
      setKeyStates((prev) => ({
        ...prev,
        [field]: { value: loadedValue, known: true, loading: false, error: null },
      }));
      setDraft((prev) => (prev[field] === "" ? { ...prev, [field]: loadedValue } : prev));
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return;
      const message = err instanceof Error && err.message ? err.message : endpoint.fallbackMessage;
      setKeyStates((prev) => ({
        ...prev,
        [field]: { ...prev[field], loading: false, error: message },
      }));
    });
  }, []);

  useEffect(() => {
    loadKey("apiKey");
    loadKey("liveApiKey");
    const controllers = keyControllers.current;
    return () => {
      controllers.apiKey?.abort();
      controllers.liveApiKey?.abort();
    };
  }, [loadKey]);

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
  }, [settings, savedKeys.apiKey, savedKeys.liveApiKey]);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    try {
      const apiKeyChanged = draft.apiKey !== keyStates.apiKey.value;
      const liveApiKeyChanged = draft.liveApiKey !== keyStates.liveApiKey.value;
      const trimmedApiKey = draft.apiKey.trim();
      const trimmedLiveApiKey = draft.liveApiKey.trim();
      const clearApiKey = apiKeyChanged && keyStates.apiKey.known && !trimmedApiKey;
      const clearLiveApiKey = liveApiKeyChanged && keyStates.liveApiKey.known && !trimmedLiveApiKey;
      const saved = await voiceSettings.updateSettings({
        baseUrl: draft.baseUrl,
        ...(apiKeyChanged && trimmedApiKey ? { apiKey: trimmedApiKey } : {}),
        ...(clearApiKey ? { clearApiKey: true } : {}),
        models: { transcription: draft.transcription, text: draft.text },
        languageHints: draft.languageHints,
        live: {
          useVoiceProvider: draft.liveUseVoiceProvider,
          baseUrl: draft.liveBaseUrl,
          ...(liveApiKeyChanged && trimmedLiveApiKey ? { apiKey: trimmedLiveApiKey } : {}),
          ...(clearLiveApiKey ? { clearApiKey: true } : {}),
          model: draft.liveModel,
          voice: draft.liveVoice,
          personalInstructions: draft.livePersonalInstructions,
        },
      });
      const nextApiKeyState: VoiceKeyLoadState = apiKeyChanged && (trimmedApiKey || clearApiKey)
        ? { value: trimmedApiKey, known: true, loading: false, error: null }
        : keyStates.apiKey;
      const nextLiveApiKeyState: VoiceKeyLoadState = liveApiKeyChanged && (trimmedLiveApiKey || clearLiveApiKey)
        ? { value: trimmedLiveApiKey, known: true, loading: false, error: null }
        : keyStates.liveApiKey;
      setKeyStates({ apiKey: nextApiKeyState, liveApiKey: nextLiveApiKeyState });
      const nextKeys: VoiceApiKeyPair = {
        apiKey: nextApiKeyState.value,
        liveApiKey: nextLiveApiKeyState.value,
      };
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
      <div data-wapp-setting-id="voice-provider">
        <FormGroup title="Provider">
          <TextField label="Base URL" type="url" fieldWidth="full" value={draft.baseUrl} disabled={busy}
            placeholder="https://api.openai.com/v1"
            onChange={(event) => updateDraft({ baseUrl: event.currentTarget.value })} />
          <ApiKeyField
            label="API key"
            value={draft.apiKey}
            revealed={showApiKey}
            disabled={busy}
            error={keyStates.apiKey.error}
            retrying={keyStates.apiKey.loading}
            onChange={(apiKey) => updateDraft({ apiKey })}
            onToggleReveal={() => setShowApiKey((visible) => !visible)}
            onRetry={() => loadKey("apiKey")}
          />
        </FormGroup>
      </div>

      <div data-wapp-setting-id="voice-models">
        <FormGroup title="Models">
          {VOICE_CAPABILITIES.map((capability) => {
            const field = capability === "live" ? "liveModel" : capability;
            const status = settings.capabilities[capability];
            return (
              <SettingsFieldRow key={capability} settingId={`voice-model-${capability}-row`} title={CAPABILITY_LABELS[capability]}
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
      </div>

      <div data-wapp-setting-id="voice-live-connection">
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
              error={keyStates.liveApiKey.error}
              retrying={keyStates.liveApiKey.loading}
              onChange={(liveApiKey) => updateDraft({ liveApiKey })}
              onToggleReveal={() => setShowLiveApiKey((visible) => !visible)}
              onRetry={() => loadKey("liveApiKey")}
            />
          </> : null}
        </FormGroup>
      </div>

      <div data-wapp-setting-id="voice-live-settings">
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
      </div>

      <div data-wapp-setting-id="voice-languages">
        <FormGroup title="Languages">
          <div className="grid grid-cols-2 gap-x-5">
            {VOICE_LANGUAGE_HINTS.map((language) => <CheckboxField key={language}
              label={language === "es" ? "Spanish" : "English"} checked={draft.languageHints.includes(language)}
              disabled={busy} onChange={(event) => toggleLanguage(language, event.currentTarget.checked)} />)}
          </div>
        </FormGroup>
      </div>
      <SettingsFieldRow settingId="voice-local-speech" title="Local speech" content={settings.piper.available ? "Available" : "Unavailable"} />
      {error ? <SettingsError>{error}</SettingsError> : null}
      <FormActions>
        <Button disabled={busy || !dirty} onClick={resetDraft}>Cancel</Button>
        <span role="status" className="text-sm text-gray-500 dark:text-gray-400">{dirty ? "Unsaved changes" : error ? "" : "Saved"}</span>
      </FormActions>
    </form>
  );
}
