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
import { ErrorState, isVisualViewportReduced, LoadingState, Modal, useHeaderActions, useToast, useVisualViewport } from "@pablozaiden/webapp/web";
import { TERMINAL_THEME } from "@/shared/terminal-palette";
import { ActionIcon } from "../common/Icons";
import { writeTextToClipboard } from "../../utils";
import {
  TERMINAL_PADDING_BOTTOM_PX,
  TERMINAL_PADDING_TOP_PX,
  TERMINAL_PADDING_X_PX,
} from "./terminal-constants";
import { TerminalInfoSection } from "./terminal-info-section";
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
  routePending?: boolean;
  showHeaderAction?: boolean;
}

export function TerminalSessionDetails({
  terminalSessionId,
  onMissingEntity,
  copyTextToClipboard: copyClipboardFn = writeTextToClipboard,
  forcedFocusMode = false,
  routePending,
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
  const [showInfo, setShowInfo] = useState(false);
  const [showKeys, setShowKeys] = useState(true);
  const isNativeIOS = typeof window !== "undefined" && window.webappNativeToolbar !== undefined;
  useHeaderActions({
    primary: showHeaderAction && session && !forcedFocusMode ? [{
      id: "terminal-focus-mode",
      label: isFocusMode ? "Exit focus mode" : "Focus mode",
      icon: <ActionIcon name={isFocusMode ? "collapse" : "expand"} size="size-4" />,
      systemImage: isFocusMode ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
      onAction: toggleFocusMode,
    }] : undefined,
    overflow: showHeaderAction && session && !isFocusMode ? [{
      id: "terminal-info",
      label: "Terminal info",
      systemImage: "info.circle",
      onAction: () => setShowInfo(true),
    }, {
      id: "terminal-keys",
      label: showKeys ? "Hide touch controls" : "Show touch controls",
      systemImage: "keyboard",
      onAction: () => {
        if (showKeys) modifiers.resetTerminalModifiers();
        setShowKeys(!showKeys);
      },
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
    return <LoadingState title="Loading terminal session" routePending={routePending} />;
  }

  if (notFound && onMissingEntity) {
    return null;
  }

  if (!session) {
    return <ErrorState title="Terminal session not found" description={error ?? undefined} />;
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
          ? "fixed inset-0 z-50 m-0 flex h-dvh min-h-0 w-screen max-h-none max-w-none flex-col border-0 p-0"
          : isFocusMode
            ? "flex min-h-0 min-w-0 flex-1 flex-col"
            : "mx-2 mb-2 mt-1 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl sm:mx-6 sm:mb-[22px] sm:mt-1.5"
      }
      ref={focusModeLayerRef}
      style={{ ...focusModeContainerStyle, background: TERMINAL_THEME.background }}
    >
      {!isFocusMode && (
        <Modal isOpen={showInfo} onClose={() => setShowInfo(false)} title="Terminal info">
          <TerminalInfoSection session={session} />
        </Modal>
      )}
      {!isFocusMode && session.state.error ? <ErrorState title="Terminal error" description={session.state.error} /> : null}
      <div
        className={`flex min-h-0 flex-1 flex-col overflow-hidden ${isFocusMode ? "" : "px-2 pt-2 sm:px-5 sm:pt-[18px]"}`}
      >
        <div
          ref={terminalContainerRef}
          className="relative box-border min-h-0 h-full flex-1 w-full caret-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--wapp-primary)"
          style={{
            caretColor: "transparent",
            padding: `${TERMINAL_PADDING_TOP_PX}px ${TERMINAL_PADDING_X_PX}px ${TERMINAL_PADDING_BOTTOM_PX}px`,
          }}
        />
      </div>

      {renderClipboardFallback(isFocusMode)}

      {(isFocusMode || showKeys) && !forcedFocusMode && (
        <FocusModeBar
          {...touchControlProps}
          reserveBottomInset={isFocusMode && !hasNativeKeyboard}
          onExitFocusMode={isFocusMode ? toggleFocusMode : undefined}
        />
      )}

    </div>
  );
}
