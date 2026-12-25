import { useEffect, useMemo, useRef } from "react";
import type { FileExplorerTarget } from "./workspaceFileActions";

export interface FileExplorerRequestOperation {
  channel: string | null;
  signal: AbortSignal;
  isCurrent: () => boolean;
  release: () => void;
}

export interface FileExplorerRequestScope {
  target: FileExplorerTarget;
  targetKey: string;
  isCurrent: () => boolean;
  createOperation: (
    signal?: AbortSignal,
    channel?: string,
  ) => FileExplorerRequestOperation;
  dispose: () => void;
}

export function getFileExplorerTargetKey(target: FileExplorerTarget): string {
  return JSON.stringify([target.type, target.id, target.startDirectory ?? ""]);
}

export function createFileExplorerRequestScope(
  target: FileExplorerTarget,
  targetKey: string,
  isTargetCurrent: () => boolean,
): FileExplorerRequestScope {
  const controller = new AbortController();

  const isCurrent = (): boolean => (
    isTargetCurrent()
    && !controller.signal.aborted
  );

  return {
    target,
    targetKey,
    isCurrent,
    dispose: () => controller.abort(),
    createOperation: (
      operationSignal?: AbortSignal,
      channel?: string,
    ): FileExplorerRequestOperation => {
      const channelController = channel ? new AbortController() : null;
      const operationSignalWithChannel = channelController
        ? combineFileExplorerAbortSignals(channelController.signal, operationSignal)
        : operationSignal;
      const signal = operationSignalWithChannel
        ? combineFileExplorerAbortSignals(controller.signal, operationSignalWithChannel)
        : controller.signal;
      let released = false;
      return {
        channel: channel ?? null,
        signal,
        isCurrent: () => (
          !released
          && isCurrent()
          && !signal.aborted
        ),
        release: () => {
          if (released) {
            return;
          }
          released = true;
          channelController?.abort();
        },
      };
    },
  };
}

export function isFileExplorerAbortError(requestError: unknown): boolean {
  return (
    (requestError instanceof DOMException && requestError.name === "AbortError")
    || (requestError instanceof Error && requestError.name === "AbortError")
  );
}

function combineFileExplorerAbortSignals(
  primarySignal: AbortSignal,
  secondarySignal?: AbortSignal,
): AbortSignal {
  if (!secondarySignal || secondarySignal === primarySignal) {
    return primarySignal;
  }
  return AbortSignal.any([primarySignal, secondarySignal]);
}

export function useFileExplorerRequestScope(
  target: FileExplorerTarget,
  lifecycleKey: string,
): FileExplorerRequestScope {
  const targetKey = JSON.stringify([getFileExplorerTargetKey(target), lifecycleKey]);
  const activeTargetKeyRef = useRef(targetKey);
  const targetGenerationRef = useRef(0);

  if (activeTargetKeyRef.current !== targetKey) {
    activeTargetKeyRef.current = targetKey;
    targetGenerationRef.current += 1;
  }

  const scope = useMemo<FileExplorerRequestScope>(() => {
    const targetGeneration = targetGenerationRef.current;
    return createFileExplorerRequestScope(
      target,
      targetKey,
      () => (
        activeTargetKeyRef.current === targetKey
        && targetGenerationRef.current === targetGeneration
      ),
    );
  }, [targetKey]);

  useEffect(() => {
    return () => {
      scope.dispose();
    };
  }, [scope]);

  return scope;
}
