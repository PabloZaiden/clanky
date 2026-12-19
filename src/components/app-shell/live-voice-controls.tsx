/**
 * Idle sidebar launcher and shared sidebar/floating Live controls.
 */

import { useEffect, useRef, useState } from "react";
import type { SidebarAction } from "@pablozaiden/webapp/web";
import type { UseLiveVoiceResult } from "../../hooks/useLiveVoice";
import { CloseIcon, MicrophoneIcon, RefreshIcon, SwitchCameraIcon, VideoCameraIcon } from "../common";

const CONTROL_BUTTON_CLASS_NAME = "wapp-action-menu-trigger wapp-action-menu-trigger-compact h-11 w-11 shrink-0";
const PIP_OVERLAY_BUTTON_CLASS_NAME =
  "inline-flex h-8 w-8 items-center justify-center rounded-full bg-slate-950/70 text-white backdrop-blur-sm transition hover:bg-slate-950/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 disabled:opacity-50";

function VoiceIndicator({ voice }: { voice: UseLiveVoiceResult }) {
  if (!voice.busy) return <MicrophoneIcon />;
  if (
    voice.restarting
    || (voice.processing && !voice.speaking && !voice.paused)
    || voice.status === "connecting"
    || voice.status === "closing"
  ) {
    return <span aria-hidden="true" className="h-4 w-4 rounded-full border-2 border-current border-t-transparent motion-safe:animate-spin" />;
  }
  const quiet = voice.muted || (voice.paused && !voice.speaking);
  return (
    <span aria-hidden="true" className={`inline-flex h-5 w-5 items-center justify-center gap-0.5 ${quiet ? "opacity-50" : ""}`}>
      {[2, 4, 5, 3].map((height, index) => (
        <span key={index} className={`w-0.5 rounded-sm bg-current ${voice.speaking ? "motion-safe:animate-bounce" : !quiet ? "motion-safe:animate-pulse" : ""}`}
          style={{ height: `${height * 3}px`, animationDelay: `${index * 100}ms` }} />
      ))}
    </span>
  );
}

function voiceStatusLabel(voice: UseLiveVoiceResult): string {
  if (voice.status === "connecting") return "Connecting";
  if (voice.status === "closing") return "Ending";
  if (voice.restarting) return "Starting new conversation";
  if (voice.muted) return "Muted";
  if (voice.speaking) return "Speaking";
  if (voice.paused) return "Standby";
  if (voice.processing) return "Processing";
  return "Listening";
}

export function buildVoiceLauncherActions(voice: UseLiveVoiceResult, onConfigure: () => void): SidebarAction[] {
  if (voice.busy) return [];
  const label = voice.available ? "Start Live voice" : "Configure Live voice";
  return [{
    id: "live-voice", title: label, label, icon: <MicrophoneIcon />, systemImage: "mic",
    onAction: () => {
      if (voice.available) void voice.start();
      else onConfigure();
    },
  }];
}

export function LiveVoiceControls({ voice, expanded, onToggleExpanded }: {
  voice: UseLiveVoiceResult;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  if (!voice.busy) return null;
  const status = voiceStatusLabel(voice);
  const stopLabel = voice.status === "connecting" ? "Cancel connecting Live voice"
    : voice.status === "closing" ? "Ending Live voice" : "Stop Live voice";
  const muteLabel = voice.muted ? "Unmute Live microphone" : "Mute Live microphone";
  const cameraLabel = voice.cameraActive ? "Turn off Live camera" : "Turn on Live camera";
  const placementLabel = expanded ? "Minimize Live voice to sidebar" : "Expand Live voice";
  const title = voice.mode === "chat" && voice.chatName ? `Live · ${voice.chatName}` : "Live";
  return (
    <div role="group" aria-label="Live voice controls"
      className={`flex min-w-0 items-center ${expanded
        ? "clanky-live-voice-bar absolute inset-x-0 bottom-0 min-h-14 flex-wrap gap-x-1.5 gap-y-1 rounded-none border-t pt-1.5 pb-[max(var(--wapp-safe-area-bottom),0.375rem)] pl-[max(var(--wapp-main-safe-area-left),0.75rem)] pr-[max(var(--wapp-safe-area-right),0.75rem)] sm:min-h-[var(--wapp-sidebar-tabs-height)]"
        : "gap-1.5 p-1.5"}`}>
      <span className="inline-flex shrink-0"><VoiceIndicator voice={voice} /></span>
      <div className={`min-w-0 flex-1 ${expanded ? "sm:flex-none sm:max-w-56" : ""}`} role="status">
        <span title={title} className="block truncate text-xs font-semibold">{title}</span>
        <span title={status} className="block truncate text-xs text-slate-500 dark:text-slate-400">{status}</span>
      </div>
      {expanded ? <p role="status" title={voice.intention ?? undefined}
        className="order-last m-0 min-h-8 w-full break-words text-xs leading-4 text-slate-500 sm:order-none sm:min-h-0 sm:w-auto sm:min-w-0 sm:flex-1 dark:text-slate-400">
        {voice.intention}
      </p> : null}
      <div className="flex shrink-0 items-center gap-1.5">
        {expanded && voice.mode === "global" && voice.status !== "connecting" ? <button type="button" className={CONTROL_BUTTON_CLASS_NAME}
          title="New Live conversation" aria-label="New Live conversation"
          disabled={voice.status !== "active" || voice.restarting} onClick={() => void voice.startNewConversation()}>
          <span aria-hidden="true"><RefreshIcon /></span>
        </button> : null}
        {voice.status === "active" ? <button type="button" className={CONTROL_BUTTON_CLASS_NAME}
          title={muteLabel} aria-label={muteLabel} aria-pressed={voice.muted} onClick={voice.toggleMute}>
          <span aria-hidden="true" className="relative inline-flex">
            <MicrophoneIcon />
            {voice.muted ? <span className="absolute inset-x-0 top-1/2 h-0.5 -rotate-45 bg-current" /> : null}
          </span>
        </button> : null}
        {voice.status === "active" && voice.videoSupported ? <button type="button"
          className={`${CONTROL_BUTTON_CLASS_NAME} ${voice.cameraActive ? "clanky-live-camera-active" : ""}`}
          title={cameraLabel} aria-label={cameraLabel} aria-pressed={voice.cameraActive}
          disabled={voice.cameraSwitching || voice.restarting}
          onClick={() => void voice.toggleCamera()}>
          <span aria-hidden="true" className="inline-flex"><VideoCameraIcon /></span>
        </button> : null}
        {voice.status === "active" && voice.playbackBlocked ? <button type="button"
          className={CONTROL_BUTTON_CLASS_NAME} title="Enable Live audio playback" aria-label="Enable Live audio playback"
          onClick={() => void voice.playAudio()}>
          <svg aria-hidden="true" className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M11 5 6 9H3v6h3l5 4V5Zm4 3a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14" />
          </svg>
        </button> : null}
        <button type="button" className={CONTROL_BUTTON_CLASS_NAME} title={stopLabel} aria-label={stopLabel}
          disabled={voice.status === "closing"} onClick={() => void voice.end()}>
          <CloseIcon />
        </button>
        <button type="button" className={CONTROL_BUTTON_CLASS_NAME} title={placementLabel} aria-label={placementLabel}
          onClick={onToggleExpanded}>
          <svg aria-hidden="true" className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
            {expanded ? <path strokeLinecap="round" strokeLinejoin="round" d="m19 5-6 6m0-6v6h6M5 19l6-6m-6 0h6v6" />
              : <path strokeLinecap="round" strokeLinejoin="round" d="m13 11 6-6m-6 0h6v6M11 13l-6 6m0-6v6h6" />}
          </svg>
        </button>
      </div>
    </div>
  );
}

export function LiveCameraPreview({ voice, barExpanded }: {
  voice: UseLiveVoiceResult;
  barExpanded: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [showCameraName, setShowCameraName] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || voice.cameraPreviewMinimized) return;
    video.srcObject = voice.cameraStream;
    if (voice.cameraStream) {
      void video.play().catch(() => {});
    }
    return () => {
      video.srcObject = null;
    };
  }, [voice.cameraStream, voice.cameraPreviewMinimized]);

  useEffect(() => {
    if (!voice.cameraActive || !voice.cameraLabel) {
      setShowCameraName(false);
      return;
    }
    setShowCameraName(true);
    const timer = setTimeout(() => setShowCameraName(false), 2_200);
    return () => clearTimeout(timer);
  }, [voice.cameraActive, voice.cameraLabel, voice.cameraStream]);

  if (!voice.busy || !voice.cameraActive) return null;

  const bottomPosition = barExpanded
    ? "bottom-[calc(max(var(--wapp-safe-area-bottom,0px),0.375rem)+6.5rem)] sm:bottom-[calc(max(var(--wapp-safe-area-bottom,0px),0.375rem)+4.25rem)]"
    : "bottom-[max(var(--wapp-safe-area-bottom,0px),0.75rem)]";

  if (voice.cameraPreviewMinimized) {
    return (
      <div role="region" aria-label="Live camera preview"
        className={`clanky-live-camera-pip absolute right-[max(var(--wapp-safe-area-right,0px),0.75rem)] ${bottomPosition} z-30 inline-flex items-center gap-1 rounded-full border px-2 py-1`}>
        <button type="button"
          className="inline-flex h-8 items-center gap-1.5 rounded-full px-2 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
          title="Show camera preview" aria-label="Show camera preview"
          onClick={voice.toggleCameraPreviewMinimized}>
          <span aria-hidden="true" className="h-2 w-2 rounded-full bg-emerald-500 motion-safe:animate-pulse" />
          <VideoCameraIcon size="h-3.5 w-3.5" />
          <span>Camera</span>
        </button>
        {voice.canSwitchCamera ? <button type="button"
          className="inline-flex h-8 w-8 items-center justify-center rounded-full transition hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10"
          title="Next camera" aria-label="Next camera"
          disabled={voice.cameraSwitching}
          onClick={() => void voice.switchCamera()}>
          <SwitchCameraIcon size="h-3.5 w-3.5" />
        </button> : null}
        <button type="button"
          className="inline-flex h-8 w-8 items-center justify-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
          title="Turn off Live camera" aria-label="Turn off Live camera"
          onClick={() => void voice.toggleCamera()}>
          <CloseIcon size="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div role="region" aria-label="Live camera preview"
      className={`clanky-live-camera-pip absolute right-[max(var(--wapp-safe-area-right,0px),0.75rem)] ${bottomPosition} z-30 w-44 overflow-hidden rounded-xl border sm:w-56`}>
      <div className="relative aspect-[4/3] w-full bg-slate-950">
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          className={`h-full w-full object-cover ${voice.cameraMirrored ? "-scale-x-100" : ""}`}
        />
        {showCameraName && voice.cameraLabel ? (
          <div role="status" aria-live="polite"
            className="pointer-events-none absolute top-2 left-2 max-w-[calc(100%-1rem)] truncate rounded-full bg-slate-950/75 px-2.5 py-0.5 text-[11px] font-medium text-white backdrop-blur-sm">
            {voice.cameraLabel}
          </div>
        ) : null}
        <div className="absolute right-1.5 bottom-1.5 flex items-center gap-1">
          {voice.canSwitchCamera ? (
            <button type="button" className={PIP_OVERLAY_BUTTON_CLASS_NAME}
              title="Next camera" aria-label="Next camera"
              disabled={voice.cameraSwitching}
              onClick={() => void voice.switchCamera()}>
              <SwitchCameraIcon size="h-4 w-4" />
            </button>
          ) : null}
          <button type="button" className={PIP_OVERLAY_BUTTON_CLASS_NAME}
            title="Hide camera preview" aria-label="Hide camera preview"
            onClick={voice.toggleCameraPreviewMinimized}>
            <svg aria-hidden="true" className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="m6 9 6 6 6-6" />
            </svg>
          </button>
          <button type="button" className={PIP_OVERLAY_BUTTON_CLASS_NAME}
            title="Turn off Live camera" aria-label="Turn off Live camera"
            onClick={() => void voice.toggleCamera()}>
            <CloseIcon size="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
