/**
 * Idle sidebar launcher and shared sidebar/floating Live controls.
 */

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button, FloatingPanel, type SidebarAction } from "@pablozaiden/webapp/web";
import type { UseLiveVoiceResult } from "../../hooks/useLiveVoice";
import type {
  LiveVoiceNativePermissionStatus,
  LiveVoiceShareableSources,
} from "../../lib/live-voice-native-bridge";
import { CloseIcon, MicrophoneIcon, RefreshIcon, SwitchCameraIcon, VideoCameraIcon } from "../common";

const CONTROL_BUTTON_CLASS_NAME = "wapp-action-menu-trigger wapp-action-menu-trigger-compact h-11 w-11 shrink-0";
const PIP_OVERLAY_BUTTON_CLASS_NAME =
  "inline-flex h-8 w-8 items-center justify-center rounded-full bg-slate-950/70 text-white backdrop-blur-sm transition hover:bg-slate-950/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 disabled:opacity-50";
const MENU_ITEM_CLASS_NAME =
  "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10";

function ScreenShareIcon({ size = "h-4 w-4" }: { size?: string }) {
  return (
    <svg aria-hidden="true" className={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
      <rect x="2" y="4" width="20" height="13" rx="2" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M8 21h8m-4-4v4" />
    </svg>
  );
}

function AppAudioIcon({ size = "h-4 w-4" }: { size?: string }) {
  return (
    <svg aria-hidden="true" className={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M4 13a8 8 0 0 1 16 0" />
      <rect x="3" y="13" width="3.5" height="6" rx="1.5" />
      <rect x="17.5" y="13" width="3.5" height="6" rx="1.5" />
    </svg>
  );
}

function CheckMark() {
  return (
    <svg aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="m5 13 4 4L19 7" />
    </svg>
  );
}

function AppIconBadge({
  iconDataUrl,
  fallback,
}: {
  iconDataUrl?: string;
  fallback: ReactNode;
}) {
  if (!iconDataUrl) return <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">{fallback}</span>;
  return <img src={iconDataUrl} alt="" className="h-4 w-4 shrink-0 rounded-sm object-contain" />;
}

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
  const level = quiet || voice.speaking ? 0 : Math.max(0, Math.min(1, voice.inputLevel));
  const barProfiles = [
    { base: 4, span: 10 },
    { base: 6, span: 13 },
    { base: 7, span: 12 },
    { base: 5, span: 10 },
  ];
  return (
    <span aria-hidden="true" className={`inline-flex h-5 w-5 items-center justify-center gap-0.5 ${quiet ? "opacity-50" : ""}`}>
      {barProfiles.map((profile, index) => {
        const height = voice.speaking
          ? (index === 0 ? 6 : index === 1 ? 12 : index === 2 ? 15 : 9)
          : Math.round(profile.base + level * profile.span);
        return (
          <span
            key={index}
            className={`w-0.5 rounded-sm bg-current transition-[height] duration-75 ${voice.speaking ? "motion-safe:animate-bounce" : ""}`}
            style={{ height: `${height}px`, animationDelay: voice.speaking ? `${index * 100}ms` : undefined }}
          />
        );
      })}
    </span>
  );
}

function voiceStatusLabel(voice: UseLiveVoiceResult): string {
  const base = voice.status === "connecting" ? "Connecting"
    : voice.status === "closing" ? "Ending"
    : voice.restarting ? "Starting new conversation"
    : voice.muted ? "Muted"
    : voice.speaking ? "Speaking"
    : voice.paused ? "Standby"
    : voice.processing ? "Processing"
    : "Listening";
  const parts = [base];
  if (voice.appAudioActive && voice.appAudioLabel) parts.push(voice.appAudioLabel);
  if (voice.cameraActive && voice.videoSource === "screen") parts.push("Screen");
  return parts.join(" · ");
}

function NativeScreenPermissionActions({
  permission,
  onRequest,
  onOpenSettings,
}: {
  permission: LiveVoiceNativePermissionStatus;
  onRequest: () => Promise<void>;
  onOpenSettings: () => Promise<void>;
}) {
  return (
    <div className="space-y-2 py-1">
      <p className="m-0 text-xs font-medium text-amber-600 dark:text-amber-400">
        Screen Recording permission required
      </p>
      <div className="flex flex-wrap gap-1.5">
        {permission.canRequest ? (
          <Button type="button" size="sm" variant="primary" onClick={() => void onRequest()}>
            Allow Screen Recording
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="ghost" onClick={() => void onOpenSettings()}>
          Open System Settings
        </Button>
      </div>
    </div>
  );
}

function LiveVideoSourceMenu({ voice }: { voice: UseLiveVoiceResult }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [permission, setPermission] = useState<LiveVoiceNativePermissionStatus | null>(null);
  const [sources, setSources] = useState<LiveVoiceShareableSources | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const refreshSeqRef = useRef(0);
  const menuId = useId();
  const { appAudioNative, checkNativeScreenPermission, listNativeMediaSources } = voice;

  const refreshNative = useCallback(async () => {
    if (!appAudioNative) return;
    const seq = ++refreshSeqRef.current;
    setLoading(true);
    try {
      const perm = await checkNativeScreenPermission();
      if (refreshSeqRef.current !== seq) return;
      setPermission(perm);
      if (perm?.granted) {
        const nextSources = await listNativeMediaSources();
        if (refreshSeqRef.current !== seq) return;
        setSources(nextSources);
      } else {
        setSources(null);
      }
    } finally {
      if (refreshSeqRef.current === seq) setLoading(false);
    }
  }, [appAudioNative, checkNativeScreenPermission, listNativeMediaSources]);

  useEffect(() => {
    if (!open || !appAudioNative) return;
    void refreshNative();
  }, [open, appAudioNative, refreshNative]);

  const disabled = voice.cameraSwitching || voice.restarting;
  const triggerLabel = voice.cameraActive
    ? voice.videoSource === "screen"
      ? "Change or stop Live screen share"
      : "Change or stop Live camera"
    : "Choose Live video source";

  if (!voice.screenShareSupported) {
    const simpleLabel = voice.cameraActive ? "Turn off Live camera" : "Turn on Live camera";
    return (
      <button type="button"
        className={`${CONTROL_BUTTON_CLASS_NAME} ${voice.cameraActive ? "clanky-live-camera-active" : ""}`}
        title={simpleLabel} aria-label={simpleLabel} aria-pressed={voice.cameraActive}
        disabled={disabled}
        onClick={() => void voice.toggleCamera()}>
        <span aria-hidden="true" className="inline-flex"><VideoCameraIcon /></span>
      </button>
    );
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${CONTROL_BUTTON_CLASS_NAME} ${voice.cameraActive ? "clanky-live-camera-active" : ""}`}
        title={triggerLabel}
        aria-label={triggerLabel}
        aria-pressed={voice.cameraActive}
        aria-expanded={open}
        aria-haspopup="true"
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
      >
        <span aria-hidden="true" className="inline-flex">
          {voice.videoSource === "screen" ? <ScreenShareIcon /> : <VideoCameraIcon />}
        </span>
      </button>
      <FloatingPanel
        open={open}
        anchorRef={triggerRef}
        onClose={() => setOpen(false)}
        ariaLabel="Live video source"
        role="group"
        id={menuId}
        placement="top-end"
        focusSelector="[data-live-video-panel]"
        restoreFocusOnClose
        className="clanky-composer-panel max-h-[min(24rem,calc(100vh-1rem))] w-[min(19rem,calc(100vw-1rem))] overflow-y-auto rounded-lg border p-2.5"
      >
        <div data-live-video-panel tabIndex={-1} className="space-y-2.5 outline-none">
          <div className="flex items-center justify-between gap-2">
            <p className="clanky-composer-label m-0 text-[11px] font-medium uppercase tracking-wide">Video</p>
            {voice.appAudioNative ? (
              <button
                type="button"
                className="inline-flex h-6 w-6 items-center justify-center rounded transition hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10"
                title="Refresh sources"
                aria-label="Refresh video sources"
                disabled={loading}
                onClick={() => void refreshNative()}
              >
                <RefreshIcon size="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>

          {voice.appAudioNative && !voice.cameraActive && voice.lastSessionVideo && voice.lastSessionVideo.kind !== "camera" ? (
            <button
              type="button"
              className={`${MENU_ITEM_CLASS_NAME} bg-black/5 font-medium dark:bg-white/10`}
              disabled={disabled}
              onClick={() => { setOpen(false); void voice.resumeLastVideo(); }}
            >
              <span className="flex min-w-0 items-center gap-2">
                {voice.lastSessionVideo.kind === "window" ? (
                  <AppIconBadge
                    iconDataUrl={voice.lastSessionVideo.iconDataUrl}
                    fallback={<ScreenShareIcon size="h-3.5 w-3.5" />}
                  />
                ) : (
                  <ScreenShareIcon size="h-3.5 w-3.5" />
                )}
                <span className="truncate">Resume {voice.lastSessionVideo.label}</span>
              </span>
            </button>
          ) : null}

          <div className="space-y-0.5">
            <button
              type="button"
              className={MENU_ITEM_CLASS_NAME}
              disabled={disabled}
              onClick={() => { setOpen(false); void voice.enableCamera(); }}
            >
              <span className="flex min-w-0 items-center gap-2">
                <VideoCameraIcon size="h-3.5 w-3.5" />
                <span className="truncate">Camera</span>
              </span>
              {voice.cameraActive && voice.videoSource === "camera" ? <CheckMark /> : null}
            </button>

            {!voice.appAudioNative ? (
              <button
                type="button"
                className={MENU_ITEM_CLASS_NAME}
                disabled={disabled}
                onClick={() => { setOpen(false); void voice.enableBrowserScreenShare(); }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ScreenShareIcon size="h-3.5 w-3.5" />
                  <span className="truncate">Share screen</span>
                </span>
                {voice.cameraActive && voice.videoSource === "screen" ? <CheckMark /> : null}
              </button>
            ) : null}
          </div>

          {voice.appAudioNative ? (
            permission && !permission.granted ? (
              <NativeScreenPermissionActions
                permission={permission}
                onRequest={async () => {
                  await voice.requestNativeScreenPermission();
                  await refreshNative();
                }}
                onOpenSettings={voice.openNativeScreenSettings}
              />
            ) : loading && !sources ? (
              <p className="m-0 py-1 text-xs text-slate-500 dark:text-slate-400">Loading displays…</p>
            ) : (
              <>
                {sources && sources.displays.length > 0 ? (
                  <div className="space-y-0.5">
                    <p className="clanky-composer-label m-0 px-2.5 text-[11px] font-medium uppercase tracking-wide">Displays</p>
                    {sources.displays.map((display) => (
                      <button
                        key={display.id}
                        type="button"
                        className={MENU_ITEM_CLASS_NAME}
                        disabled={disabled}
                        onClick={() => {
                          setOpen(false);
                          void voice.enableNativeScreenShare(
                            { kind: "display", displayId: display.id },
                            { kind: "display", displayId: display.id, label: display.name },
                          );
                        }}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <ScreenShareIcon size="h-3.5 w-3.5" />
                          <span className="truncate">{display.name}</span>
                        </span>
                        <span className="shrink-0 text-[11px] text-slate-500 dark:text-slate-400">
                          {display.width}×{display.height}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
                {sources && sources.windows.length > 0 ? (
                  <div className="space-y-0.5">
                    <p className="clanky-composer-label m-0 px-2.5 text-[11px] font-medium uppercase tracking-wide">Windows</p>
                    {sources.windows.map((win) => (
                      <button
                        key={win.id}
                        type="button"
                        className={MENU_ITEM_CLASS_NAME}
                        disabled={disabled}
                        onClick={() => {
                          setOpen(false);
                          void voice.enableNativeScreenShare(
                            { kind: "window", windowId: win.id },
                            {
                              kind: "window",
                              windowId: win.id,
                              bundleId: win.bundleId,
                              appName: win.appName,
                              title: win.title,
                              label: `${win.appName} — ${win.title}`,
                              iconDataUrl: win.iconDataUrl,
                            },
                          );
                        }}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <AppIconBadge
                            iconDataUrl={win.iconDataUrl}
                            fallback={<ScreenShareIcon size="h-3.5 w-3.5" />}
                          />
                          <span className="min-w-0 truncate">
                            <span className="font-medium">{win.appName}</span>
                            {win.title ? <span className="text-slate-500 dark:text-slate-400"> · {win.title}</span> : null}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </>
            )
          ) : null}

          {voice.cameraActive ? (
            <div className="border-t pt-1.5" style={{ borderColor: "var(--wapp-border-soft)" }}>
              <button
                type="button"
                className={`${MENU_ITEM_CLASS_NAME} text-rose-600 dark:text-rose-400`}
                onClick={() => { setOpen(false); void voice.disableVideo(); }}
              >
                <span>Turn off video</span>
              </button>
            </div>
          ) : null}
        </div>
      </FloatingPanel>
    </>
  );
}

function LiveAppAudioMenu({ voice }: { voice: UseLiveVoiceResult }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [permission, setPermission] = useState<LiveVoiceNativePermissionStatus | null>(null);
  const [sources, setSources] = useState<LiveVoiceShareableSources | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const refreshSeqRef = useRef(0);
  const menuId = useId();
  const { appAudioNative, checkNativeScreenPermission, listNativeMediaSources } = voice;

  const refreshNative = useCallback(async () => {
    if (!appAudioNative) return;
    const seq = ++refreshSeqRef.current;
    setLoading(true);
    try {
      const perm = await checkNativeScreenPermission();
      if (refreshSeqRef.current !== seq) return;
      setPermission(perm);
      if (perm?.granted) {
        const nextSources = await listNativeMediaSources();
        if (refreshSeqRef.current !== seq) return;
        setSources(nextSources);
      } else {
        setSources(null);
      }
    } finally {
      if (refreshSeqRef.current === seq) setLoading(false);
    }
  }, [appAudioNative, checkNativeScreenPermission, listNativeMediaSources]);

  useEffect(() => {
    if (!open || !appAudioNative) return;
    void refreshNative();
  }, [open, appAudioNative, refreshNative]);

  const disabled = voice.appAudioSwitching || voice.restarting;
  const triggerLabel = voice.appAudioActive && voice.appAudioLabel
    ? `App audio: ${voice.appAudioLabel}`
    : "Listen to app audio";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${CONTROL_BUTTON_CLASS_NAME} ${voice.appAudioActive ? "clanky-live-camera-active" : ""}`}
        title={triggerLabel}
        aria-label={triggerLabel}
        aria-pressed={voice.appAudioActive}
        aria-expanded={open}
        aria-haspopup="true"
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
      >
        <span aria-hidden="true" className="inline-flex"><AppAudioIcon /></span>
      </button>
      <FloatingPanel
        open={open}
        anchorRef={triggerRef}
        onClose={() => setOpen(false)}
        ariaLabel="Live application audio"
        role="group"
        id={menuId}
        placement="top-end"
        focusSelector="[data-live-app-audio-panel]"
        restoreFocusOnClose
        className="clanky-composer-panel max-h-[min(24rem,calc(100vh-1rem))] w-[min(19rem,calc(100vw-1rem))] overflow-y-auto rounded-lg border p-2.5"
      >
        <div data-live-app-audio-panel tabIndex={-1} className="space-y-2.5 outline-none">
          <div className="flex items-center justify-between gap-2">
            <p className="clanky-composer-label m-0 text-[11px] font-medium uppercase tracking-wide">App audio</p>
            {voice.appAudioNative ? (
              <button
                type="button"
                className="inline-flex h-6 w-6 items-center justify-center rounded transition hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10"
                title="Refresh apps"
                aria-label="Refresh running apps"
                disabled={loading}
                onClick={() => void refreshNative()}
              >
                <RefreshIcon size="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>

          {voice.appAudioNative && !voice.appAudioActive && voice.lastSessionAppAudio ? (
            <button
              type="button"
              className={`${MENU_ITEM_CLASS_NAME} bg-black/5 font-medium dark:bg-white/10`}
              disabled={disabled}
              onClick={() => { setOpen(false); void voice.resumeLastAppAudio(); }}
            >
              <span className="flex min-w-0 items-center gap-2">
                <AppIconBadge
                  iconDataUrl={voice.lastSessionAppAudio.iconDataUrl}
                  fallback={<AppAudioIcon size="h-3.5 w-3.5" />}
                />
                <span className="truncate">Resume {voice.lastSessionAppAudio.name}</span>
              </span>
            </button>
          ) : null}

          {voice.appAudioNative ? (
            permission && !permission.granted ? (
              <NativeScreenPermissionActions
                permission={permission}
                onRequest={async () => {
                  await voice.requestNativeScreenPermission();
                  await refreshNative();
                }}
                onOpenSettings={voice.openNativeScreenSettings}
              />
            ) : loading && !sources ? (
              <p className="m-0 py-1 text-xs text-slate-500 dark:text-slate-400">Loading apps…</p>
            ) : sources && sources.apps.length > 0 ? (
              <div className="space-y-0.5">
                {sources.apps.map((app) => {
                  const selected = voice.appAudioActive && voice.appAudioPid === app.pid;
                  return (
                    <button
                      key={app.pid}
                      type="button"
                      className={MENU_ITEM_CLASS_NAME}
                      disabled={disabled}
                      onClick={() => {
                        setOpen(false);
                        void voice.enableNativeAppAudio(app.pid, {
                          bundleId: app.bundleId,
                          name: app.name,
                          iconDataUrl: app.iconDataUrl,
                        });
                      }}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <AppIconBadge
                          iconDataUrl={app.iconDataUrl}
                          fallback={<AppAudioIcon size="h-3.5 w-3.5" />}
                        />
                        <span className="truncate">{app.name}</span>
                      </span>
                      {selected ? <CheckMark /> : null}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="m-0 py-1 text-xs text-slate-500 dark:text-slate-400">No apps available</p>
            )
          ) : (
            <button
              type="button"
              className={MENU_ITEM_CLASS_NAME}
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                void voice.enableBrowserDisplayAudio();
              }}
            >
              <span className="truncate">Share tab or system audio</span>
              {voice.appAudioActive ? <CheckMark /> : null}
            </button>
          )}

          {voice.appAudioActive ? (
            <div className="border-t pt-1.5" style={{ borderColor: "var(--wapp-border-soft)" }}>
              <button
                type="button"
                className={`${MENU_ITEM_CLASS_NAME} text-rose-600 dark:text-rose-400`}
                onClick={() => { setOpen(false); void voice.disableAppAudio(); }}
              >
                <span>Stop app audio</span>
              </button>
            </div>
          ) : null}
        </div>
      </FloatingPanel>
    </>
  );
}

export function buildVoiceLauncherActions(
  voice: UseLiveVoiceResult,
  onConfigure: () => void,
  unavailableLabel = "Configure Live voice",
): SidebarAction[] {
  if (voice.busy) return [];
  const label = voice.available ? "Start Live voice" : unavailableLabel;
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
  const placementLabel = expanded ? "Minimize Live voice to sidebar" : "Expand Live voice";
  const title = voice.mode === "chat" && voice.chatName ? `Live · ${voice.chatName}` : "Live";
  const resumeTargets: string[] = [];
  if (voice.appAudioNative && !voice.appAudioActive && voice.lastSessionAppAudio) {
    resumeTargets.push(voice.lastSessionAppAudio.name);
  }
  if (
    !voice.cameraActive
    && voice.lastSessionVideo
    && (voice.lastSessionVideo.kind === "camera" ? voice.videoSupported : voice.appAudioNative)
  ) {
    resumeTargets.push(voice.lastSessionVideo.label);
  }
  const resumeLabel = resumeTargets.length > 0 ? `Resume ${resumeTargets.join(" · ")}` : null;
  return (
    <div role="group" aria-label="Live voice controls"
      className={`flex min-w-0 items-center ${expanded
        ? "clanky-live-voice-bar absolute inset-x-0 bottom-0 min-h-14 flex-wrap gap-x-1.5 gap-y-1 rounded-none border-t pt-1.5 pb-[max(var(--wapp-safe-area-bottom),0.375rem)] pl-[max(var(--wapp-main-safe-area-left),0.75rem)] pr-[max(var(--wapp-safe-area-right),0.75rem)] sm:min-h-[var(--wapp-sidebar-tabs-height)]"
        : "flex-wrap gap-1.5 p-1.5"}`}>
      <span className="inline-flex shrink-0"><VoiceIndicator voice={voice} /></span>
      <div className={`min-w-24 flex-1 ${expanded ? "sm:flex-none sm:max-w-56" : ""}`} role="status">
        <span title={title} className="block truncate text-xs font-semibold">{title}</span>
        <span title={status} className="block truncate text-xs text-slate-500 dark:text-slate-400">{status}</span>
      </div>
      {expanded ? <p role="status" title={voice.intention ?? undefined}
        className="order-last m-0 min-h-8 w-full break-words text-xs leading-4 text-slate-500 sm:order-none sm:min-h-0 sm:w-auto sm:min-w-0 sm:flex-1 dark:text-slate-400">
        {voice.intention}
      </p> : null}
      {!expanded && voice.status === "active" && resumeLabel ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          title={resumeLabel}
          disabled={voice.appAudioSwitching || voice.cameraSwitching || voice.restarting}
          onClick={() => void voice.resumeLastSessionMedia()}
          className="w-full justify-center truncate rounded-full border border-black/15 bg-black/5 px-2.5 text-xs dark:border-white/15 dark:bg-white/10"
        >
          {resumeLabel}
        </Button>
      ) : null}
      <div className="flex shrink-0 items-center gap-1.5">
        {expanded && voice.status === "active" && resumeLabel ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            title={resumeLabel}
            disabled={voice.appAudioSwitching || voice.cameraSwitching || voice.restarting}
            onClick={() => void voice.resumeLastSessionMedia()}
            className="max-w-44 truncate rounded-full border border-black/15 bg-black/5 px-2.5 text-xs dark:border-white/15 dark:bg-white/10"
          >
            {resumeLabel}
          </Button>
        ) : null}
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
        {voice.status === "active" && voice.appAudioSupported ? <LiveAppAudioMenu voice={voice} /> : null}
        {voice.status === "active" && voice.videoSupported ? <LiveVideoSourceMenu voice={voice} /> : null}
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

  const isScreen = voice.videoSource === "screen";
  const regionLabel = isScreen ? "Live screen preview" : "Live camera preview";
  const offLabel = isScreen ? "Stop sharing screen" : "Turn off Live camera";
  const bottomPosition = barExpanded
    ? "bottom-[calc(max(var(--wapp-safe-area-bottom,0px),0.375rem)+9rem)] sm:bottom-[calc(max(var(--wapp-safe-area-bottom,0px),0.375rem)+4.25rem)]"
    : "bottom-[max(var(--wapp-safe-area-bottom,0px),0.75rem)]";

  if (voice.cameraPreviewMinimized) {
    return (
      <div role="region" aria-label={regionLabel}
        className={`clanky-live-camera-pip absolute right-[max(var(--wapp-safe-area-right,0px),0.75rem)] ${bottomPosition} z-30 inline-flex items-center gap-1 rounded-full border px-2 py-1`}>
        <button type="button"
          className="inline-flex h-8 items-center gap-1.5 rounded-full px-2 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
          title={isScreen ? "Show screen preview" : "Show camera preview"}
          aria-label={isScreen ? "Show screen preview" : "Show camera preview"}
          onClick={voice.toggleCameraPreviewMinimized}>
          <span aria-hidden="true" className="h-2 w-2 rounded-full bg-emerald-500 motion-safe:animate-pulse" />
          {isScreen ? <ScreenShareIcon size="h-3.5 w-3.5" /> : <VideoCameraIcon size="h-3.5 w-3.5" />}
          <span>{isScreen ? "Screen" : "Camera"}</span>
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
          title={offLabel} aria-label={offLabel}
          onClick={() => void voice.disableVideo()}>
          <CloseIcon size="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div role="region" aria-label={regionLabel}
      className={`clanky-live-camera-pip absolute right-[max(var(--wapp-safe-area-right,0px),0.75rem)] ${bottomPosition} z-30 ${isScreen ? "w-52 sm:w-64" : "w-44 sm:w-56"} overflow-hidden rounded-xl border`}>
      <div className={`relative ${isScreen ? "aspect-video" : "aspect-[4/3]"} w-full bg-slate-950`}>
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          className={`h-full w-full ${isScreen ? "object-contain" : "object-cover"} ${voice.cameraMirrored ? "-scale-x-100" : ""}`}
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
            title={isScreen ? "Hide screen preview" : "Hide camera preview"}
            aria-label={isScreen ? "Hide screen preview" : "Hide camera preview"}
            onClick={voice.toggleCameraPreviewMinimized}>
            <svg aria-hidden="true" className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="m6 9 6 6 6-6" />
            </svg>
          </button>
          <button type="button" className={PIP_OVERLAY_BUTTON_CLASS_NAME}
            title={offLabel} aria-label={offLabel}
            onClick={() => void voice.disableVideo()}>
            <CloseIcon size="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
