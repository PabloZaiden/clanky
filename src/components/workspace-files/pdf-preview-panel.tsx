import { PendingFile, WorkspacePreviewFrame, type WorkspacePreviewProps } from "./image-preview-panel";

export function WorkspacePdfPreviewPanel({
  pdfPreviewUrl,
  ...preview
}: WorkspacePreviewProps & { pdfPreviewUrl: string | null }) {
  const { filePath, pendingFilePath, loading } = preview;
  return (
    <WorkspacePreviewFrame {...preview} media="PDF">
      <div className="min-h-0 flex-1 overflow-hidden bg-gray-50 dark:bg-neutral-950">
        {loading && pendingFilePath ? (
          <PendingFile path={pendingFilePath} noun="PDF" />
        ) : pdfPreviewUrl && filePath ? (
          <iframe
            src={pdfPreviewUrl}
            title={filePath}
            className="h-full w-full border-0 bg-white dark:bg-neutral-950"
          />
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-gray-500 dark:text-gray-400">
            Select a PDF file from the explorer to preview it.
          </div>
        )}
      </div>
    </WorkspacePreviewFrame>
  );
}
