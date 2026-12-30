import { useMemo } from "react";
import { ErrorState, LoadingState, useScreenFade } from "@pablozaiden/webapp/web";
import type { Workspace } from "@/shared";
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
import { SubagentHeading } from "./chat-details/subagent-heading";
import { VoicePlaybackOverlay } from "./chat-details/voice-playback-overlay";

export function SubagentChatTranscript({
  initialChat,
  workspace,
  stopping,
  stopError,
  onStop,
  onBack,
}: {
  initialChat: SubagentChatSummary;
  workspace?: Workspace;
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
  const loading = resource.loading && !resource.transcript.revision;
  const transcriptRef = useScreenFade(loading);
  const status = chat?.state.status ?? initialChat.status;
  const model = chat?.config.model ?? initialChat.model;
  const modelLabel = [model.modelID, model.variant].filter(Boolean).join(" ") || model.providerID;
  const locationLabel = initialChat.workspaceName ?? initialChat.executionHostName;
  const active = isChatBusyStatus(status);
  const canStop = !readOnly && (active || status === "reconnecting");
  const speechAvailable = voice.settings.localSpeech.available && voice.settings.capabilities.text.validated && !liveVoiceBusy;
  const githubReferenceScope = useMemo(
    () => ({ chatId: initialChat.id, workspaceId: workspace?.id ?? initialChat.workspaceId }),
    [initialChat.id, initialChat.workspaceId, workspace?.id],
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <SubagentHeading
        title={chat?.config.name ?? initialChat.name}
        status={status}
        workspace={workspace}
        location={locationLabel}
        model={modelLabel}
        onBack={() => { playback.stop(); onBack(); }}
        actions={canStop && (
          <button type="button" className="min-h-11 px-2 text-sm text-[var(--wapp-primary)] disabled:opacity-50"
            disabled={stopping} onClick={onStop}>
            {stopping ? "Stopping" : "Stop"}
          </button>
        )}
      >
        {chat?.state.error?.message && (
          <p className="mt-2 text-xs text-red-700 dark:text-red-300">{chat.state.error.message}</p>
        )}
      </SubagentHeading>
      {stopError && <ErrorState title="Subagent chat could not be stopped" description={stopError} />}
      <div ref={transcriptRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
        {resource.error && <ErrorState title="Conversation could not be loaded" description={resource.error} />}
        {loading ? (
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
            githubReferenceScope={githubReferenceScope}
            onLoadToolDetails={resource.loadToolDetails}
            onLoadMoreTranscript={resource.loadMoreTranscript}
            onLoadFullTranscript={resource.loadFullTranscript}
            loadingTranscript={resource.loadingTranscript}
            isResyncing={resource.isResyncing}
            resyncVersion={resource.resyncVersion}
            onReadAloud={speechAvailable ? (messageId) => void playback.play(initialChat.id, messageId) : undefined}
            playingReadAloudKey={playback.playingKey}
            readAloudStatus={playback.status === "idle" ? null : playback.status}
          />
        )}
      </div>
      <VoicePlaybackOverlay recovery={playback.playbackRecovery} onPlay={playback.retryPlayback} onCancel={playback.stop} />
    </div>
  );
}
