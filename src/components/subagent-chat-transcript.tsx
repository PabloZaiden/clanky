import { ErrorState, LoadingState, Panel } from "@pablozaiden/webapp/web";
import { isChatBusyStatus, type ChatMetadata } from "@/shared/chat";
import type { ChatSnapshot } from "@/shared/chat-transcript";
import type { SubagentChatSummary } from "@/shared/subagent";
import { useTranscriptResource } from "../hooks/useTranscriptResource";
import { useVoicePlayback } from "../hooks/useVoicePlayback";
import { useVoiceSettings } from "../hooks/useVoiceSettings";
import { getClankyClientCapabilities } from "../client-sdk/capabilities";
import { useLiveVoiceBusy } from "../lib/voice-audio-ownership";
import { useWorkspaceReadOnly } from "../context/workspace-access-context";
import { ConversationTranscript } from "./conversation-transcript";
import { StateText } from "./common";
import { VoicePlaybackOverlay } from "./chat-details/voice-playback-overlay";

export function SubagentChatTranscript({
  initialChat,
  stopping,
  stopError,
  onStop,
  onBack,
}: {
  initialChat: SubagentChatSummary;
  stopping: boolean;
  stopError?: string;
  onStop: () => void;
  onBack: () => void;
}) {
  const readOnly = useWorkspaceReadOnly();
  const resource = useTranscriptResource<ChatMetadata, ChatSnapshot>({
    stream: "chat",
    resourceId: initialChat.id,
    resourceLabel: "Subagent chat",
    baseUrl: `/api/chats/${encodeURIComponent(initialChat.id)}`,
    decodeSnapshot: (snapshot) => ({
      resource: { config: snapshot.config, state: snapshot.state },
      transcript: snapshot.transcript,
    }),
  });
  const voice = useVoiceSettings({ enabled: getClankyClientCapabilities().voice });
  const playback = useVoicePlayback();
  const liveVoiceBusy = useLiveVoiceBusy();
  const chat = resource.resource;
  const status = chat?.state.status ?? initialChat.status;
  const model = chat?.config.model ?? initialChat.model;
  const modelLabel = [model.modelID, model.variant].filter(Boolean).join(" ") || model.providerID;
  const locationLabel = initialChat.workspaceName ?? initialChat.executionHostName;
  const active = isChatBusyStatus(status);
  const canStop = !readOnly && (active || status === "reconnecting");
  const speechAvailable = voice.settings.piper.available && voice.settings.capabilities.text.validated && !liveVoiceBusy;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <Panel
        title={chat?.config.name ?? initialChat.name}
        className="shrink-0"
        actions={(
          <div className="flex items-center gap-3">
            {canStop && (
              <button
                type="button"
                className="py-1 text-xs text-gray-500 underline decoration-dotted underline-offset-2 hover:text-red-600 disabled:opacity-50 dark:text-gray-400"
                disabled={stopping}
                onClick={onStop}
              >
                {stopping ? "Stopping" : "Stop"}
              </button>
            )}
            <button
              type="button"
              className="py-1 text-xs text-gray-500 underline decoration-dotted underline-offset-2 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
              onClick={() => { playback.stop(); onBack(); }}
            >
              Back to activity
            </button>
          </div>
        )}
      >
        <p className="text-xs text-gray-500 dark:text-gray-400">
          <StateText>{status}</StateText>
          {modelLabel ? ` / ${modelLabel}` : ""}
          {locationLabel ? ` / ${locationLabel}` : ""}
        </p>
        {chat?.state.error?.message && (
          <p className="mt-2 text-xs text-red-700 dark:text-red-300">{chat.state.error.message}</p>
        )}
      </Panel>
      {stopError && <ErrorState title="Subagent chat could not be stopped" description={stopError} />}
      {resource.error && <ErrorState title="Conversation could not be loaded" description={resource.error} />}
      {resource.loading && !resource.transcript.revision ? (
        <LoadingState title="Loading conversation" />
      ) : resource.notFound ? (
        <ErrorState
          title="Subagent conversation is unavailable"
          description="The subagent chat may have been removed or access changed."
        />
      ) : (
        <ConversationTranscript
          id={`subagent-chat-transcript-${initialChat.id}`}
          transcript={resource.transcript}
          isActive={active}
          toolPathDisplayRoot={chat?.config.directory ?? initialChat.directory}
          onLoadToolDetails={resource.loadToolDetails}
          onLoadMoreTranscript={resource.loadMoreTranscript}
          onLoadFullTranscript={resource.loadFullTranscript}
          loadingTranscript={resource.loadingTranscript}
          onReadAloud={speechAvailable ? (messageId) => void playback.play(initialChat.id, messageId) : undefined}
          playingReadAloudKey={playback.playingKey}
          readAloudStatus={playback.status === "idle" ? null : playback.status}
        />
      )}
      <VoicePlaybackOverlay recovery={playback.playbackRecovery} onPlay={playback.retryPlayback} onCancel={playback.stop} />
    </div>
  );
}
