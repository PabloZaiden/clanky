import { useCallback, useMemo, useRef } from "react";
import { useVoiceRecorder } from "../../hooks/useVoiceRecorder";
import { useVoiceSettings } from "../../hooks/useVoiceSettings";
import type { ConversationComposerVoice } from "./types";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";

export interface ConversationVoiceController {
  composer: ConversationComposerVoice;
  capabilities: ReturnType<typeof useVoiceSettings>["settings"]["capabilities"];
  speechAvailable: boolean;
  liveSettings: ReturnType<typeof useVoiceSettings>["settings"]["live"];
}

export function useConversationVoice(): ConversationVoiceController {
  const voiceSettings = useVoiceSettings({ enabled: getClankyClientCapabilities().voice });
  const draftRef = useRef<{ setDraft: (text: string) => void; hasDraft: () => boolean } | null>(null);

  const registerDraft = useCallback((
    setDraft: (text: string) => void,
    hasDraft: () => boolean,
  ): (() => void) => {
    const draft = { setDraft, hasDraft };
    draftRef.current = draft;
    return () => {
      if (draftRef.current === draft) draftRef.current = null;
    };
  }, []);

  const recorder = useVoiceRecorder({
    enabled: voiceSettings.settings.capabilities.transcription.validated,
    canStart: () => draftRef.current?.hasDraft() === false,
    onTranscript: (text) => draftRef.current?.setDraft(text),
  });

  const composer = useMemo<ConversationComposerVoice>(() => ({
    available: voiceSettings.settings.capabilities.transcription.validated,
    status: recorder.status,
    stream: recorder.stream,
    elapsedMs: recorder.elapsedMs,
    error: recorder.error,
    canRetryTranscription: recorder.canRetryTranscription,
    start: recorder.start,
    retry: recorder.retry,
    stop: recorder.stop,
    cancel: recorder.cancel,
    dismissError: recorder.dismissError,
    registerDraft,
  }), [
    recorder.cancel,
    recorder.canRetryTranscription,
    recorder.dismissError,
    recorder.elapsedMs,
    recorder.error,
    recorder.start,
    recorder.status,
    recorder.stream,
    recorder.stop,
    recorder.retry,
    registerDraft,
    voiceSettings.settings.capabilities.transcription.validated,
  ]);

  return {
    composer,
    capabilities: voiceSettings.settings.capabilities,
    speechAvailable: voiceSettings.settings.piper.available,
    liveSettings: voiceSettings.settings.live,
  };
}
