import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceFileEntry, WorkspaceFileNode } from "@/shared";
import {
  WorkspaceFileConflictError,
  deleteFileExplorerNodeApi,
  renameFileExplorerNodeApi,
  uploadFileExplorerFileApi,
  writeFileExplorerFileApi,
} from "./workspaceFileActions";
import {
  isFileExplorerAbortError,
} from "./file-explorer-request-scope";
import type {
  FileExplorerOperation,
  FileExplorerOperationFailure,
} from "./file-explorer-types";
import {
  createFileExplorerMutationCoordinator,
  type FileExplorerMutationOwner,
} from "./file-explorer-mutation-coordinator";
import type { FileExplorerRequestScope } from "./file-explorer-request-scope";
import type { UseFileExplorerTreeResult } from "./useFileExplorerTree";
import {
  LARGE_FILE_WARNING_THRESHOLD_BYTES,
  type UseFileExplorerDocumentResult,
} from "./useFileExplorerDocument";
import type { FileExplorerConflictController } from "./useFileExplorerConflicts";
import {
  getParentDirectory,
  isPathWithinOrEqual,
} from "./file-explorer-utils";

export interface UseFileExplorerMutationsOptions {
  conflicts: FileExplorerConflictController;
  onError: (requestError: unknown) => string;
  clearError: () => void;
}

export interface UseFileExplorerMutationsResult {
  savingFile: boolean;
  operationFailure: FileExplorerOperationFailure | null;
  uploadProgress: { bytesUploaded: number; totalBytes: number } | null;
  renameNode: (
    node: WorkspaceFileNode,
    newName: string,
    options?: { overwrite?: boolean },
  ) => Promise<WorkspaceFileEntry | null>;
  deleteNode: (node: WorkspaceFileNode) => Promise<boolean>;
  uploadFileToSelectedDirectory: (
    file: File,
    options?: { overwrite?: boolean; signal?: AbortSignal; targetDirectory?: string },
  ) => Promise<WorkspaceFileEntry | null>;
  saveCurrentFile: (options?: { overwrite?: boolean }) => Promise<boolean>;
  retrySaveWithOverwrite: () => Promise<boolean>;
}

export function useFileExplorerMutations(
  scope: FileExplorerRequestScope,
  tree: UseFileExplorerTreeResult,
  document: UseFileExplorerDocumentResult,
  savingFileRef: React.MutableRefObject<boolean>,
  options: UseFileExplorerMutationsOptions,
): UseFileExplorerMutationsResult {
  const {
    conflicts,
    onError,
    clearError,
  } = options;
  const [savingFile, setSavingFile] = useState(false);
  const [operationFailure, setOperationFailure] = useState<FileExplorerOperationFailure | null>(null);
  const [uploadProgress, setUploadProgress] = useState<{
    bytesUploaded: number;
    totalBytes: number;
  } | null>(null);
  const mutationCoordinatorRef = useRef<ReturnType<typeof createFileExplorerMutationCoordinator> | null>(null);
  if (!mutationCoordinatorRef.current) {
    mutationCoordinatorRef.current = createFileExplorerMutationCoordinator();
  }
  const uploadProgressOwnerRef = useRef<FileExplorerMutationOwner | null>(null);
  const stateTargetKeyRef = useRef(scope.targetKey);
  const hasCurrentTargetState = stateTargetKeyRef.current === scope.targetKey;

  const beginMutation = useCallback((
    kind: FileExplorerOperation,
    externalSignal?: AbortSignal,
  ): FileExplorerMutationOwner | null => {
    const result = mutationCoordinatorRef.current!.begin(scope, kind, externalSignal);
    if (result.reason === "busy") {
      setOperationFailure({
        operation: kind,
        message: "Another file operation is already in progress.",
        conflict: false,
      });
    }
    return result.owner;
  }, [scope]);

  const isCurrentMutation = useCallback((owner: FileExplorerMutationOwner): boolean =>
    mutationCoordinatorRef.current!.isCurrent(scope, owner), [scope]);

  const finishMutation = useCallback((owner: FileExplorerMutationOwner): void => {
    if (!mutationCoordinatorRef.current!.finish(owner)) {
      return;
    }

    if (owner.kind === "save" && owner.targetKey === scope.targetKey && scope.isCurrent()) {
      savingFileRef.current = false;
      setSavingFile(false);
    }
    if (uploadProgressOwnerRef.current === owner) {
      uploadProgressOwnerRef.current = null;
      if (owner.targetKey === scope.targetKey && scope.isCurrent()) {
        setUploadProgress(null);
      }
    }
  }, [savingFileRef, scope]);

  const saveCurrentFile = useCallback(async (saveOptions?: { overwrite?: boolean }) => {
    const activeFile = document.currentFile;
    if (!activeFile || activeFile.isImage || activeFile.isVideo || activeFile.isPdf || !scope.isCurrent()) {
      return false;
    }
    const owner = beginMutation("save");
    if (owner === null) {
      return false;
    }

    setOperationFailure(null);
    clearError();
    conflicts.dismissConflict();
    savingFileRef.current = true;
    setSavingFile(true);

    try {
      const response = await writeFileExplorerFileApi(scope.target, {
        path: activeFile.path,
        content: document.editorContent,
        expectedVersionToken: activeFile.versionToken,
        overwrite: saveOptions?.overwrite ?? false,
        startDirectory: scope.target.startDirectory ?? null,
      }, {
        startDirectory: scope.target.startDirectory,
        signal: owner.operation.signal,
      });
      if (!isCurrentMutation(owner)) {
        return false;
      }
      document.applySavedFile(response.file, document.editorContent);
      return true;
    } catch (requestError) {
      if (!isCurrentMutation(owner) || isFileExplorerAbortError(requestError)) {
        return false;
      }
      if (requestError instanceof WorkspaceFileConflictError) {
        setOperationFailure({
          operation: "save",
          message: requestError.message,
          conflict: true,
        });
        conflicts.setConflictState({
          kind: "save_conflict",
          message: requestError.message,
          currentFile: requestError.currentFile,
        });
        return false;
      }
      const message = onError(requestError);
      setOperationFailure({
        operation: "save",
        message,
        conflict: false,
      });
      return false;
    } finally {
      finishMutation(owner);
    }
  }, [
    beginMutation,
    conflicts,
    document,
    clearError,
    finishMutation,
    isCurrentMutation,
    onError,
    savingFileRef,
    scope,
  ]);

  const renameNode = useCallback(async (
    node: WorkspaceFileNode,
    newName: string,
    renameOptions?: { overwrite?: boolean },
  ) => {
    if (!scope.isCurrent()) {
      return null;
    }
    const owner = beginMutation("rename");
    if (owner === null) {
      return null;
    }

    setOperationFailure(null);
    clearError();

    try {
      if (document.isDirty && document.currentFile && isPathWithinOrEqual(document.currentFile.path, node.path)) {
        throw new Error("Save or discard local changes before modifying this item.");
      }
      const response = await renameFileExplorerNodeApi(scope.target, {
        path: node.path,
        newName,
        expectedVersionToken: document.currentFile?.path === node.path
          ? document.currentFile.versionToken
          : null,
        overwrite: renameOptions?.overwrite ?? false,
        startDirectory: scope.target.startDirectory ?? null,
      }, {
        startDirectory: scope.target.startDirectory,
        signal: owner.operation.signal,
      });
      if (!isCurrentMutation(owner)) {
        return null;
      }
      tree.selectNode(response.file);
      await tree.refreshTree(getParentDirectory(response.file.path));
      if (!isCurrentMutation(owner)) {
        return null;
      }
      if (document.currentFile && isPathWithinOrEqual(document.currentFile.path, response.previousPath)) {
        const renamedFilePath = response.file.path + document.currentFile.path.slice(response.previousPath.length);
        await document.openFile(renamedFilePath, {
          allowLargeFile: document.largeFileWarning === null
            && document.currentFile.size > LARGE_FILE_WARNING_THRESHOLD_BYTES,
        });
      }
      return response.file;
    } catch (requestError) {
      if (!isCurrentMutation(owner) || isFileExplorerAbortError(requestError)) {
        return null;
      }
      const message = onError(requestError);
      setOperationFailure({
        operation: "rename",
        message,
        conflict: false,
      });
      return null;
    } finally {
      finishMutation(owner);
    }
  }, [beginMutation, clearError, document, finishMutation, isCurrentMutation, onError, scope, tree]);

  const deleteNode = useCallback(async (node: WorkspaceFileNode) => {
    if (!scope.isCurrent()) {
      return false;
    }
    const owner = beginMutation("delete");
    if (owner === null) {
      return false;
    }

    setOperationFailure(null);
    clearError();

    try {
      if (document.isDirty && document.currentFile && isPathWithinOrEqual(document.currentFile.path, node.path)) {
        throw new Error("Save or discard local changes before modifying this item.");
      }
      const response = await deleteFileExplorerNodeApi(scope.target, {
        path: node.path,
        kind: node.kind,
        expectedVersionToken: document.currentFile?.path === node.path
          ? document.currentFile.versionToken
          : null,
        startDirectory: scope.target.startDirectory ?? null,
      }, {
        startDirectory: scope.target.startDirectory,
        signal: owner.operation.signal,
      });
      if (!isCurrentMutation(owner)) {
        return false;
      }
      const parentDirectory = getParentDirectory(response.deletedPath);
      tree.selectNode(null);
      if (
        document.currentFile
        && isPathWithinOrEqual(document.currentFile.path, response.deletedPath)
      ) {
        document.clearCurrentFile();
      }
      await tree.refreshTree(parentDirectory);
      return isCurrentMutation(owner);
    } catch (requestError) {
      if (!isCurrentMutation(owner) || isFileExplorerAbortError(requestError)) {
        return false;
      }
      const message = onError(requestError);
      setOperationFailure({
        operation: "delete",
        message,
        conflict: false,
      });
      return false;
    } finally {
      finishMutation(owner);
    }
  }, [beginMutation, clearError, document, finishMutation, isCurrentMutation, onError, scope, tree]);

  const uploadFileToSelectedDirectory = useCallback(async (
    file: File,
    uploadOptions?: { overwrite?: boolean; signal?: AbortSignal; targetDirectory?: string },
  ) => {
    if (!scope.isCurrent()) {
      return null;
    }
    const owner = beginMutation("upload", uploadOptions?.signal);
    if (owner === null) {
      return null;
    }
    const targetDirectory = uploadOptions?.targetDirectory ?? (
      tree.selectedNode?.kind === "directory"
        ? tree.selectedNode.path
        : tree.currentDirectory
    );

    setOperationFailure(null);
    clearError();
    uploadProgressOwnerRef.current = owner;
    setUploadProgress({ bytesUploaded: 0, totalBytes: file.size });
    try {
      const response = await uploadFileExplorerFileApi(
        scope.target,
        targetDirectory,
        file,
        {
          overwrite: uploadOptions?.overwrite ?? false,
          startDirectory: scope.target.startDirectory,
          signal: owner.operation.signal,
          onProgress: (progress) => {
            if (isCurrentMutation(owner)) {
              setUploadProgress(progress);
            }
          },
        },
      );
      if (!isCurrentMutation(owner)) {
        return null;
      }
      tree.selectNode(response.file);
      await tree.refreshTree(targetDirectory);
      return isCurrentMutation(owner) ? response.file : null;
    } catch (requestError) {
      if (!isCurrentMutation(owner) || isFileExplorerAbortError(requestError)) {
        return null;
      }
      const message = onError(requestError);
      setOperationFailure({
        operation: "upload",
        message,
        conflict: false,
      });
      return null;
    } finally {
      finishMutation(owner);
    }
  }, [beginMutation, clearError, finishMutation, isCurrentMutation, onError, scope, tree]);

  const retrySaveWithOverwrite = useCallback(async () => {
    conflicts.dismissConflict();
    return await saveCurrentFile({ overwrite: true });
  }, [conflicts, saveCurrentFile]);

  useEffect(() => {
    stateTargetKeyRef.current = scope.targetKey;
    savingFileRef.current = false;
    setSavingFile(false);
    setOperationFailure(null);
    uploadProgressOwnerRef.current = null;
    setUploadProgress(null);
    return () => {
      mutationCoordinatorRef.current!.dispose(scope);
    };
  }, [savingFileRef, scope]);

  return {
    savingFile: hasCurrentTargetState ? savingFile : false,
    operationFailure: hasCurrentTargetState ? operationFailure : null,
    uploadProgress: hasCurrentTargetState ? uploadProgress : null,
    renameNode,
    deleteNode,
    uploadFileToSelectedDirectory,
    saveCurrentFile,
    retrySaveWithOverwrite,
  };
}
