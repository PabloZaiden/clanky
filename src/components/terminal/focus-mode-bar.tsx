import { useMemo } from "react";
import {
  hasActiveTerminalModifiers,
  type TerminalModifierState,
  type TerminalSpecialKey,
} from "../../utils/terminal-keys";
import { Button } from "@pablozaiden/webapp/web";
import { TERMINAL_THEME } from "@/shared/terminal-palette";
import { ActionIcon, ArrowDownIcon, ArrowUpIcon, CloseIcon } from "../common/Icons";

const btnClass = "min-h-10 shrink-0 whitespace-nowrap rounded-md !px-2 !font-mono !text-sm !text-[#a2adba] hover:!bg-white/10 aria-pressed:!bg-white/20";
const keyBarStyle = { WebkitOverflowScrolling: "touch", "--wapp-primary": TERMINAL_THEME.brightCyan } as const;

export interface FocusModeBarProps {
  terminalModifiers: TerminalModifierState;
  hasSelectedTerminalText: boolean;
  toggleTerminalModifier: (modifier: keyof TerminalModifierState) => void;
  resetTerminalModifiers: () => void;
  copySelectedTerminalText: () => void;
  sendEncodedTerminalKey: (key: TerminalSpecialKey | string) => void;
  sendCtrlC: () => void;
  reserveBottomInset: boolean;
  onExitFocusMode?: () => void;
}

export function FocusModeBar({
  terminalModifiers,
  hasSelectedTerminalText,
  toggleTerminalModifier,
  resetTerminalModifiers,
  copySelectedTerminalText,
  sendEncodedTerminalKey,
  sendCtrlC,
  reserveBottomInset,
  onExitFocusMode,
}: FocusModeBarProps) {
  const hasModifiers = useMemo(
    () => hasActiveTerminalModifiers(terminalModifiers),
    [terminalModifiers],
  );

  return (
    <div
      className={`shrink-0${reserveBottomInset ? " safe-area-bottom" : ""}`}
    >
      <div
        className="hide-scrollbar flex items-center gap-1 overflow-x-auto px-1.5 py-1.5 sm:px-3.5"
        style={keyBarStyle}
      >
        {onExitFocusMode && <Button preserveFocus
          variant="ghost"
          size="xs"
          className={`${btnClass} text-gray-300`}
          onClick={onExitFocusMode}
          aria-label="Exit focus mode"
          title="Exit focus mode"
        >
          <CloseIcon className="text-(--wapp-primary)" />
        </Button>}

        {/* Modifier toggles */}
        <Button preserveFocus
          variant={terminalModifiers.ctrl ? "primary" : "ghost"}
          size="xs"
          className={btnClass}
          aria-pressed={terminalModifiers.ctrl}
          onClick={() => toggleTerminalModifier("ctrl")}
        >
          ctrl
        </Button>
        <Button preserveFocus
          variant={terminalModifiers.alt ? "primary" : "ghost"}
          size="xs"
          className={btnClass}
          aria-pressed={terminalModifiers.alt}
          onClick={() => toggleTerminalModifier("alt")}
        >
          alt
        </Button>
        <Button preserveFocus
          variant={terminalModifiers.shift ? "primary" : "ghost"}
          size="xs"
          className={btnClass}
          aria-pressed={terminalModifiers.shift}
          onClick={() => toggleTerminalModifier("shift")}
        >
          shift
        </Button>
        {hasModifiers && (
          <Button preserveFocus
            variant="ghost"
            size="xs"
            className={`${btnClass} text-gray-400`}
            onClick={resetTerminalModifiers}
            aria-label="Clear modifiers"
            title="Clear modifiers"
          >
            <CloseIcon className="text-(--wapp-primary)" />
          </Button>
        )}

        {/* Special keys */}
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} onClick={() => sendEncodedTerminalKey("Escape")}>
          esc
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} onClick={() => sendEncodedTerminalKey("Tab")}>
          tab
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Enter" onClick={() => sendEncodedTerminalKey("Enter")}>
          <ActionIcon name="enter" size="size-4" />
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Backspace" onClick={() => sendEncodedTerminalKey("Backspace")}>
          <ActionIcon name="backspace" size="size-4" />
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Space" onClick={() => sendEncodedTerminalKey("Space")}>
          <ActionIcon name="space" size="size-4" />
        </Button>

        {/* Arrow keys */}
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Arrow left" onClick={() => sendEncodedTerminalKey("ArrowLeft")}>
          <ArrowUpIcon className="-rotate-90 text-(--wapp-primary)" />
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Arrow up" onClick={() => sendEncodedTerminalKey("ArrowUp")}>
          <ArrowUpIcon className="text-(--wapp-primary)" />
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Arrow down" onClick={() => sendEncodedTerminalKey("ArrowDown")}>
          <ArrowDownIcon className="text-(--wapp-primary)" />
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Arrow right" onClick={() => sendEncodedTerminalKey("ArrowRight")}>
          <ArrowUpIcon className="rotate-90 text-(--wapp-primary)" />
        </Button>

        {/* Actions */}
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} onClick={sendCtrlC}>
          ^C
        </Button>
        <Button preserveFocus
          variant="ghost"
          size="xs"
          className={btnClass}
          disabled={!hasSelectedTerminalText}
          onClick={copySelectedTerminalText}
        >
          Copy
        </Button>
      </div>
    </div>
  );
}
