import { useEffect, useMemo, useState } from "react";
import { Panel } from "@pablozaiden/webapp/web";
import { MonacoCodeEditor } from "../MonacoCodeEditor";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { detectEditorLanguage, type EditorLanguageSelection } from "./editor-language";
import { WorkspaceEditorToolbar } from "./editor-toolbar";
import { PendingFile } from "./image-preview-panel";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";

interface WorkspaceEditorPanelProps {
  filePath?: string;
  pendingFilePath?: string | null;
  value: string;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  autoReloadedAt: string | null;
  onChange: (value: string) => void;
  onRefresh: () => Promise<boolean>;
  onSave: () => Promise<boolean>;
}

export function WorkspaceEditorPanel({
  filePath,
  pendingFilePath,
  value,
  loading,
  saving,
  dirty,
  autoReloadedAt,
  onChange,
  onRefresh,
  onSave,
}: WorkspaceEditorPanelProps) {
  const readOnly = useWorkspaceReadOnly();
  const [wordWrapEnabled, setWordWrapEnabled] = useState(true);
  const [selectedLanguage, setSelectedLanguage] = useState<EditorLanguageSelection>("auto");
  const [previewFilePath, setPreviewFilePath] = useState<string | null>(null);
  const displayPath = pendingFilePath ?? filePath;
  const detectedLanguage = useMemo(() => detectEditorLanguage(displayPath), [displayPath]);
  const editorLanguage = selectedLanguage === "auto" ? detectedLanguage : selectedLanguage;
  const canPreview = Boolean(filePath) && editorLanguage === "markdown";
  const showPreview = canPreview && previewFilePath === filePath && !loading;
  const statusText = loading
    ? `Loading ${pendingFilePath ?? filePath ?? "file"}...`
    : dirty
      ? "Unsaved changes"
      : autoReloadedAt
        ? `Auto-reloaded at ${new Date(autoReloadedAt).toLocaleTimeString()}`
        : null;

  useEffect(() => {
    setSelectedLanguage("auto");
    setPreviewFilePath(null);
  }, [displayPath]);

  return (
    <Panel padding="none" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <WorkspaceEditorToolbar
        displayPath={displayPath}
        statusText={statusText}
        dirty={dirty}
        saving={saving}
        onSave={onSave}
        tools={{
          filePath, loading, canPreview, showPreview, wordWrapEnabled, detectedLanguage, selectedLanguage,
          onLanguageChange: (language) => {
            setSelectedLanguage(language);
            setPreviewFilePath(null);
          },
          onTogglePreview: () => setPreviewFilePath(showPreview ? null : filePath ?? null),
          onToggleWordWrap: () => setWordWrapEnabled((currentValue) => !currentValue),
          onRefresh,
        }}
      />
      <div className="min-h-0 flex-1 overflow-hidden">
        {loading && pendingFilePath ? (
          <PendingFile path={pendingFilePath} noun="file" />
        ) : filePath ? (
          <>
            {/* Keep Monaco's model, undo history and view state while previewing. */}
            <div className={showPreview ? "hidden" : "h-full"}>
              <MonacoCodeEditor
                height="100%"
                language={editorLanguage}
                value={value}
                readOnly={readOnly}
                onChange={onChange}
                wordWrap={wordWrapEnabled ? "on" : "off"}
                ariaLabel={`Code editor: ${displayPath ?? "file"}`}
              />
            </div>
            {showPreview ? (
              <div aria-label="Markdown preview" className="h-full min-w-0 overflow-auto px-4 py-3 sm:px-6">
                <MarkdownRenderer content={value} />
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-gray-500 dark:text-gray-400">
            Select a file from the explorer to start editing.
          </div>
        )}
      </div>
    </Panel>
  );
}
