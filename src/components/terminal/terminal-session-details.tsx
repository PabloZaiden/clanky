import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { useTerminalSession } from "../../hooks/useTerminalSession";
import { ErrorState, LoadingState, Modal, useHeaderActions, useToast } from "@pablozaiden/webapp/web";
import { TERMINAL_THEME } from "@/shared/terminal-palette";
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
import { TerminalKeyBar } from "./terminal-key-bar";

export interface TerminalSessionDetailsProps {
  terminalSessionId: string;
  onMissingEntity?: () => void;
  embedded?: boolean;
  routePending?: boolean;
  showHeaderAction?: boolean;
}

export function TerminalSessionDetails({
  terminalSessionId,
  onMissingEntity,
  embedded = false,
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
    refresh,
  } = useTerminalSession(terminalSessionId);
  useEffect(() => {
    if (notFound) {
      onMissingEntity?.();
    }
  }, [notFound, onMissingEntity]);

  const terminalContainerRef = useRef<HTMLDivElement>(null);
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

  const clipboard = useClipboard({ terminalRef, focusTerminal, showErrorToast });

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

  const [showInfo, setShowInfo] = useState(false);
  const [showKeys, setShowKeys] = useState(true);
  useHeaderActions({
    overflow: showHeaderAction && session && !embedded ? [{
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

  useTerminalRenderer({
    sessionConfigId: session?.config.id,
    onReady: setRendererSessionId,
    terminalContainerRef,
    terminalRef,
    fitAddonRef,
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
        embedded
          ? "flex min-h-0 min-w-0 flex-1 flex-col"
          : "mx-2 mb-2 mt-1 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl sm:mx-6 sm:mb-[22px] sm:mt-1.5"
      }
      style={{ background: TERMINAL_THEME.background }}
    >
      {!embedded && (
        <Modal isOpen={showInfo} onClose={() => setShowInfo(false)} title="Terminal info">
          <TerminalInfoSection session={session} />
        </Modal>
      )}
      {!embedded && session.state.error ? <ErrorState title="Terminal error" description={session.state.error} /> : null}
      <div
        className={`flex min-h-0 flex-1 flex-col overflow-hidden ${embedded ? "" : "px-2 pt-2 sm:px-5 sm:pt-[18px]"}`}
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

      {renderClipboardFallback(embedded)}

      {showKeys && !embedded && (
        <TerminalKeyBar {...touchControlProps} />
      )}

    </div>
  );
}
