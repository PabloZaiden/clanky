import { useMemo } from "react";
import {
  hasActiveTerminalModifiers,
  type TerminalModifierState,
  type TerminalSpecialKey,
} from "../../utils/terminal-keys";
import { Button } from "@pablozaiden/webapp/web";

const btnClass = "min-h-[28px] shrink-0 whitespace-nowrap rounded-md px-2 py-0.5 text-[11px]";

const separatorClass = "mx-0.5 h-4 w-px shrink-0 bg-neutral-600";

export interface FocusModeBarProps {
  terminalModifiers: TerminalModifierState;
  hasSelectedTerminalText: boolean;
  toggleTerminalModifier: (modifier: keyof TerminalModifierState) => void;
  resetTerminalModifiers: () => void;
  copySelectedTerminalText: () => void;
  sendEncodedTerminalKey: (key: TerminalSpecialKey | string) => void;
  sendCtrlC: () => void;
  reserveBottomInset: boolean;
  onExitFocusMode: () => void;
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
      className={`shrink-0 bg-[#1e1e1e]${reserveBottomInset ? " safe-area-bottom" : ""}`}
    >
      <div
        className="hide-scrollbar flex items-center gap-1 overflow-x-auto px-1.5 py-1.5"
        style={{ WebkitOverflowScrolling: "touch" }}
      >
        {/* Exit focus mode */}
        <Button preserveFocus
          variant="ghost"
          size="xs"
          className={`${btnClass} text-gray-300`}
          onClick={onExitFocusMode}
          aria-label="Exit focus mode"
          title="Exit focus mode"
        >
          ✕
        </Button>

        <span className={separatorClass} aria-hidden="true" />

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
            ✕
          </Button>
        )}

        <span className={separatorClass} aria-hidden="true" />

        {/* Special keys */}
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} onClick={() => sendEncodedTerminalKey("Escape")}>
          esc
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} onClick={() => sendEncodedTerminalKey("Tab")}>
          tab
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Enter" onClick={() => sendEncodedTerminalKey("Enter")}>
          ⏎
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Backspace" onClick={() => sendEncodedTerminalKey("Backspace")}>
          ⌫
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Space" onClick={() => sendEncodedTerminalKey("Space")}>
          ␣
        </Button>

        <span className={separatorClass} aria-hidden="true" />

        {/* Arrow keys */}
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Arrow left" onClick={() => sendEncodedTerminalKey("ArrowLeft")}>
          ◀
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Arrow up" onClick={() => sendEncodedTerminalKey("ArrowUp")}>
          ▲
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Arrow down" onClick={() => sendEncodedTerminalKey("ArrowDown")}>
          ▼
        </Button>
        <Button preserveFocus variant="ghost" size="xs" className={btnClass} aria-label="Arrow right" onClick={() => sendEncodedTerminalKey("ArrowRight")}>
          ▶
        </Button>

        <span className={separatorClass} aria-hidden="true" />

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
