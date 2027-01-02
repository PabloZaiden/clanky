import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { defaultUrlTransform } from "react-markdown";
import { useWebAppRuntime, type WebAppResourceUrl } from "@pablozaiden/webapp/web";
import {
  getFileExplorerImagePreviewResource,
  getFileExplorerVideoPreviewUrl,
  type FileExplorerTarget,
} from "../../hooks/workspaceFileActions";
import { getBrowserImageMimeType } from "../../utils/workspace-file-images";
import { getBrowserVideoMimeType } from "../../utils/workspace-file-videos";
import { ImageViewerModal } from "../ImageViewerModal";
import type { TranscriptFileLinkContext, TranscriptFileLinkTarget } from "./types";
import { useViewportVisibility } from "./use-viewport-visibility";

const CREDENTIAL_RENEWAL_LEAD_MS = 10_000;
const FILE_URL_PATTERN = /^file:\/\/(?:localhost)?(\/.*)$/i;
const EXTERNAL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z\d+.-]*:/;

const SVG_PREVIEW_BACKGROUND = {
  backgroundColor: "#fff",
  backgroundImage: "conic-gradient(#d1d5db 25%, #fff 0 50%, #d1d5db 0 75%, #fff 0)",
  backgroundSize: "16px 16px",
};

export interface ResolvedMarkdownMediaTarget {
  kind: "image" | "video";
  mimeType: string;
  target: TranscriptFileLinkTarget;
  displayName: string;
  displayPath: string;
}

function normalizePosixPath(value: string): string {
  const isAbsolute = value.startsWith("/");
  const segments = value.split("/");
  const resolved: string[] = [];

  for (const segment of segments) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      const previous = resolved[resolved.length - 1];
      if (previous && previous !== "..") {
        resolved.pop();
        continue;
      }
      if (!isAbsolute) {
        resolved.push(segment);
      }
      continue;
    }
    resolved.push(segment);
  }

  const joined = resolved.join("/");
  if (isAbsolute) {
    return joined ? `/${joined}` : "/";
  }
  return joined || ".";
}

function parentDirectory(absolutePath: string): string {
  const lastSlash = absolutePath.lastIndexOf("/");
  if (lastSlash <= 0) {
    return "/";
  }
  return absolutePath.slice(0, lastSlash);
}

function basename(absolutePath: string): string {
  const lastSlash = absolutePath.lastIndexOf("/");
  return lastSlash >= 0 ? absolutePath.slice(lastSlash + 1) : absolutePath;
}

function relativePosixPath(from: string, to: string): string {
  const fromSegments = from === "/" ? [] : from.split("/").filter(Boolean);
  const toSegments = to === "/" ? [] : to.split("/").filter(Boolean);
  const maxShared = Math.min(fromSegments.length, toSegments.length);
  let shared = 0;

  while (shared < maxShared && fromSegments[shared] === toSegments[shared]) {
    shared += 1;
  }

  const up = fromSegments.slice(shared).map(() => "..");
  const down = toSegments.slice(shared);
  const combined = [...up, ...down];
  return combined.length > 0 ? combined.join("/") : ".";
}

function extractLocalFileUrlPath(value: string): string | null {
  const match = FILE_URL_PATTERN.exec(value);
  return match?.[1] ?? null;
}

export function transformMarkdownMediaUrl(url: string, key: string): string {
  if (key === "src") {
    const filePath = extractLocalFileUrlPath(url.trim());
    if (filePath) {
      return filePath;
    }
  }
  return defaultUrlTransform(url);
}

export function resolveMarkdownMediaTarget(
  src: string | undefined,
  context: TranscriptFileLinkContext | undefined,
): ResolvedMarkdownMediaTarget | null {
  if (!src || !context) {
    return null;
  }

  const trimmed = src.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("?") || trimmed.startsWith("//")) {
    return null;
  }

  let candidatePath: string;
  if (/^file:/i.test(trimmed)) {
    const extracted = extractLocalFileUrlPath(trimmed);
    if (!extracted) {
      return null;
    }
    candidatePath = extracted;
  } else if (EXTERNAL_SCHEME_PATTERN.test(trimmed)) {
    return null;
  } else {
    candidatePath = trimmed;
  }

  const queryOrHashIndex = candidatePath.search(/[?#]/);
  const stripped = queryOrHashIndex >= 0 ? candidatePath.slice(0, queryOrHashIndex) : candidatePath;
  if (!stripped) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    decoded = stripped;
  }

  if (decoded.includes("\0") || decoded.includes("\r") || decoded.includes("\n")) {
    return null;
  }

  const normalizedRoot = normalizePosixPath(context.rootDirectory.trim());
  const isRootAbsolute = normalizedRoot.startsWith("/");
  const isCandidateAbsolute = decoded.startsWith("/");

  if (isCandidateAbsolute || isRootAbsolute) {
    const absolutePath = isCandidateAbsolute
      ? normalizePosixPath(decoded)
      : normalizePosixPath(`${normalizedRoot === "/" ? "" : normalizedRoot}/${decoded}`);

    if (!absolutePath || absolutePath === "/" || !absolutePath.startsWith("/")) {
      return null;
    }

    const imageMimeType = getBrowserImageMimeType(absolutePath);
    const videoMimeType = imageMimeType ? null : getBrowserVideoMimeType(absolutePath);
    const mimeType = imageMimeType ?? videoMimeType;
    if (!mimeType) {
      return null;
    }

    const fileName = basename(absolutePath);
    if (!fileName || fileName === "." || fileName === "..") {
      return null;
    }

    let target: TranscriptFileLinkTarget;
    if (isRootAbsolute) {
      const relative = relativePosixPath(normalizedRoot, absolutePath);
      const isOutsideRoot = relative === "."
        || relative === ".."
        || relative.startsWith("../");
      target = isOutsideRoot
        ? {
            kind: "file",
            path: fileName,
            startDirectory: parentDirectory(absolutePath),
          }
        : {
            kind: "file",
            path: relative,
            startDirectory: normalizedRoot,
          };
    } else {
      target = {
        kind: "file",
        path: fileName,
        startDirectory: parentDirectory(absolutePath),
      };
    }

    return {
      kind: imageMimeType ? "image" : "video",
      mimeType,
      target,
      displayName: fileName,
      displayPath: absolutePath,
    };
  }

  const normalizedRelative = normalizePosixPath(decoded);
  if (!normalizedRelative || normalizedRelative === "." || normalizedRelative === "..") {
    return null;
  }

  const imageMimeType = getBrowserImageMimeType(normalizedRelative);
  const videoMimeType = imageMimeType ? null : getBrowserVideoMimeType(normalizedRelative);
  const mimeType = imageMimeType ?? videoMimeType;
  if (!mimeType) {
    return null;
  }

  const fileName = basename(normalizedRelative);
  if (!fileName || fileName === "." || fileName === "..") {
    return null;
  }

  const displayPath = normalizedRoot === "."
    ? normalizedRelative
    : normalizePosixPath(`${normalizedRoot}/${normalizedRelative}`);

  return {
    kind: imageMimeType ? "image" : "video",
    mimeType,
    target: {
      kind: "file",
      path: normalizedRelative,
      startDirectory: normalizedRoot,
    },
    displayName: fileName,
    displayPath,
  };
}

function MediaUnavailable({
  kind,
  label,
  onRetry,
}: {
  kind: "image" | "video";
  label: string;
  onRetry: () => void;
}) {
  const statusLabel = kind === "image" ? "Image unavailable" : "Video unavailable";
  return (
    <span
      className="not-prose my-1.5 inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-[var(--wapp-border)] bg-[var(--wapp-surface)] px-3 py-1.5 text-sm text-[var(--wapp-muted)]"
      data-markdown-worker-media={kind}
      data-media-state="unavailable"
    >
      <span>{statusLabel}</span>
      {label ? (
        <span className="max-w-full truncate font-mono text-xs opacity-80" title={label}>
          {label}
        </span>
      ) : null}
      <button
        type="button"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onRetry();
        }}
        className="cursor-pointer text-xs font-medium text-[var(--wapp-primary)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--wapp-primary)]"
      >
        Retry
      </button>
    </span>
  );
}

function MediaLoading({ kind, label }: { kind: "image" | "video"; label: string }) {
  return (
    <span
      className="not-prose my-1.5 inline-flex max-w-full items-center gap-2 rounded-lg border border-[var(--wapp-border)] bg-[var(--wapp-surface)] px-3 py-2 text-xs text-[var(--wapp-muted)]"
      data-markdown-worker-media={kind}
      data-media-state="loading"
    >
      <span
        aria-hidden="true"
        className="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"
      />
      <span className="truncate">{label}</span>
    </span>
  );
}

function serializeExplorerTarget(target: FileExplorerTarget): string {
  return target.type === "workspace"
    ? `workspace:${target.id}`
    : `host:${target.kind}:${target.id}`;
}

function MarkdownWorkerImage({
  resolved,
  fileExplorerTarget,
  alt,
  title,
  interactive,
}: {
  resolved: ResolvedMarkdownMediaTarget;
  fileExplorerTarget: FileExplorerTarget;
  alt?: string;
  title?: string;
  interactive: boolean;
}) {
  const { ref, visible } = useViewportVisibility<HTMLSpanElement>();
  const runtime = useWebAppRuntime();
  const targetKey = serializeExplorerTarget(fileExplorerTarget);
  const identityKey = `${targetKey}|${resolved.target.startDirectory}|${resolved.target.path}|${runtime.scope}|${String(runtime.generation)}`;
  const [requestedKey, setRequestedKey] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [resource, setResource] = useState<{
    key: string;
    retry: number;
    url: string;
    mimeType: string;
  } | null>(null);
  const [failed, setFailed] = useState<{ key: string; retry: number } | null>(null);
  const [selected, setSelected] = useState(false);

  const current = resource?.key === identityKey && resource.retry === retry ? resource : null;
  const isUnavailable = failed?.key === identityKey && failed.retry === retry;
  const label = alt?.trim() || resolved.displayName;

  useEffect(() => {
    if (visible) {
      setRequestedKey(identityKey);
    }
  }, [identityKey, visible]);

  useEffect(() => {
    if (requestedKey !== identityKey || !runtime.ready || runtime.error) {
      return;
    }

    const controller = new AbortController();
    let loaded: WebAppResourceUrl | undefined;
    let objectUrl: string | undefined;

    void (async () => {
      try {
        loaded = await getFileExplorerImagePreviewResource(
          fileExplorerTarget,
          resolved.target.path,
          {
            startDirectory: resolved.target.startDirectory,
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) {
          return;
        }
        const response = await fetch(loaded.url, { signal: controller.signal });
        if (!response.ok) {
          throw new Error(`HTTP ${String(response.status)}`);
        }
        const blob = await response.blob();
        if (controller.signal.aborted) {
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setResource({
          key: identityKey,
          retry,
          url: objectUrl,
          mimeType: blob.type || resolved.mimeType,
        });
      } catch {
        if (!controller.signal.aborted) {
          setFailed({ key: identityKey, retry });
        }
      } finally {
        loaded?.dispose?.();
      }
    })();

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [
    fileExplorerTarget,
    identityKey,
    requestedKey,
    resolved.mimeType,
    resolved.target.path,
    resolved.target.startDirectory,
    retry,
    runtime.error,
    runtime.ready,
  ]);

  const handleRetry = useCallback(() => {
    setRequestedKey(identityKey);
    setRetry((value) => value + 1);
  }, [identityKey]);

  const isSvg = (current?.mimeType ?? resolved.mimeType) === "image/svg+xml";

  const imageElement = current ? (
    <img
      src={current.url}
      alt={alt ?? resolved.displayName}
      title={title}
      style={isSvg ? SVG_PREVIEW_BACKGROUND : undefined}
      className="m-0 block max-h-[28rem] max-w-full object-contain"
      onError={() => setFailed({ key: identityKey, retry })}
    />
  ) : null;

  return (
    <span ref={ref} className="not-prose my-2 block max-w-full">
      {isUnavailable ? (
        <MediaUnavailable kind="image" label={label} onRetry={handleRetry} />
      ) : current ? (
        interactive ? (
          <button
            type="button"
            onClick={() => setSelected(true)}
            aria-label={`View ${label}`}
            data-markdown-worker-media="image"
            data-media-state="loaded"
            className="block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-[var(--wapp-border)] bg-transparent p-0 text-left transition-colors hover:border-[var(--wapp-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--wapp-primary)]"
          >
            {imageElement}
          </button>
        ) : (
          <span
            data-markdown-worker-media="image"
            data-media-state="loaded"
            className="inline-block max-w-full overflow-hidden rounded-lg border border-[var(--wapp-border)]"
          >
            {imageElement}
          </span>
        )
      ) : (
        <MediaLoading kind="image" label={label} />
      )}
      {interactive && selected && current ? (
        <ImageViewerModal
          image={{
            src: current.url,
            alt: alt ?? resolved.displayName,
            title: title || resolved.displayName,
            mimeType: current.mimeType,
            description: resolved.displayPath,
          }}
          onClose={() => setSelected(false)}
        />
      ) : null}
    </span>
  );
}

function MarkdownWorkerVideo({
  resolved,
  fileExplorerTarget,
  alt,
  title,
}: {
  resolved: ResolvedMarkdownMediaTarget;
  fileExplorerTarget: FileExplorerTarget;
  alt?: string;
  title?: string;
}) {
  const { ref, visible } = useViewportVisibility<HTMLSpanElement>();
  const runtime = useWebAppRuntime();
  const targetKey = serializeExplorerTarget(fileExplorerTarget);
  const identityKey = `${targetKey}|${resolved.target.startDirectory}|${resolved.target.path}|${runtime.scope}|${String(runtime.generation)}`;
  const [requestedKey, setRequestedKey] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [stream, setStream] = useState<{
    key: string;
    retry: number;
    url: string;
    expiresAt: number | null;
  } | null>(null);
  const [failed, setFailed] = useState<{ key: string; retry: number } | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const activeUrlRef = useRef<string | null>(null);
  const playbackIntentRef = useRef(false);
  const renewalInFlightRef = useRef<Promise<boolean> | null>(null);
  const renewalControllerRef = useRef<AbortController | null>(null);
  const activeAttemptRef = useRef({ key: identityKey, retry });
  activeAttemptRef.current = { key: identityKey, retry };

  const current = stream?.key === identityKey && stream.retry === retry ? stream : null;
  const isUnavailable = failed?.key === identityKey && failed.retry === retry;
  const label = alt?.trim() || resolved.displayName;

  useEffect(() => {
    return () => {
      renewalControllerRef.current?.abort();
      renewalControllerRef.current = null;
      renewalInFlightRef.current = null;
    };
  }, [identityKey, retry, isUnavailable]);

  useEffect(() => {
    if (visible) {
      setRequestedKey(identityKey);
    }
  }, [identityKey, visible]);

  const fetchVideoUrl = useCallback(async (signal?: AbortSignal) => {
    return await getFileExplorerVideoPreviewUrl(
      fileExplorerTarget,
      resolved.target.path,
      {
        startDirectory: resolved.target.startDirectory,
        signal,
      },
    );
  }, [fileExplorerTarget, resolved.target.path, resolved.target.startDirectory]);

  useEffect(() => {
    if (requestedKey !== identityKey || !runtime.ready || runtime.error) {
      return;
    }

    const controller = new AbortController();
    void (async () => {
      try {
        const next = await fetchVideoUrl(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setStream({
          key: identityKey,
          retry,
          url: next.url,
          expiresAt: next.expiresAt,
        });
      } catch {
        if (!controller.signal.aborted) {
          setFailed({ key: identityKey, retry });
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [fetchVideoUrl, identityKey, requestedKey, retry, runtime.error, runtime.ready]);

  const renewVideoUrl = useCallback(async (): Promise<boolean> => {
    if (renewalInFlightRef.current) {
      return await renewalInFlightRef.current;
    }
    const controller = new AbortController();
    const expectedKey = identityKey;
    const expectedRetry = retry;
    const isCurrentAttempt = () => (
      !controller.signal.aborted
      && activeAttemptRef.current.key === expectedKey
      && activeAttemptRef.current.retry === expectedRetry
    );
    renewalControllerRef.current = controller;
    const promise = (async () => {
      try {
        const next = await fetchVideoUrl(controller.signal);
        if (!isCurrentAttempt()) {
          return false;
        }
        setStream({
          key: expectedKey,
          retry: expectedRetry,
          url: next.url,
          expiresAt: next.expiresAt,
        });
        return true;
      } catch {
        if (isCurrentAttempt()) {
          setFailed({ key: expectedKey, retry: expectedRetry });
        }
        return false;
      } finally {
        if (renewalControllerRef.current === controller) {
          renewalControllerRef.current = null;
          renewalInFlightRef.current = null;
        }
      }
    })();
    renewalInFlightRef.current = promise;
    return await promise;
  }, [fetchVideoUrl, identityKey, retry]);

  useEffect(() => {
    const video = videoRef.current;
    const url = isUnavailable ? null : (current?.url ?? null);
    if (!url || !video) {
      activeUrlRef.current = null;
      return;
    }

    const previousUrl = activeUrlRef.current;
    const preservePlayback = previousUrl !== null
      && video.currentSrc === new URL(previousUrl, document.baseURI).href;
    const playbackPosition = preservePlayback && Number.isFinite(video.currentTime)
      ? video.currentTime
      : null;
    const wasPlaying = preservePlayback && playbackIntentRef.current;

    const restorePlayback = () => {
      if (playbackPosition !== null) {
        const lastSeekable = Number.isFinite(video.duration)
          ? Math.max(0, video.duration - 0.05)
          : playbackPosition;
        video.currentTime = Math.min(playbackPosition, lastSeekable);
        if (wasPlaying) {
          void video.play().catch(() => {});
        }
      }
    };

    video.addEventListener("loadedmetadata", restorePlayback, { once: true });
    activeUrlRef.current = url;
    video.src = url;
    video.load();
    return () => {
      video.removeEventListener("loadedmetadata", restorePlayback);
    };
  }, [current?.url, isUnavailable]);

  useEffect(() => {
    const expiresAt = current?.expiresAt ?? null;
    if (isUnavailable || !current?.url || expiresAt === null) {
      return;
    }
    const renewInMs = Math.max(0, expiresAt - Date.now() - CREDENTIAL_RENEWAL_LEAD_MS);
    const timer = window.setTimeout(() => {
      void renewVideoUrl();
    }, renewInMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [current?.expiresAt, current?.url, isUnavailable, renewVideoUrl]);

  useEffect(() => {
    const expiresAt = current?.expiresAt ?? null;
    if (isUnavailable || !current?.url || expiresAt === null) {
      return;
    }
    const refreshIfExpiring = () => {
      if (
        document.visibilityState === "visible"
        && Date.now() >= expiresAt - CREDENTIAL_RENEWAL_LEAD_MS
      ) {
        void renewVideoUrl();
      }
    };
    document.addEventListener("visibilitychange", refreshIfExpiring);
    return () => {
      document.removeEventListener("visibilitychange", refreshIfExpiring);
    };
  }, [current?.expiresAt, current?.url, isUnavailable, renewVideoUrl]);

  const handlePlaybackError = useCallback(() => {
    const expiresAt = current?.expiresAt ?? null;
    if (expiresAt !== null && Date.now() >= expiresAt - CREDENTIAL_RENEWAL_LEAD_MS) {
      void renewVideoUrl();
      return;
    }
    setFailed({ key: identityKey, retry });
  }, [current?.expiresAt, identityKey, renewVideoUrl, retry]);

  const handleRetry = useCallback(() => {
    renewalControllerRef.current?.abort();
    renewalControllerRef.current = null;
    renewalInFlightRef.current = null;
    setRequestedKey(identityKey);
    setRetry((value) => value + 1);
  }, [identityKey]);

  return (
    <span ref={ref} className="not-prose my-2 block max-w-full">
      {isUnavailable ? (
        <MediaUnavailable kind="video" label={label} onRetry={handleRetry} />
      ) : current ? (
        <video
          ref={videoRef}
          controls
          playsInline
          preload="metadata"
          aria-label={label}
          title={title}
          data-markdown-worker-media="video"
          data-media-state="loaded"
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
          className="m-0 block max-h-[28rem] max-w-full rounded-lg border border-[var(--wapp-border)] bg-black object-contain"
        />
      ) : (
        <MediaLoading kind="video" label={label} />
      )}
    </span>
  );
}

export function MarkdownWorkerMedia({
  src,
  alt,
  title,
  fileLinkContext,
  interactive = true,
}: {
  src?: string;
  alt?: string;
  title?: string;
  fileLinkContext?: TranscriptFileLinkContext;
  interactive?: boolean;
}) {
  const resolved = useMemo(
    () => resolveMarkdownMediaTarget(src, fileLinkContext),
    [src, fileLinkContext],
  );

  if (!resolved || !fileLinkContext) {
    return (
      <img
        src={src}
        alt={alt ?? ""}
        title={title}
        className="max-w-full rounded-lg"
      />
    );
  }

  if (resolved.kind === "video") {
    return (
      <MarkdownWorkerVideo
        resolved={resolved}
        fileExplorerTarget={fileLinkContext.fileExplorerTarget}
        alt={alt}
        title={title}
      />
    );
  }

  return (
    <MarkdownWorkerImage
      resolved={resolved}
      fileExplorerTarget={fileLinkContext.fileExplorerTarget}
      alt={alt}
      title={title}
      interactive={interactive}
    />
  );
}
