import type { ReactNode } from "react";
import { Panel } from "@pablozaiden/webapp/web";
import { Button, RefreshIcon } from "../common";

export interface WorkspacePreviewProps {
  filePath?: string;
  pendingFilePath?: string | null;
  loading: boolean;
  autoReloadedAt: string | null;
  onRefresh: () => Promise<boolean>;
}

export function WorkspacePreviewFrame({
  filePath,
  pendingFilePath,
  loading,
  autoReloadedAt,
  onRefresh,
  media,
  renewalStatus,
  children,
}: WorkspacePreviewProps & {
  media: "image" | "PDF" | "video";
  renewalStatus?: string | null;
  children: ReactNode;
}) {
  const displayPath = pendingFilePath ?? filePath;
  const refreshLabel = `Refresh ${media}`;
  const statusText = loading
    ? `Loading ${displayPath ?? media}...`
    : renewalStatus ?? (autoReloadedAt
      ? `Auto-reloaded at ${new Date(autoReloadedAt).toLocaleTimeString()}`
      : null);

  return (
    <Panel padding="none" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-(--wapp-border-soft) px-3 py-2">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
            {displayPath ?? `No ${media} selected`}
          </h2>
          {statusText && (
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {statusText}
            </p>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void onRefresh()}
          disabled={!filePath || loading}
          icon={<RefreshIcon size="h-4 w-4" />}
          aria-label={refreshLabel}
          title={refreshLabel}
          className="w-9 px-0"
        >
          <span className="sr-only">{refreshLabel}</span>
        </Button>
      </div>
      {children}
    </Panel>
  );
}

export function PendingFile({ path, noun }: { path: string; noun: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-gray-500 dark:text-gray-400">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-gray-400 border-t-transparent dark:border-gray-500" />
      <div>
        <p className="font-medium text-gray-700 dark:text-gray-200">{`Loading selected ${noun}`}</p>
        <p className="mt-1 break-all">{path}</p>
      </div>
    </div>
  );
}

export function WorkspaceImagePreviewPanel({
  imagePreviewUrl,
  ...preview
}: WorkspacePreviewProps & { imagePreviewUrl: string | null }) {
  const { filePath, pendingFilePath, loading } = preview;
  return (
    <WorkspacePreviewFrame {...preview} media="image">
      <div className="min-h-0 flex-1 overflow-auto bg-gray-50 p-4 dark:bg-neutral-950">
        {loading && pendingFilePath ? (
          <PendingFile path={pendingFilePath} noun="image" />
        ) : imagePreviewUrl && filePath ? (
          <div className="flex min-h-full items-center justify-center">
            <img
              src={imagePreviewUrl}
              alt={filePath}
              className="max-h-full max-w-full object-contain"
            />
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-gray-500 dark:text-gray-400">
            Select an image file from the explorer to preview it.
          </div>
        )}
      </div>
    </WorkspacePreviewFrame>
  );
}
