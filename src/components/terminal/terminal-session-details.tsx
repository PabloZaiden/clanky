/**
 * Terminal session detail view.
 * Reuses the shared xterm terminal infrastructure (renderer, keyboard, clipboard,
 * resize, focus mode) from the terminal module but fetches data through the
 * canonical terminal session API and connects via /api/terminal.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { useTerminalSession } from "../../hooks/useTerminalSession";
import { isVisualViewportReduced, useHeaderActions, useToast, useVisualViewport } from "@pablozaiden/webapp/web";
import { writeTextToClipboard } from "../../utils";
import {
  TERMINAL_PADDING_BOTTOM_PX,
  TERMINAL_PADDING_TOP_PX,
  TERMINAL_PADDING_X_PX,
} from "./terminal-constants";
import { TerminalInfoSection } from "./terminal-info-section";
import { TouchControlsSection } from "./touch-controls-section";
import { ClipboardFallbackCard } from "./clipboard-fallback-card";
import { useTerminalModifiers } from "./use-terminal-modifiers";
import { useTerminalKeyboard } from "./use-terminal-keyboard";
import { useClipboard } from "./use-clipboard";
import { useTerminalConnection } from "./use-terminal-connection";
import { useTerminalRenderer } from "./use-terminal-renderer";
import { useFocusMode } from "./use-focus-mode";
import { FocusModeBar } from "./focus-mode-bar";
import { getFocusModeViewportStyle } from "./use-visual-viewport";

export interface TerminalSessionDetailsProps {
  terminalSessionId: string;
  onMissingEntity?: () => void;
  copyTextToClipboard?: (text: string) => Promise<void>;
  forcedFocusMode?: boolean;
  showHeaderAction?: boolean;
}

export function TerminalSessionDetails({
  terminalSessionId,
  onMissingEntity,
  copyTextToClipboard: copyClipboardFn = writeTextToClipboard,
  forcedFocusMode = false,
  showHeaderAction = false,
}: TerminalSessionDetailsProps) {
  const toast = useToast();
  const { error: showErrorToast } = toast;
  const {
    session,
    loading,
    error,
    notFound,
    deleteSession: _deleteSession,
    refresh,
  } = useTerminalSession(terminalSessionId);
  useEffect(() => {
    if (notFound) {
      onMissingEntity?.();
    }
  }, [notFound, onMissingEntity]);

  const terminalContainerRef = useRef<HTMLDivElement>(null);
  const focusModeLayerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const [rendererSessionId, setRendererSessionId] = useState<string>();

  const focusTerminal = useCallback(() => {
    terminalRef.current?.focus();
  }, []);

  const terminalUrl = useMemo(() => {
    if (!session || rendererSessionId !== terminalSessionId) {
      return null;
    }
    return `/api/terminal?terminalSessionId=${encodeURIComponent(terminalSessionId)}&restore=1`;
  }, [rendererSessionId, session, terminalSessionId]);

  const clipboard = useClipboard({ terminalRef, focusTerminal, showErrorToast, copyTextToClipboard: copyClipboardFn });

  const connection = useTerminalConnection({
    terminalUrl,
    terminalRef,
    fitAddonRef,
    focusTerminal,
    refresh,
    showErrorToast,
    copyTerminalClipboardText: clipboard.copyTerminalClipboardText,
    clearSelectedTerminalText: clipboard.clearSelectedTerminalText,
  });

  const modifiers = useTerminalModifiers(focusTerminal);

  const keyboard = useTerminalKeyboard({
    terminalModifiers: modifiers.terminalModifiers,
    terminalModifiersRef: modifiers.terminalModifiersRef,
    sendTerminalInput: connection.sendTerminalInput,
    resetTerminalModifiers: modifiers.resetTerminalModifiers,
    showErrorToast,
  });

  const { isFocusMode, toggleFocusMode } = useFocusMode(forcedFocusMode);
  const isNativeIOS = typeof window !== "undefined" && window.webappNativeToolbar !== undefined;
  useHeaderActions({
    primary: showHeaderAction && session && !forcedFocusMode ? [{
      id: "terminal-focus-mode",
      label: isFocusMode ? "Exit Focus Mode" : "Focus Mode",
      systemImage: isFocusMode ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
      onAction: toggleFocusMode,
    }] : undefined,
  });
  const usesFullscreenLayer = isFocusMode && !forcedFocusMode && !isNativeIOS;
  const hasTerminalSession = session !== null;

  // Escape route-level containing blocks without mutating the framework header.
  useLayoutEffect(() => {
    const layer = focusModeLayerRef.current;
    if (!layer || typeof layer.showPopover !== "function") {
      return;
    }

    if (usesFullscreenLayer) {
      layer.setAttribute("popover", "manual");
      if (!layer.matches(":popover-open")) {
        layer.showPopover();
      }
      return () => {
        if (layer.matches(":popover-open")) {
          layer.hidePopover();
        }
        layer.removeAttribute("popover");
      };
    }

    layer.removeAttribute("popover");
  }, [hasTerminalSession, usesFullscreenLayer]);

  const visualViewport = useVisualViewport(isFocusMode && !forcedFocusMode);
  const viewport = usesFullscreenLayer ? visualViewport : null;
  const hasNativeKeyboard = isNativeIOS && isVisualViewportReduced(
    visualViewport, window.innerHeight, window.visualViewport?.scale,
  );

  const prevViewportHeightRef = useRef<number | null>(null);
  useEffect(() => {
    if (!viewport) {
      prevViewportHeightRef.current = null;
      return;
    }
    if (prevViewportHeightRef.current === viewport.height) {
      return;
    }
    prevViewportHeightRef.current = viewport.height;
    const raf1 = requestAnimationFrame(() => {
      const raf2 = requestAnimationFrame(() => {
        connection.syncTerminalSize({ fit: true });
      });
      rafCleanup.current = raf2;
    });
    const rafCleanup = { current: 0 as number };
    return () => {
      cancelAnimationFrame(raf1);
      if (rafCleanup.current) {
        cancelAnimationFrame(rafCleanup.current);
      }
    };
  }, [viewport?.height, connection.syncTerminalSize]); // eslint-disable-line react-hooks/exhaustive-deps

  const focusModeContainerStyle = getFocusModeViewportStyle(usesFullscreenLayer, viewport);

  useTerminalRenderer({
    sessionConfigId: session?.config.id,
    onReady: setRendererSessionId,
    terminalContainerRef,
    terminalRef,
    fitAddonRef,
    terminalReadyRef: connection.terminalReadyRef,
    sendTerminalKeystroke: keyboard.sendTerminalKeystroke,
    sendTerminalResize: connection.sendTerminalResize,
    sendTerminalInput: connection.sendTerminalInput,
    syncTerminalSelectionState: clipboard.syncTerminalSelectionState,
    syncTerminalSize: connection.syncTerminalSize,
    flushPendingOutput: connection.flushPendingOutput,
    showErrorToast,
  });

  if (loading && !session) {
    return <div className="p-6 text-gray-500 dark:text-gray-400">Loading terminal session...</div>;
  }

  if (notFound && onMissingEntity) {
    return null;
  }

  if (!session) {
    return (
      <div className="p-6">
        <p className="mt-4 text-red-600 dark:text-red-400">{error || "Terminal session not found."}</p>
      </div>
    );
  }

  const touchControlProps = {
    terminalModifiers: modifiers.terminalModifiers,
    hasSelectedTerminalText: clipboard.hasSelectedTerminalText,
    toggleTerminalModifier: modifiers.toggleTerminalModifier,
    resetTerminalModifiers: modifiers.resetTerminalModifiers,
    copySelectedTerminalText: clipboard.copySelectedTerminalText,
    sendEncodedTerminalKey: keyboard.sendEncodedTerminalKey,
    sendCtrlC: keyboard.sendCtrlC,
  };

  function renderClipboardFallback(compact: boolean) {
    if (clipboard.pendingTerminalClipboardText === null) {
      return null;
    }
    return (
      <ClipboardFallbackCard
        pendingText={clipboard.pendingTerminalClipboardText}
        onDismiss={() => clipboard.setPendingTerminalClipboardText(null)}
        onRetry={clipboard.retryPendingTerminalClipboardCopy}
        compact={compact}
      />
    );
  }

  return (
    <div
      className={
        usesFullscreenLayer
          ? "fixed inset-0 z-50 m-0 flex h-dvh min-h-0 w-screen max-h-none max-w-none flex-col border-0 bg-[#1e1e1e] p-0"
          : isFocusMode
            ? "flex min-h-0 min-w-0 flex-1 flex-col bg-[#1e1e1e]"
            : "flex min-h-0 flex-1 flex-col"
      }
      ref={focusModeLayerRef}
      style={focusModeContainerStyle}
    >
      <div
        className={
          isFocusMode
            ? "flex min-h-0 flex-1 flex-col overflow-hidden"
            : "flex-1 min-h-0 flex flex-col gap-2 overflow-hidden p-2 sm:p-3"
        }
      >
        {!isFocusMode && (
          <>
            <TerminalInfoSection session={session} />

            <TouchControlsSection
              {...touchControlProps}
              onEnterFocusMode={toggleFocusMode}
            />

            {renderClipboardFallback(false)}
          </>
        )}

        <div
          className={
            isFocusMode
              ? "min-h-0 flex flex-1 flex-col overflow-hidden bg-[#1e1e1e]"
              : "min-h-0 flex flex-1 flex-col overflow-hidden rounded-sm border border-gray-200 dark:border-gray-700 bg-[#1e1e1e] dark:bg-[#1e1e1e]"
          }
        >
          <div
            ref={terminalContainerRef}
            className="relative box-border min-h-0 h-full flex-1 bg-[#1e1e1e] w-full caret-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400"
            style={{
              caretColor: "transparent",
              padding: `${TERMINAL_PADDING_TOP_PX}px ${TERMINAL_PADDING_X_PX}px ${TERMINAL_PADDING_BOTTOM_PX}px`,
            }}
          />
        </div>
      </div>

      {isFocusMode && renderClipboardFallback(true)}

      {isFocusMode && !forcedFocusMode && (
        <FocusModeBar
          {...touchControlProps}
          reserveBottomInset={!hasNativeKeyboard}
          onExitFocusMode={toggleFocusMode}
        />
      )}

    </div>
  );
}
