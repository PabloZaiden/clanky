import { useMemo } from "react";
import { ErrorState, LoadingState, useScreenFade } from "@pablozaiden/webapp/web";
import type { Workspace } from "@/shared";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import type { Subagent, SubagentSnapshot } from "@/shared/subagent";
import { useTranscriptResource } from "../hooks/useTranscriptResource";
import { useVoicePlayback } from "../hooks/useVoicePlayback";
import { useVoiceSettings } from "../hooks/useVoiceSettings";
import { getClankyClientCapabilities } from "../client-sdk/capabilities";
import { useLiveVoiceBusy } from "../lib/voice-audio-ownership";
import { ConversationTranscript } from "./conversation-transcript";
import { SubagentHeading } from "./chat-details/subagent-heading";
import { VoicePlaybackOverlay } from "./chat-details/voice-playback-overlay";
import type { TranscriptFileLinkContext } from "./log-viewer";

export function SubagentTranscript({
  kind, entityId, initialSubagent, binding, fileLinkContext, onBack, workspace,
}: {
  kind: "chat";
  entityId: string;
  initialSubagent: Subagent;
  binding?: HarnessConversationBinding | null;
  fileLinkContext?: TranscriptFileLinkContext;
  onBack: () => void;
  workspace?: Workspace;
}) {
  const resource = useTranscriptResource<Subagent, SubagentSnapshot>({
    stream: "subagent", resourceId: initialSubagent.id, resourceLabel: "Subagent conversation",
    baseUrl: `/api/${kind}s/${encodeURIComponent(entityId)}/subagents/${encodeURIComponent(initialSubagent.id)}`,
    initialResource: initialSubagent,
    decodeSnapshot: (snapshot) => ({ resource: snapshot.subagent, transcript: snapshot.transcript }),
  });
  const voice = useVoiceSettings({ enabled: getClankyClientCapabilities().voice });
  const playback = useVoicePlayback();
  const liveVoiceBusy = useLiveVoiceBusy();
  const subagent = resource.resource ?? initialSubagent;
  const loading = resource.loading && !resource.transcript.revision;
  const transcriptRef = useScreenFade(loading);
  const connected = subagent.observation === "connected" && resource.realtimeStatus === "open";
  const active = connected && ["queued", "running", "stopping"].includes(subagent.activity.status);
  const matchingHost = subagent.binding.directory === binding?.directory
    && JSON.stringify(subagent.binding.executionHost) === JSON.stringify(binding?.executionHost);
  const speechAvailable = voice.settings.localSpeech.available && voice.settings.capabilities.text.validated && !liveVoiceBusy;
  const githubReferenceScope = useMemo(
    () => ({ chatId: entityId, workspaceId: workspace?.id }),
    [entityId, workspace?.id],
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <SubagentHeading
        title={subagent.activity.description}
        status={subagent.activity.status}
        workspace={workspace}
        model={subagent.activity.effectiveModel ?? subagent.activity.requestedModel ?? "Model not reported"}
        onBack={() => { playback.stop(); onBack(); }}
      >
        {(subagent.coverage === "partial" || !connected) && <p role="status" className="mt-2 text-xs text-amber-700 dark:text-amber-300">
          {subagent.coverage === "partial" ? "Partial history. Only content exposed and retained by the native provider is available. " : ""}
          {!connected ? subagent.observation === "unsupported"
            ? "This runtime cannot recover older subagent history. Saved content is still available."
            : "Live observation is unavailable. Showing saved content." : ""}
        </p>}
        {subagent.error && <p className="mt-2 text-xs text-red-700 dark:text-red-300">{subagent.error}</p>}
        {!matchingHost && <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">File links are unavailable for this previous execution context.</p>}
      </SubagentHeading>
      <div ref={transcriptRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
        {resource.error && <ErrorState title="Conversation could not be loaded" description={resource.error} />}
        {loading ? <LoadingState title="Loading conversation" /> : resource.notFound ? (
          <ErrorState title="Subagent conversation is unavailable" description="The parent conversation may have been removed or access changed." />
        ) : <ConversationTranscript
          id={`subagent-transcript-${subagent.id}`}
          transcript={resource.transcript}
          isActive={active}
          toolPathDisplayRoot={subagent.binding.directory}
          fileLinkContext={matchingHost ? fileLinkContext : undefined}
          githubReferenceScope={githubReferenceScope}
          onLoadToolDetails={resource.loadToolDetails}
          onLoadMoreTranscript={resource.loadMoreTranscript}
          onLoadFullTranscript={resource.loadFullTranscript}
          loadingTranscript={resource.loadingTranscript}
          isResyncing={resource.isResyncing}
          resyncVersion={resource.resyncVersion}
          onReadAloud={speechAvailable ? (messageId) => void playback.play({
            kind, parentId: entityId, subagentId: subagent.id,
          }, messageId) : undefined}
          playingReadAloudKey={playback.playingKey}
          readAloudStatus={playback.status === "idle" ? null : playback.status}
        />}
      </div>
      <VoicePlaybackOverlay recovery={playback.playbackRecovery} onPlay={playback.retryPlayback} onCancel={playback.stop} />
    </div>
  );
}
