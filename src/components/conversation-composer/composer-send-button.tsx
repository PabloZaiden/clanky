import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { FloatingPanel, FocusPreservingButton } from "@pablozaiden/webapp/web";
import { MicrophoneIcon } from "../common";

const TALK_HOLD_MS = 450;
const TALK_MOVE_THRESHOLD_PX = 10;

interface Press {
  pointerId: number;
  x: number;
  y: number;
  holding: boolean;
}

export function ComposerSendButton({
  disabled,
  empty,
  label,
  onPress,
  onStartVoice,
  onSendAsSideChat,
  children,
}: {
  disabled: boolean;
  empty: boolean;
  label: string;
  onPress?: () => void;
  onStartVoice?: () => Promise<void>;
  onSendAsSideChat?: () => void | Promise<void>;
  children: ReactNode;
}) {
  const canSideChat = Boolean(onSendAsSideChat && !empty && !disabled);
  const canTalk = Boolean(onStartVoice && !disabled && !canSideChat);
  const hasHoldAction = canSideChat || canTalk;
  const anchorRef = useRef<HTMLButtonElement>(null);
  const targetRef = useRef<HTMLButtonElement>(null);
  const pressRef = useRef<Press | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickRef = useRef(false);
  const openedByKeyboardRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(false);

  const cancel = useCallback((): void => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    const press = pressRef.current;
    pressRef.current = null;
    if (press && anchorRef.current?.hasPointerCapture(press.pointerId)) {
      anchorRef.current.releasePointerCapture(press.pointerId);
    }
    openedByKeyboardRef.current = false;
    setOpen(false);
    setSelected(false);
  }, []);

  useEffect(() => {
    if (open && canSideChat && openedByKeyboardRef.current) {
      requestAnimationFrame(() => targetRef.current?.focus());
    }
  }, [canSideChat, open]);

  useEffect(() => {
    if (!hasHoldAction) cancel();
    const handleBlur = (): void => {
      if (pressRef.current) suppressClickRef.current = true;
      cancel();
    };
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("blur", handleBlur);
      cancel();
    };
  }, [hasHoldAction, cancel]);

  function isOverTarget(x: number, y: number): boolean {
    const bounds = targetRef.current?.getBoundingClientRect();
    return Boolean(bounds && x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom);
  }

  function handlePointerDown(event: PointerEvent<HTMLButtonElement>): void {
    suppressClickRef.current = false;
    if (!hasHoldAction || !event.isPrimary || event.button !== 0) return;
    cancel();
    const press: Press = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, holding: false };
    pressRef.current = press;
    event.currentTarget.setPointerCapture(event.pointerId);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (pressRef.current !== press) return;
      press.holding = true;
      suppressClickRef.current = true;
      setOpen(true);
    }, TALK_HOLD_MS);
  }

  function handlePointerMove(event: PointerEvent<HTMLButtonElement>): void {
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    if (press.holding) {
      setSelected(isOverTarget(event.clientX, event.clientY));
    } else if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > TALK_MOVE_THRESHOLD_PX) {
      suppressClickRef.current = true;
      cancel();
    }
  }

  function handlePointerUp(event: PointerEvent<HTMLButtonElement>): void {
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    const overTarget = press.holding && isOverTarget(event.clientX, event.clientY);
    if (press.holding) {
      event.preventDefault();
      suppressClickRef.current = true;
      // For Side chat, keep the bubble open when released in place so iPhone and
      // desktop users can either hold-and-drag up OR hold, release, then tap it.
      if (canSideChat && !overTarget) {
        pressRef.current = null;
        if (anchorRef.current?.hasPointerCapture(press.pointerId)) {
          anchorRef.current.releasePointerCapture(press.pointerId);
        }
        setSelected(false);
        return;
      }
    }
    cancel();
    if (overTarget) {
      if (canSideChat) {
        void onSendAsSideChat?.();
      } else if (canTalk) {
        void onStartVoice?.();
      }
    }
  }

  function handleAnchorKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (!canSideChat) return;
    if (event.key === "ArrowUp" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      openedByKeyboardRef.current = true;
      setOpen(true);
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      cancel();
    }
  }

  const buttonTitle = canSideChat
    ? `${label}; hold or press Alt+Enter to send as side chat`
    : canTalk
      ? `${label}; hold and drag up to dictate`
      : label;

  return (
    <>
      <FocusPreservingButton
        ref={anchorRef}
        type={onPress || empty ? "button" : "submit"}
        disabled={disabled || (empty && !canTalk)}
        className="select-none"
        data-empty={empty || undefined}
        style={hasHoldAction ? { touchAction: "none", WebkitTouchCallout: "none" } : undefined}
        aria-label={label}
        aria-haspopup={canSideChat ? "menu" : undefined}
        aria-expanded={canSideChat ? open : undefined}
        aria-keyshortcuts={canSideChat ? "ArrowUp Shift+F10 ContextMenu" : undefined}
        title={buttonTitle}
        onKeyDown={handleAnchorKeyDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => { suppressClickRef.current = true; cancel(); }}
        onLostPointerCapture={() => { if (pressRef.current) { suppressClickRef.current = true; cancel(); } }}
        onContextMenu={(event) => { if (hasHoldAction) event.preventDefault(); }}
        onClick={(event) => {
          if (suppressClickRef.current && event.detail !== 0) {
            event.preventDefault();
            event.stopPropagation();
            suppressClickRef.current = false;
            return;
          }
          suppressClickRef.current = false;
          onPress?.();
        }}
      >
        <span className="clanky-composer-submit" aria-hidden="true">
          {children}
        </span>
      </FocusPreservingButton>
      <FloatingPanel
        open={open}
        anchorRef={anchorRef}
        onClose={() => {
          const restoreFocus = openedByKeyboardRef.current;
          cancel();
          if (restoreFocus) anchorRef.current?.focus();
        }}
        ariaLabel={canSideChat ? "Side chat action" : "Talk voice input"}
        role={canSideChat ? "menu" : "group"}
        placement="top-end"
        className="clanky-composer-panel rounded-full border p-1"
      >
        {canSideChat ? (
          <button
            ref={targetRef}
            type="button"
            role="menuitem"
            data-clanky-send-side-chat
            aria-label="Send as side chat"
            title="Send as side chat"
            className={`flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full px-3.5 text-sm font-medium ${selected
              ? "bg-blue-600 text-white" : "clanky-composer-button"}`}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                cancel();
                anchorRef.current?.focus();
              }
            }}
            onClick={() => { cancel(); void onSendAsSideChat?.(); }}
          >
            <span>Send as side chat</span>
          </button>
        ) : (
          <button
            ref={targetRef}
            type="button"
            aria-label="Start Talk"
            title="Release here to start Talk"
            className={`flex h-12 w-12 items-center justify-center rounded-full ${selected
              ? "bg-blue-600 text-white" : "clanky-composer-button"}`}
            onClick={() => { cancel(); if (canTalk) void onStartVoice?.(); }}
          >
            <MicrophoneIcon />
          </button>
        )}
      </FloatingPanel>
    </>
  );
}
