import { useCallback, useRef } from "react";
import { useVoiceRecorder, type VoiceTranscriptAction } from "../../hooks/useVoiceRecorder";
import { useVoiceSettings } from "../../hooks/useVoiceSettings";
import type { ConversationComposerVoice } from "./types";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";

export interface ConversationVoiceController {
  composer: ConversationComposerVoice;
  capabilities: ReturnType<typeof useVoiceSettings>["settings"]["capabilities"];
  speechAvailable: boolean;
}

export function useConversationVoice(): ConversationVoiceController {
  const voiceSettings = useVoiceSettings({ enabled: getClankyClientCapabilities().voice });
  const appendTranscriptRef = useRef<((text: string, action: VoiceTranscriptAction) => void) | null>(null);

  const registerDraft = useCallback((
    appendTranscript: (text: string, action: VoiceTranscriptAction) => void,
  ) => {
    appendTranscriptRef.current = appendTranscript;
    return () => {
      if (appendTranscriptRef.current === appendTranscript) appendTranscriptRef.current = null;
    };
  }, []);

  const recorder = useVoiceRecorder({
    enabled: voiceSettings.settings.capabilities.transcription.validated,
    canStart: () => appendTranscriptRef.current !== null,
    onTranscript: (text, action) => appendTranscriptRef.current?.(text, action),
  });

  const composer: ConversationComposerVoice = {
    ...recorder,
    available: voiceSettings.settings.capabilities.transcription.validated,
    registerDraft,
  };

  return {
    composer,
    capabilities: voiceSettings.settings.capabilities,
    speechAvailable: voiceSettings.settings.localSpeech.available,
  };
}
