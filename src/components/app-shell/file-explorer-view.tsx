import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type ChangeEvent, type CSSProperties, type FormEvent, type KeyboardEvent, type PointerEvent,
} from "react";
import { getWebAppClientMode, useHeaderActions, useToast, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { WorkspaceFileEntry, WorkspaceFileNode, TerminalSession } from "@/shared";
import {
  useFileExplorer,
  useFileExplorerFullTreePreference,
  type FileExplorerOperation,
  type FileExplorerOperationFailure,
} from "../../hooks";
import { formatFileSize, writeTextToClipboard } from "../../utils";
import { TerminalSessionDetails } from "../terminal/terminal-session-details";
import { ConfirmModal, ErrorState, Modal, Panel } from "@pablozaiden/webapp/web";
import { Button, SidebarIcon } from "../common";
import type { CodeExplorerTerminalOptions } from "./code-explorer-targets";
import { WorkspaceFileTree } from "../workspace-files/file-tree";
import { WorkspaceEditorPanel } from "../workspace-files/editor-panel";
import { WorkspaceImagePreviewPanel } from "../workspace-files/image-preview-panel";
import { WorkspaceVideoPreviewPanel } from "../workspace-files/video-preview-panel";
import { LargeFileWarningPanel } from "../workspace-files/large-file-warning-panel";
import { WorkspaceFileConflictModal } from "../workspace-files/conflict-modal";
import { TerminalSessionModeModal } from "./terminal-session-mode-modal";
import {
  saveFileExplorerFileApi,
} from "../../hooks/workspaceFileActions";
import type { FileExplorerTarget } from "../../hooks/workspaceFileActions";
import type { ControlUiActionOutcome } from "@/shared/clanky-control";
import type { PendingControlFileOpen } from "./use-control-ui-actions";
import { isPathWithinOrEqual } from "../../hooks/file-explorer-utils";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";

function TerminalIcon() {
  return (
    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M5 7l5 5-5 5M13 17h6" />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 3h7l5 5v13a1 1 0 01-1 1H7a1 1 0 01-1-1V4a1 1 0 011-1z" />
    </svg>
  );
}

type ExplorerPane = "editor" | "terminal";
type ExplorerSession = TerminalSession;

function getFileExplorerOperationFallback(operation: FileExplorerOperation): string {
  switch (operation) {
    case "save":
      return "Failed to save file";
    case "rename":
      return "Failed to rename selected item.";
    case "delete":
      return "Failed to delete selected item.";
    case "upload":
      return "Failed to upload file.";
  }
}

const FILE_EXPLORER_MOBILE_MEDIA_QUERY = "(max-width: 1023px)";
const EXPLORER_DEFAULT_WIDTH = 280;
const EXPLORER_MIN_WIDTH = 200;
const EXPLORER_CONTENT_MIN_WIDTH = 320;
const EXPLORER_DIVIDER_WIDTH = 16;

function getAutoOpenRouteKey(
  target: FileExplorerTarget,
  defaultRootDirectory: string,
  filePath: string,
  actionId?: string,
): string {
  return [
    target.type,
    target.id,
    target.startDirectory ?? defaultRootDirectory,
    filePath,
    actionId ?? "",
  ].join("::");
}

function actionFailureForControlFile(
  code: "editor_dirty" | "file_open_failed" | "file_not_loaded",
  message: string,
): ControlUiActionOutcome {
  return { status: "failed", code, message };
}

function isFileExplorerMobileViewport(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia(FILE_EXPLORER_MOBILE_MEDIA_QUERY).matches;
}

interface FileExplorerViewProps {
  defaultRootDirectory: string;
  onNavigate: (route: WebAppRoute) => void;
  target: FileExplorerTarget;
  sessions: ExplorerSession[];
  hasTerminal: boolean;
  emptyTerminalMessage: string;
  terminalSelectLabel: string;
  onCreateTerminal: (
    options?: CodeExplorerTerminalOptions,
    startDirectory?: string,
  ) => Promise<ExplorerSession>;
  canChooseTerminalTmux: boolean;
  testIdPrefix: "workspace" | "server";
  initialFilePath?: string;
  buildRoute?: (startDirectory?: string) => WebAppRoute;
  controlFileOpenRequest?: PendingControlFileOpen;
  onControlFileOpenResult?: (actionId: string, outcome: ControlUiActionOutcome) => void;
}

export function FileExplorerView({
  defaultRootDirectory,
  onNavigate,
  target,
  sessions,
  hasTerminal,
  emptyTerminalMessage,
  terminalSelectLabel,
  onCreateTerminal,
  canChooseTerminalTmux,
  testIdPrefix,
  initialFilePath,
  buildRoute,
  controlFileOpenRequest,
  onControlFileOpenResult,
}: FileExplorerViewProps) {
  const readOnly = useWorkspaceReadOnly();
  const toast = useToast();
  const fullTreePreference = useFileExplorerFullTreePreference();
  const explorer = useFileExplorer(target, {
    enabled: !fullTreePreference.loading,
    loadFullTree: fullTreePreference.enabled,
  });
  const [activePane, setActivePane] = useState<ExplorerPane>("editor");
  const [explorerCollapsed, setExplorerCollapsed] = useState(false);
  const explorerColumnId = useId();
  const explorerLayoutRef = useRef<HTMLDivElement>(null);
  const explorerDragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const [explorerPreferredWidth, setExplorerPreferredWidth] = useState(EXPLORER_DEFAULT_WIDTH);
  const [explorerLayoutWidth, setExplorerLayoutWidth] = useState<number | null>(null);
  const [resizingExplorer, setResizingExplorer] = useState(false);
  const availablePaneWidth = Math.max(0, (explorerLayoutWidth ?? 0) - EXPLORER_DIVIDER_WIDTH);
  const explorerMaxWidth = explorerLayoutWidth === null
    ? EXPLORER_DEFAULT_WIDTH
    : Math.floor(availablePaneWidth - Math.min(EXPLORER_CONTENT_MIN_WIDTH, availablePaneWidth / 2));
  const explorerMinWidth = Math.min(EXPLORER_MIN_WIDTH, explorerMaxWidth);
  const explorerWidth = Math.min(explorerMaxWidth, Math.max(explorerMinWidth, explorerPreferredWidth));
  const explorerLayoutStyle: CSSProperties & { "--clanky-explorer-width": string } = {
    "--clanky-explorer-width": `${explorerWidth}px`,
  };
  const lastHandledExplorerFailureRef = useRef<FileExplorerOperationFailure | null>(null);
  const [rootPickerOpen, setRootPickerOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<WorkspaceFileNode | null>(null);
  const [renameInputValue, setRenameInputValue] = useState("");
  const [renamingNode, setRenamingNode] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<WorkspaceFileNode | null>(null);
  const [deletingNode, setDeletingNode] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [uploadDropError, setUploadDropError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string>("");
  const [tmuxPromptOpen, setTmuxPromptOpen] = useState(false);
  const [creatingTerminal, setCreatingTerminal] = useState(false);
  const [downloadingFilePath, setDownloadingFilePath] = useState<string | null>(null);
  const [openingLargeFile, setOpeningLargeFile] = useState(false);
  const canPromptForTerminalTmux = !readOnly && hasTerminal && canChooseTerminalTmux;
  const activeRootDirectory = target.startDirectory?.trim() || defaultRootDirectory.trim();
  const selectedFilePath = explorer.currentFile?.path;
  const selectedFileAbsolutePath = explorer.currentFile?.absolutePath;
  const isMobileExplorerViewport = isFileExplorerMobileViewport();
  const shouldToastMobileUploadFailure = isMobileExplorerViewport
    && explorer.operationFailure?.operation === "upload"
    && !explorer.operationFailure.conflict;
  const [rootInputValue, setRootInputValue] = useState(activeRootDirectory);
  const [loadFullTreeInput, setLoadFullTreeInput] = useState(fullTreePreference.enabled);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const lastAutoOpenedFileRef = useRef<string | null>(null);
  const lastReportedControlActionRef = useRef<string | null>(null);
  const [autoOpenAttempt, setAutoOpenAttempt] = useState<{
    routeKey: string;
    status: "loading" | "complete" | "failed";
    error?: string;
  } | null>(null);
  const selectableSessions = useMemo(
    () => sessions.map((session) => ({
      id: session.config.id,
      name: session.config.name,
    })),
    [sessions],
  );
  const selectedSessionName = useMemo(
    () => selectableSessions.find((session) => session.id === selectedSessionId)?.name ?? "",
    [selectableSessions, selectedSessionId],
  );
  const selectedSession = useMemo(
    () => sessions.find((session) => session.config.id === selectedSessionId),
    [selectedSessionId, sessions],
  );

  useEffect(() => {
    const layout = explorerLayoutRef.current;
    if (!layout) return;
    const updateWidth = () => setExplorerLayoutWidth(layout.getBoundingClientRect().width);
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(layout);
    return () => observer.disconnect();
  }, []);

  function resizeExplorer(width: number) {
    setExplorerPreferredWidth(Math.min(explorerMaxWidth, Math.max(explorerMinWidth, width)));
  }

  function handleExplorerResizeStart(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    explorerDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: explorerWidth,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setResizingExplorer(true);
  }

  function handleExplorerResizeMove(event: PointerEvent<HTMLDivElement>) {
    const drag = explorerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    resizeExplorer(drag.startWidth + event.clientX - drag.startX);
  }

  function handleExplorerResizeEnd(event: PointerEvent<HTMLDivElement>) {
    if (explorerDragRef.current?.pointerId !== event.pointerId) return;
    explorerDragRef.current = null;
    setResizingExplorer(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function handleExplorerResizeKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 40 : 10;
    switch (event.key) {
      case "ArrowLeft": resizeExplorer(explorerWidth - step); break;
      case "ArrowRight": resizeExplorer(explorerWidth + step); break;
      case "Home": resizeExplorer(explorerMinWidth); break;
      case "End": resizeExplorer(explorerMaxWidth); break;
      default: return;
    }
    event.preventDefault();
  }

  useEffect(() => {
    if (!selectableSessions.some((session) => session.id === selectedSessionId)) {
      setSelectedSessionId(selectableSessions[0]?.id ?? "");
    }
  }, [selectableSessions, selectedSessionId]);

  useEffect(() => {
    setRootInputValue(activeRootDirectory);
  }, [activeRootDirectory]);

  useEffect(() => {
    setLoadFullTreeInput(fullTreePreference.enabled);
  }, [fullTreePreference.enabled]);

  useEffect(() => {
    const failure = explorer.operationFailure;
    if (!failure || lastHandledExplorerFailureRef.current === failure) {
      return;
    }

    lastHandledExplorerFailureRef.current = failure;
    const shouldToastFailure = explorerCollapsed
      || (isMobileExplorerViewport && failure.operation === "upload");
    if (!shouldToastFailure || failure.conflict) {
      return;
    }

    toast.error(failure.message || getFileExplorerOperationFallback(failure.operation));
  }, [explorer.operationFailure, explorerCollapsed, isMobileExplorerViewport, toast]);

  useEffect(() => {
    if (!canPromptForTerminalTmux) {
      setTmuxPromptOpen(false);
    }
  }, [canPromptForTerminalTmux]);

  async function createTerminal(options?: CodeExplorerTerminalOptions) {
    if (readOnly) {
      toast.error("This workspace is read-only.");
      return;
    }
    try {
      setCreatingTerminal(true);
      const session = await onCreateTerminal(options, activeRootDirectory);
      setSelectedSessionId(session.config.id);
      setActivePane("terminal");
      setTmuxPromptOpen(false);
    } catch (error) {
      toast.error(String(error));
    } finally {
      setCreatingTerminal(false);
    }
  }

  function handleCreateTerminal() {
    if (canPromptForTerminalTmux) {
      setTmuxPromptOpen(true);
      return;
    }

    void createTerminal();
  }

  async function handleSave(): Promise<boolean> {
    if (readOnly) {
      toast.error("This workspace is read-only.");
      return false;
    }
    const success = await explorer.saveCurrentFile();
    return success;
  }

  async function handleRefreshEditor(): Promise<boolean> {
    return await explorer.refreshCurrentFile();
  }

  const conflictState = explorer.conflictState;
  const canSaveFile = !readOnly && activePane === "editor" && explorer.currentFile
    && !explorer.currentFile.isImage && !explorer.currentFile.isVideo && !explorer.largeFileWarning;
  useHeaderActions({
    primary: canSaveFile && (explorer.isDirty || explorer.savingFile) ? [{
      id: "save-file",
      label: "Save File",
      systemImage: "checkmark",
      onAction: () => void handleSave(),
      loading: explorer.savingFile,
      disabled: explorer.loadingFile || Boolean(conflictState),
    }] : undefined,
  });
  const normalizedRootInputValue = rootInputValue.trim();
  const rootChanged = normalizedRootInputValue !== activeRootDirectory;
  const modeChanged = loadFullTreeInput !== fullTreePreference.enabled;
  const pickerHasChanges = rootChanged || modeChanged;
  const tabButtonClassName = (pane: ExplorerPane, compact = false) => [
    "inline-flex h-9 min-h-[36px] min-w-0 items-center gap-2 overflow-hidden rounded-lg px-3 py-1.5 text-sm font-medium transition whitespace-nowrap",
    compact ? "w-full justify-center md:w-9 md:px-0" : "w-full justify-center",
    activePane === pane
      ? "bg-gray-900 text-white dark:bg-neutral-100 dark:text-neutral-900"
      : "bg-white text-gray-600 hover:bg-gray-100 dark:bg-neutral-900 dark:text-gray-300 dark:hover:bg-neutral-800",
    ].join(" ");

  function buildExplorerRoute(startDirectory?: string): WebAppRoute {
    if (buildRoute) {
      return buildRoute(startDirectory);
    }
    if (target.type === "workspace") {
      return {
        view: "workspace-files",
        workspaceId: target.id,
        startDirectory,
      };
    }
    return {
      view: "execution-host-files",
      hostKind: target.kind,
      hostId: target.id,
      startDirectory,
    };
  }

  const applyRootDirectory = useCallback((directory: string) => {
    const normalizedDirectory = directory.trim();
    const nextStartDirectory = normalizedDirectory && normalizedDirectory !== defaultRootDirectory.trim()
      ? normalizedDirectory
      : undefined;
    onNavigate(buildExplorerRoute(nextStartDirectory));
  }, [buildRoute, defaultRootDirectory, onNavigate, target.id, target.type]);

  const openRootPicker = useCallback(() => {
    setRootInputValue(activeRootDirectory);
    setLoadFullTreeInput(fullTreePreference.enabled);
    setRootPickerOpen(true);
  }, [activeRootDirectory, fullTreePreference.enabled]);

  const closeRootPicker = useCallback(() => {
    setRootInputValue(activeRootDirectory);
    setLoadFullTreeInput(fullTreePreference.enabled);
    setRootPickerOpen(false);
  }, [activeRootDirectory, fullTreePreference.enabled]);

  const applyRootAndClose = useCallback(async (directory: string) => {
    const nextRootChanged = directory.trim() !== activeRootDirectory;

    if (modeChanged) {
      try {
        await fullTreePreference.setEnabled(loadFullTreeInput);
      } catch (error) {
        toast.error(String(error));
        return;
      }
    }

    if (nextRootChanged) {
      applyRootDirectory(directory);
      setRootPickerOpen(false);
      return;
    }

    setRootPickerOpen(false);
  }, [
    applyRootDirectory,
    fullTreePreference,
    loadFullTreeInput,
    activeRootDirectory,
    modeChanged,
    toast,
  ]);

  const handleRootSubmit = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await applyRootAndClose(rootInputValue);
  }, [applyRootAndClose, rootInputValue]);

  const handleToggleExplorerCollapsed = useCallback(() => {
    setExplorerCollapsed((current) => !current);
  }, []);

  const handleCopySelectedFilePath = useCallback(async () => {
    if (!selectedFileAbsolutePath) {
      toast.error("Absolute file path is unavailable for the selected file.");
      return;
    }

    try {
      await writeTextToClipboard(selectedFileAbsolutePath);
      toast.success("Copied file path");
    } catch (error) {
      toast.error(`Failed to copy file path: ${String(error)}`);
    }
  }, [selectedFileAbsolutePath, toast]);

  const handleDownloadFile = useCallback(async (file: WorkspaceFileNode | null = explorer.currentFile) => {
    if (!file) {
      toast.error("Select a file to download.");
      return;
    }

    try {
      setDownloadingFilePath(file.path);
      if (file.kind !== "file") {
        toast.error("Select a file to download.");
        return;
      }
      await saveFileExplorerFileApi(target, file.path, file.name, {
        startDirectory: target.startDirectory,
      });
      toast.success(getWebAppClientMode() === "external"
        ? `${file.name} is ready to export in Settings > Downloads.`
        : `Started download: ${file.name}`);
    } catch (error) {
      toast.error(`Failed to download file: ${String(error)}`);
    } finally {
      setDownloadingFilePath(null);
    }
  }, [explorer.currentFile, target, toast]);

  const handleOpenLargeFileInEditor = useCallback(async (file: WorkspaceFileEntry | null = explorer.largeFileWarning?.file ?? null) => {
    if (!file) {
      toast.error("Large file warning is no longer available.");
      return;
    }

    try {
      setOpeningLargeFile(true);
      const opened = await explorer.openLargeFileInEditor(file.path);
      if (!opened) {
        toast.error("Large file warning is no longer available.");
      }
    } catch (error) {
      toast.error(`Failed to open large file: ${String(error)}`);
    } finally {
      setOpeningLargeFile(false);
    }
  }, [explorer, toast]);

  const handleOpenFile = useCallback(async (path: string) => {
    setActivePane("editor");
    await explorer.openFile(path);
  }, [explorer.openFile]);

  const selectedNode = explorer.selectedNode;

  const blockDirtyNodeMutation = useCallback((node: WorkspaceFileNode) => {
    if (readOnly) {
      toast.error("This workspace is read-only.");
      return true;
    }
    if (explorer.isDirty && explorer.currentFile && isPathWithinOrEqual(explorer.currentFile.path, node.path)) {
      toast.error("Save or discard local changes before modifying this item.");
      return true;
    }
    return false;
  }, [explorer.currentFile, explorer.isDirty, readOnly, toast]);

  const openRenameModal = useCallback((node: WorkspaceFileNode | null = selectedNode) => {
    if (!node) {
      toast.error("Select a file or directory to rename.");
      return;
    }
    if (blockDirtyNodeMutation(node)) {
      return;
    }
    setRenameInputValue(node.name);
    setRenameTarget(node);
  }, [blockDirtyNodeMutation, selectedNode, toast]);

  const closeRenameModal = useCallback(() => {
    setRenameTarget(null);
    setRenameInputValue("");
  }, []);

  const handleRenameSubmit = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!renameTarget || blockDirtyNodeMutation(renameTarget)) {
      return;
    }
    const trimmedName = renameInputValue.trim();
    if (!trimmedName) {
      toast.error("Enter a new name.");
      return;
    }
    try {
      setRenamingNode(true);
      const renamedFile = await explorer.renameNode(renameTarget, trimmedName);
      if (!renamedFile) {
        return;
      }
      toast.success(`Renamed to ${renamedFile.name}`);
      closeRenameModal();
    } finally {
      setRenamingNode(false);
    }
  }, [blockDirtyNodeMutation, closeRenameModal, explorer, renameInputValue, renameTarget, toast]);

  const openDeleteModal = useCallback((node: WorkspaceFileNode | null = selectedNode) => {
    if (!node) {
      toast.error("Select a file or directory to delete.");
      return;
    }
    if (blockDirtyNodeMutation(node)) {
      return;
    }
    setDeleteTarget(node);
  }, [blockDirtyNodeMutation, selectedNode, toast]);

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || blockDirtyNodeMutation(deleteTarget)) {
      return;
    }
    try {
      setDeletingNode(true);
      const deleted = await explorer.deleteNode(deleteTarget);
      if (!deleted) {
        return;
      }
      toast.success(`Deleted ${deleteTarget.name}`);
      setDeleteTarget(null);
    } finally {
      setDeletingNode(false);
    }
  }, [blockDirtyNodeMutation, deleteTarget, explorer, toast]);

  const handleUploadFile = useCallback(() => {
    setUploadDropError(null);
    uploadInputRef.current?.click();
  }, []);

  const uploadFile = useCallback(async (file: File, targetDirectory?: string) => {
    if (readOnly) {
      toast.error("This workspace is read-only.");
      return;
    }
    try {
      setUploadingFile(true);
      const uploadedFile = await explorer.uploadFileToSelectedDirectory(
        file,
        targetDirectory === undefined ? undefined : { targetDirectory },
      );
      if (!uploadedFile) {
        return;
      }
      toast.success(`Uploaded ${uploadedFile.name}`);
    } finally {
      setUploadingFile(false);
    }
  }, [explorer.uploadFileToSelectedDirectory, readOnly, toast]);

  const handleUploadInputChange = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (!file) {
      return;
    }
    await uploadFile(file);
  }, [uploadFile]);

  const handleFilesDrop = useCallback((files: readonly File[], targetDirectory: string) => {
    if (files.length > 1) {
      setUploadDropError("Drop one file at a time.");
      return;
    }
    setUploadDropError(null);
    const file = files[0];
    if (file) {
      void uploadFile(file, targetDirectory);
    }
  }, [uploadFile]);

  useEffect(() => {
    if (
      !initialFilePath
      || fullTreePreference.loading
      || explorer.loadingTree
      || explorer.loadingFile
      || explorer.pendingFilePath === initialFilePath
    ) {
      return;
    }

    if (explorer.currentFile && explorer.isDirty && explorer.currentFile.path !== initialFilePath) {
      return;
    }

    const actionId = controlFileOpenRequest?.workspaceId === target.id
      && controlFileOpenRequest.filePath === initialFilePath
      ? controlFileOpenRequest.actionId
      : undefined;
    const routeKey = getAutoOpenRouteKey(target, defaultRootDirectory, initialFilePath, actionId);
    if (explorer.currentFile?.path === initialFilePath) {
      lastAutoOpenedFileRef.current = routeKey;
      return;
    }
    if (lastAutoOpenedFileRef.current === routeKey) {
      return;
    }

    lastAutoOpenedFileRef.current = routeKey;
    setAutoOpenAttempt({ routeKey, status: "loading" });
    void handleOpenFile(initialFilePath).then(
      () => setAutoOpenAttempt({ routeKey, status: "complete" }),
      (error: unknown) => {
        console.error("Failed to open the Code Explorer route file", {
          filePath: initialFilePath,
          error: String(error),
        });
        setAutoOpenAttempt({
          routeKey,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }, [
    defaultRootDirectory,
    explorer.currentFile,
    explorer.isDirty,
    explorer.loadingFile,
    explorer.loadingTree,
    explorer.pendingFilePath,
    handleOpenFile,
    initialFilePath,
    controlFileOpenRequest?.actionId,
    fullTreePreference.loading,
    target.id,
    target.startDirectory,
    target.type,
  ]);

  useEffect(() => {
    const request = controlFileOpenRequest;
    if (
      !request
      || !onControlFileOpenResult
      || target.type !== "workspace"
      || target.id !== request.workspaceId
      || initialFilePath !== request.filePath
      || lastReportedControlActionRef.current === request.actionId
    ) {
      return;
    }

    const report = (outcome: ControlUiActionOutcome): void => {
      lastReportedControlActionRef.current = request.actionId;
      onControlFileOpenResult(request.actionId, outcome);
    };
    if (explorer.largeFileWarning?.file.path === request.filePath) {
      report(actionFailureForControlFile("file_not_loaded", "The requested file is too large to load in the editor."));
      return;
    }
    if (
      explorer.currentFile?.path === request.filePath
      && !explorer.loadingFile
      && explorer.pendingFilePath !== request.filePath
    ) {
      report({ status: "opened", action: request.action });
      return;
    }
    if (
      explorer.currentFile
      && explorer.isDirty
      && explorer.currentFile.path !== request.filePath
      && !explorer.loadingFile
      && explorer.pendingFilePath !== request.filePath
    ) {
      report(actionFailureForControlFile("editor_dirty", "Save or discard the current file changes before opening another file."));
      return;
    }
    if (
      fullTreePreference.loading
      || explorer.loadingTree
      || explorer.loadingFile
      || explorer.pendingFilePath === request.filePath
    ) {
      return;
    }

    const routeKey = getAutoOpenRouteKey(target, defaultRootDirectory, request.filePath, request.actionId);
    if (autoOpenAttempt?.routeKey !== routeKey || autoOpenAttempt.status === "loading") {
      return;
    }
    if (autoOpenAttempt.status === "failed" || explorer.error) {
      report(actionFailureForControlFile(
        "file_open_failed",
        autoOpenAttempt.error ?? explorer.error ?? "The requested file could not be opened.",
      ));
      return;
    }
    if (explorer.currentFile?.path === request.filePath) {
      report({ status: "opened", action: request.action });
      return;
    }
    report(actionFailureForControlFile("file_not_loaded", "The requested file did not become the active editor file."));
  }, [
    autoOpenAttempt,
    controlFileOpenRequest,
    defaultRootDirectory,
    explorer.currentFile,
    explorer.error,
    explorer.isDirty,
    explorer.largeFileWarning,
    explorer.loadingFile,
    explorer.loadingTree,
    explorer.pendingFilePath,
    fullTreePreference.loading,
    initialFilePath,
    onControlFileOpenResult,
    target.id,
    target.type,
  ]);

  return (
    <>
      <div
        data-testid={`${testIdPrefix}-shell-body`}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-4 py-5 sm:px-6 sm:py-5 lg:px-8 lg:py-6"
      >
      <div className="flex h-full min-h-0 flex-col gap-4 overflow-hidden">
        <div
          ref={explorerLayoutRef}
          style={explorerLayoutStyle}
          className={`flex h-full min-h-0 flex-col gap-4 overflow-hidden md:flex-row${explorerCollapsed ? "" : " md:gap-0"}`}
        >
        <div
          id={explorerColumnId}
          data-testid={`${testIdPrefix}-explorer-column`}
          className={[
            "min-h-0 min-w-0 md:shrink-0",
            resizingExplorer ? "" : "transition-[max-height,width] duration-200 ease-out",
            explorerCollapsed
              ? "max-h-none overflow-visible md:h-full md:w-14 md:max-h-none md:overflow-hidden"
              : "max-h-[35vh] overflow-hidden md:h-full md:w-[var(--clanky-explorer-width)] md:max-h-none",
          ].join(" ")}
        >
          <div className="flex h-full min-h-0 flex-col gap-3">
            <div className={`min-h-0 flex-1 overflow-hidden${explorerCollapsed ? " hidden md:block" : ""}`}>
              <WorkspaceFileTree
                entriesByDirectory={explorer.directoryEntries}
                expandedDirectories={explorer.expandedDirectories}
                currentFilePath={selectedFilePath}
                selectedNodePath={explorer.selectedNode?.path}
                showHiddenFiles={explorer.showHiddenFiles}
                loading={explorer.loadingTree}
                error={shouldToastMobileUploadFailure ? null : explorer.error}
                dropError={uploadDropError}
                collapsed={explorerCollapsed}
                onOpenRootPicker={openRootPicker}
                onRefresh={explorer.refreshTree}
                onToggleShowHiddenFiles={explorer.toggleShowHiddenFiles}
                onCopySelectedFilePath={handleCopySelectedFilePath}
                onDownloadSelectedFile={handleDownloadFile}
                onUploadFile={handleUploadFile}
                onDropFiles={handleFilesDrop}
                onRenameSelectedNode={openRenameModal}
                onDeleteSelectedNode={openDeleteModal}
                onDownloadNode={handleDownloadFile}
                onRenameNode={openRenameModal}
                onDeleteNode={openDeleteModal}
                nodeActionsDisabled={renamingNode || deletingNode || uploadingFile || explorer.savingFile || explorer.loadingFile}
                onToggleCollapsed={handleToggleExplorerCollapsed}
                onToggleDirectory={explorer.toggleDirectory}
                onOpenFile={handleOpenFile}
                canCopySelectedFilePath={Boolean(selectedFileAbsolutePath)}
                canDownloadSelectedFile={Boolean(explorer.currentFile)}
                canUploadFile={!readOnly && !explorer.loadingTree && !uploadingFile}
                canRenameSelectedNode={!readOnly && Boolean(explorer.selectedNode) && !renamingNode}
                canDeleteSelectedNode={!readOnly && Boolean(explorer.selectedNode) && !deletingNode}
              />
            </div>
            <div
              data-testid={`${testIdPrefix}-pane-switcher`}
              className={[
                "min-w-0 shrink-0",
                explorerCollapsed
                  ? "grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] items-center gap-2 md:flex md:flex-col md:items-center"
                  : "grid grid-cols-2 gap-2",
              ].join(" ")}
            >
              {explorerCollapsed ? <div className="md:hidden"><Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-9 px-0"
                aria-label="Expand file explorer"
                aria-expanded={false}
                title="Expand file explorer"
                icon={<SidebarIcon size="h-4 w-4" />}
                onClick={handleToggleExplorerCollapsed}
              ><span className="sr-only">Expand file explorer</span></Button></div> : null}
              <button
                type="button"
                className={tabButtonClassName("editor", explorerCollapsed)}
                onClick={() => setActivePane("editor")}
                aria-pressed={activePane === "editor"}
                aria-label="Files"
                title="Files"
              >
                <FileIcon />
                {explorerCollapsed ? <span className="md:sr-only">Files</span> : "Files"}
              </button>
              <button
                type="button"
                className={tabButtonClassName("terminal", explorerCollapsed)}
                onClick={() => setActivePane("terminal")}
                aria-pressed={activePane === "terminal"}
                aria-label="Terminals"
                disabled={readOnly}
                title="Terminals"
              >
                <TerminalIcon />
                {explorerCollapsed ? <span className="md:sr-only">Terminals</span> : "Terminals"}
              </button>
            </div>
          </div>
        </div>

        {!explorerCollapsed ? (
          <div
            role="separator"
            aria-label="File explorer width"
            aria-orientation="vertical"
            aria-controls={explorerColumnId}
            aria-valuemin={explorerMinWidth}
            aria-valuemax={explorerMaxWidth}
            aria-valuenow={explorerWidth}
            tabIndex={0}
            className="hidden w-4 shrink-0 touch-none select-none cursor-col-resize rounded focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 md:block"
            onPointerDown={handleExplorerResizeStart}
            onPointerMove={handleExplorerResizeMove}
            onPointerUp={handleExplorerResizeEnd}
            onPointerCancel={handleExplorerResizeEnd}
            onLostPointerCapture={handleExplorerResizeEnd}
            onKeyDown={handleExplorerResizeKeyDown}
          />
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {activePane === "editor" || readOnly ? (
            explorer.largeFileWarning ? (
              <LargeFileWarningPanel
                file={explorer.largeFileWarning.file}
                downloading={downloadingFilePath === explorer.largeFileWarning.file.path}
                opening={openingLargeFile}
                onDownload={() => handleDownloadFile(explorer.largeFileWarning?.file ?? null)}
                onOpenInCodeExplorer={() => handleOpenLargeFileInEditor(explorer.largeFileWarning?.file ?? null)}
              />
            ) : explorer.currentFile?.isVideo && !getClankyClientCapabilities().inlineVideo ? (
              <Panel>
                <ErrorState title="Video preview unavailable" description="Download this video to open it outside the browser client." />
                <Button onClick={() => void handleDownloadFile()} loading={downloadingFilePath !== null}>Download</Button>
              </Panel>
            ) : explorer.currentFile?.isVideo ? (
              <WorkspaceVideoPreviewPanel
                key={JSON.stringify([
                  target.type,
                  target.id,
                  target.type === "executionHost" ? target.kind : null,
                  target.startDirectory ?? "",
                  explorer.currentFile.path,
                  explorer.currentFile.versionToken,
                ])}
                filePath={explorer.currentFile.path}
                pendingFilePath={explorer.pendingFilePath}
                videoPreviewUrl={explorer.videoPreviewUrl?.url ?? null}
                videoPreviewUrlExpiresAt={explorer.videoPreviewUrl?.expiresAt ?? null}
                loading={explorer.loadingFile}
                autoReloadedAt={explorer.autoReloadedAt}
                onRefresh={handleRefreshEditor}
                onRenewVideoPreviewUrl={explorer.renewVideoPreviewUrl}
              />
            ) : explorer.currentFile?.isImage ? (
              <WorkspaceImagePreviewPanel
                filePath={explorer.currentFile.path}
                pendingFilePath={explorer.pendingFilePath}
                imagePreviewUrl={explorer.imagePreviewUrl}
                loading={explorer.loadingFile}
                autoReloadedAt={explorer.autoReloadedAt}
                onRefresh={handleRefreshEditor}
              />
            ) : (
              <WorkspaceEditorPanel
                key={JSON.stringify([
                  target.type,
                  target.id,
                  target.type === "executionHost" ? target.kind : null,
                  target.startDirectory ?? "",
                ])}
                filePath={explorer.currentFile?.path}
                pendingFilePath={explorer.pendingFilePath}
                value={explorer.editorContent}
                loading={explorer.loadingFile}
                saving={explorer.savingFile}
                dirty={explorer.isDirty}
                autoReloadedAt={explorer.autoReloadedAt}
                onChange={explorer.setEditorContent}
                onRefresh={handleRefreshEditor}
                onSave={handleSave}
              />
            )
          ) : (
            <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-gray-200 bg-white dark:border-gray-800 dark:bg-neutral-900">
              <div className="flex flex-col items-stretch gap-2 border-b border-gray-200 px-3 py-2 dark:border-gray-800 md:flex-row md:items-center md:justify-between">
                <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Integrated terminal</h2>
                <div
                  data-testid={`${testIdPrefix}-terminal-controls`}
                  className="flex min-w-0 flex-col items-stretch gap-2 md:flex-row md:items-center md:justify-end"
                >
                  <select
                    data-testid={`${testIdPrefix}-terminal-select`}
                    value={selectedSessionId}
                    onChange={(event) => setSelectedSessionId(event.target.value)}
                    disabled={!hasTerminal || selectableSessions.length === 0}
                    className="min-w-0 w-full max-w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 md:w-[20rem] lg:w-[24rem] dark:border-gray-700 dark:bg-neutral-800 dark:text-gray-100"
                    aria-label={terminalSelectLabel}
                    title={selectedSessionName || undefined}
                  >
                    <option value="">Select terminal</option>
                    {selectableSessions.map((session) => (
                      <option key={session.id} value={session.id}>
                        {session.name}
                      </option>
                    ))}
                  </select>
                  <Button
                    type="button"
                    size="sm"
                    loading={creatingTerminal}
                    disabled={!hasTerminal || creatingTerminal || !getClankyClientCapabilities().terminalManagement}
                    onClick={() => void handleCreateTerminal()}
                  >
                    New
                  </Button>
                </div>
              </div>
              <div className="flex min-h-0 flex-1 overflow-hidden">
                {selectedSession ? (
                  <TerminalSessionDetails
                    terminalSessionId={selectedSessionId}
                    forcedFocusMode={true}
                  />
                ) : (
                  <div className="flex h-full items-center justify-center px-4 text-sm text-gray-500 dark:text-gray-400">
                    {emptyTerminalMessage}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
        </div>
      </div>
      </div>

      <input
        ref={uploadInputRef}
        type="file"
        className="hidden"
        disabled={readOnly}
        onChange={(event) => {
          void handleUploadInputChange(event);
        }}
        aria-label="Upload file"
      />

      {explorer.uploadProgress && (
        <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-100">
          Uploading {formatFileSize(explorer.uploadProgress.bytesUploaded)} of {formatFileSize(explorer.uploadProgress.totalBytes)}
        </div>
      )}

      <Modal
        isOpen={!readOnly && renameTarget !== null}
        onClose={() => {
          if (!renamingNode) {
            closeRenameModal();
          }
        }}
        title="Rename selected item"
        size="sm"
        showCloseButton={!renamingNode}
        closeOnOverlayClick={!renamingNode}
        footer={(
          <>
            <Button variant="ghost" onClick={closeRenameModal} disabled={renamingNode}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="file-explorer-rename-form"
              variant="ghost"
              loading={renamingNode}
              disabled={!renameInputValue.trim()}
            >
              Rename
            </Button>
          </>
        )}
      >
        <form id="file-explorer-rename-form" className="space-y-3" onSubmit={handleRenameSubmit}>
          <label className="block text-sm font-medium text-gray-900 dark:text-gray-100" htmlFor="file-explorer-rename-input">
            New name
          </label>
          <input
            id="file-explorer-rename-input"
            type="text"
            value={renameInputValue}
            disabled={renamingNode}
            onChange={(event) => setRenameInputValue(event.target.value)}
            className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-700 dark:bg-neutral-800 dark:text-gray-100"
            autoFocus
          />
        </form>
      </Modal>

      <ConfirmModal
        isOpen={!readOnly && deleteTarget !== null}
        onClose={() => {
          if (!deletingNode) {
            setDeleteTarget(null);
          }
        }}
        onConfirm={() => {
          void handleConfirmDelete();
        }}
        title="Delete selected item"
        message={deleteTarget
          ? `Delete ${deleteTarget.kind} "${deleteTarget.name}"?${deleteTarget.kind === "directory" ? " This will delete its contents." : ""}`
          : "Delete the selected item?"}
        confirmLabel="Delete"
        loading={deletingNode}
        variant="danger"
      />

      <TerminalSessionModeModal
        isOpen={tmuxPromptOpen && canPromptForTerminalTmux}
        submitting={creatingTerminal}
        onClose={() => setTmuxPromptOpen(false)}
        onSelect={(useTmux) => createTerminal({ useTmux })}
      />

      <WorkspaceFileConflictModal
        isOpen={!readOnly && conflictState?.kind === "save_conflict"}
        title="File changed outside the code explorer"
        message={conflictState?.message ?? ""}
        confirmLabel="Overwrite file"
        onCancel={explorer.dismissConflict}
        onConfirm={() => {
          void explorer.retrySaveWithOverwrite();
        }}
      />

      <WorkspaceFileConflictModal
        isOpen={conflictState?.kind === "reload_conflict"}
        title="Reload required"
        message={conflictState?.message ?? ""}
        confirmLabel="Discard local changes and reload"
        onCancel={explorer.dismissConflict}
        onConfirm={() => {
          void explorer.discardLocalChangesAndReload();
        }}
      />

      <Modal
        isOpen={rootPickerOpen}
        onClose={closeRootPicker}
        title="Change explorer root"
        size="md"
        footer={(
           <>
             <Button variant="ghost" onClick={closeRootPicker}>
               Cancel
             </Button>
             <Button
               variant="ghost"
               disabled={activeRootDirectory === defaultRootDirectory.trim()}
               onClick={() => {
                 void applyRootAndClose(defaultRootDirectory);
               }}
              >
               Reset root
              </Button>
              <Button
               type="submit"
               form="explorer-root-picker-form"
               variant="ghost"
               disabled={!normalizedRootInputValue || !pickerHasChanges || fullTreePreference.loading || fullTreePreference.saving}
              >
               Apply changes
              </Button>
            </>
          )}
        >
         <form id="explorer-root-picker-form" className="flex flex-col gap-4" onSubmit={handleRootSubmit}>
          <div className="space-y-1">
            <label
              htmlFor={`${testIdPrefix}-explorer-root-directory`}
              className="text-sm font-medium text-gray-900 dark:text-gray-100"
            >
              Explorer root directory
            </label>
          </div>
          <input
            id={`${testIdPrefix}-explorer-root-directory`}
            type="text"
            value={rootInputValue}
            onChange={(event) => setRootInputValue(event.target.value)}
           aria-label="Explorer root directory"
            placeholder={defaultRootDirectory}
            className="min-w-0 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-700 dark:bg-neutral-800 dark:text-gray-100"
          />
          <label className="flex items-start gap-3 rounded-lg border border-gray-200 px-3 py-3 dark:border-gray-700">
            <input
              type="checkbox"
              checked={loadFullTreeInput}
              onChange={(event) => setLoadFullTreeInput(event.target.checked)}
              disabled={fullTreePreference.loading || fullTreePreference.saving}
              className="mt-0.5 h-4 w-4 rounded border-gray-300 text-gray-900 focus:ring-gray-500 dark:border-gray-600 dark:bg-neutral-900 dark:text-neutral-100"
            />
            <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">
              Load everything at once
            </span>
          </label>
        </form>
      </Modal>

    </>
  );
}
