import { useCallback, useEffect, useRef, useState } from "react";
import { PendingFile, WorkspacePreviewFrame, type WorkspacePreviewProps } from "./image-preview-panel";

const CREDENTIAL_RENEWAL_LEAD_MS = 10_000;

interface WorkspaceVideoPreviewPanelProps extends WorkspacePreviewProps {
  videoPreviewUrl: string | null;
  videoPreviewUrlExpiresAt: number | null;
  onRenewVideoPreviewUrl: () => Promise<boolean>;
}

export function WorkspaceVideoPreviewPanel({
  videoPreviewUrl,
  videoPreviewUrlExpiresAt,
  onRenewVideoPreviewUrl,
  ...preview
}: WorkspaceVideoPreviewPanelProps) {
  const { filePath, pendingFilePath, loading } = preview;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const activeVideoUrlRef = useRef<string | null>(null);
  const playbackIntentRef = useRef(false);
  const renewalPromiseRef = useRef<Promise<boolean> | null>(null);
  const onRenewVideoPreviewUrlRef = useRef(onRenewVideoPreviewUrl);
  const [failedStream, setFailedStream] = useState<{ url: string | null; message: string } | null>(null);
  const playbackError = failedStream?.url === videoPreviewUrl ? failedStream.message : null;
  const setPlaybackError = useCallback((message: string | null) => {
    if (activeVideoUrlRef.current !== videoPreviewUrl) return;
    setFailedStream(message === null ? null : { url: videoPreviewUrl, message });
  }, [videoPreviewUrl]);
  const [renewing, setRenewing] = useState(false);
  onRenewVideoPreviewUrlRef.current = onRenewVideoPreviewUrl;

  const renewVideoPreviewUrl = useCallback(async (): Promise<boolean> => {
    if (renewalPromiseRef.current) {
      return await renewalPromiseRef.current;
    }

    setRenewing(true);
    const renewalPromise = (async () => {
      try {
        const renewed = await onRenewVideoPreviewUrlRef.current();
        if (renewed) {
          setPlaybackError(null);
        } else {
          setPlaybackError(
            "The secure video stream could not be renewed. Refresh the video or download the file.",
          );
        }
        return renewed;
      } catch (error) {
        setPlaybackError(
          `The secure video stream could not be renewed: ${String(error)}. Refresh the video or download the file.`,
        );
        return false;
      } finally {
        renewalPromiseRef.current = null;
        setRenewing(false);
      }
    })();
    renewalPromiseRef.current = renewalPromise;
    return await renewalPromise;
  }, [setPlaybackError]);

  useEffect(() => {
    const video = videoRef.current;
    if (!videoPreviewUrl) {
      activeVideoUrlRef.current = null;
      return;
    }
    if (!video) {
      return;
    }

    const previousUrl = activeVideoUrlRef.current;
    const preservePlayback = previousUrl !== null
      && video.currentSrc === new URL(previousUrl, document.baseURI).href;
    const playbackPosition = preservePlayback && Number.isFinite(video.currentTime)
      ? video.currentTime
      : null;
    const wasPlaying = preservePlayback && playbackIntentRef.current;
    const restorePlayback = () => {
      if (playbackPosition !== null) {
        const lastSeekableTime = Number.isFinite(video.duration)
          ? Math.max(0, video.duration - 0.05)
          : playbackPosition;
        video.currentTime = Math.min(playbackPosition, lastSeekableTime);
        if (wasPlaying) {
          void video.play().catch((error: unknown) => {
            setPlaybackError(`The video stream was renewed but playback could not resume: ${String(error)}.`);
          });
        }
      }
      setPlaybackError(null);
    };

    video.addEventListener("loadedmetadata", restorePlayback, { once: true });
    activeVideoUrlRef.current = videoPreviewUrl;
    video.src = videoPreviewUrl;
    video.load();
    return () => {
      video.removeEventListener("loadedmetadata", restorePlayback);
    };
  }, [setPlaybackError, videoPreviewUrl]);

  useEffect(() => {
    if (!videoPreviewUrl || videoPreviewUrlExpiresAt === null) {
      return;
    }
    const renewInMs = Math.max(
      0,
      videoPreviewUrlExpiresAt - Date.now() - CREDENTIAL_RENEWAL_LEAD_MS,
    );
    const timer = window.setTimeout(() => {
      void renewVideoPreviewUrl();
    }, renewInMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [renewVideoPreviewUrl, videoPreviewUrl, videoPreviewUrlExpiresAt]);

  useEffect(() => {
    if (!videoPreviewUrl || videoPreviewUrlExpiresAt === null) {
      return;
    }
    const refreshIfExpiring = () => {
      if (
        document.visibilityState === "visible"
        && Date.now() >= videoPreviewUrlExpiresAt - CREDENTIAL_RENEWAL_LEAD_MS
      ) {
        void renewVideoPreviewUrl();
      }
    };
    document.addEventListener("visibilitychange", refreshIfExpiring);
    return () => {
      document.removeEventListener("visibilitychange", refreshIfExpiring);
    };
  }, [renewVideoPreviewUrl, videoPreviewUrl, videoPreviewUrlExpiresAt]);

  const handlePlaybackError = useCallback(() => {
    if (
      videoPreviewUrlExpiresAt !== null
      && Date.now() >= videoPreviewUrlExpiresAt - CREDENTIAL_RENEWAL_LEAD_MS
    ) {
      void renewVideoPreviewUrl();
      return;
    }
    setPlaybackError(
      "This video could not be played in the browser. Use Download selected file to open it with another media player.",
    );
  }, [renewVideoPreviewUrl, setPlaybackError, videoPreviewUrlExpiresAt]);

  return (
    <WorkspacePreviewFrame
      {...preview}
      media="video"
      renewalStatus={renewing ? "Refreshing secure video stream..." : null}
    >
      <div className="min-h-0 flex-1 overflow-auto bg-gray-50 p-4 dark:bg-neutral-950">
        {loading && pendingFilePath ? (
          <PendingFile path={pendingFilePath} noun="video" />
        ) : playbackError ? (
          <div role="alert" className="flex h-full items-center justify-center px-6 text-center text-sm text-gray-600 dark:text-gray-300">
            {playbackError}
          </div>
        ) : videoPreviewUrl && filePath ? (
          <div className="flex h-full min-h-0 items-center justify-center">
            <video
              ref={videoRef}
              controls
              playsInline
              preload="metadata"
              aria-label={`Video preview: ${filePath}`}
              onError={handlePlaybackError}
              onPlay={() => {
                playbackIntentRef.current = true;
              }}
              onPause={(event) => {
                if (!event.currentTarget.error && !event.currentTarget.ended) {
                  playbackIntentRef.current = false;
                }
              }}
              onEnded={() => {
                playbackIntentRef.current = false;
              }}
              className="h-full w-full bg-black object-contain"
            />
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-gray-500 dark:text-gray-400">
            Select a video file from the explorer to preview it.
          </div>
        )}
      </div>
    </WorkspacePreviewFrame>
  );
}
