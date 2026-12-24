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
  const appendTranscriptRef = useRef<((text: string) => void) | null>(null);

  const registerDraft = useCallback((appendTranscript: (text: string) => void) => {
    appendTranscriptRef.current = appendTranscript;
    return () => {
      if (appendTranscriptRef.current === appendTranscript) appendTranscriptRef.current = null;
    };
  }, []);

  const recorder = useVoiceRecorder({
    enabled: voiceSettings.settings.capabilities.transcription.validated,
    canStart: () => appendTranscriptRef.current !== null,
    onTranscript: (text) => appendTranscriptRef.current?.(text),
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
