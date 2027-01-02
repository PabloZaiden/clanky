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

interface SendHoldMenuAction {
  id: "draft" | "side_chat";
  label: string;
  onSelect: () => void | Promise<void>;
}

export function ComposerSendButton({
  disabled,
  empty,
  label,
  onPress,
  onStartVoice,
  onCreateDraft,
  onSendAsSideChat,
  children,
}: {
  disabled: boolean;
  empty: boolean;
  label: string;
  onPress?: () => void;
  onStartVoice?: () => Promise<void>;
  onCreateDraft?: () => void | Promise<void>;
  onSendAsSideChat?: () => void | Promise<void>;
  children: ReactNode;
}) {
  const canCreateDraft = Boolean(onCreateDraft && !empty && !disabled);
  const canSideChat = Boolean(onSendAsSideChat && !empty && !disabled);
  const menuActions: SendHoldMenuAction[] = [];
  if (canCreateDraft && onCreateDraft) {
    menuActions.push({ id: "draft", label: "Create draft", onSelect: onCreateDraft });
  }
  if (canSideChat && onSendAsSideChat) {
    menuActions.push({ id: "side_chat", label: "Send as side chat", onSelect: onSendAsSideChat });
  }
  const hasMenuActions = menuActions.length > 0;
  const canTalk = Boolean(onStartVoice && !disabled && !hasMenuActions);
  const hasHoldAction = hasMenuActions || canTalk;
  const anchorRef = useRef<HTMLButtonElement>(null);
  const talkTargetRef = useRef<HTMLButtonElement>(null);
  const menuItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pressRef = useRef<Press | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickRef = useRef(false);
  const openedByKeyboardRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [talkSelected, setTalkSelected] = useState(false);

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
    setSelectedIndex(null);
    setTalkSelected(false);
  }, []);

  useEffect(() => {
    if (open && hasMenuActions && openedByKeyboardRef.current) {
      requestAnimationFrame(() => menuItemRefs.current[0]?.focus());
    }
  }, [hasMenuActions, open]);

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

  function isOverElement(element: HTMLElement | null | undefined, x: number, y: number): boolean {
    const bounds = element?.getBoundingClientRect();
    return Boolean(bounds && x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom);
  }

  function findHoveredMenuIndex(x: number, y: number): number | null {
    for (let index = 0; index < menuActions.length; index += 1) {
      if (isOverElement(menuItemRefs.current[index], x, y)) {
        return index;
      }
    }
    return null;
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
      if (hasMenuActions) {
        setSelectedIndex(findHoveredMenuIndex(event.clientX, event.clientY));
      } else {
        setTalkSelected(isOverElement(talkTargetRef.current, event.clientX, event.clientY));
      }
    } else if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > TALK_MOVE_THRESHOLD_PX) {
      suppressClickRef.current = true;
      cancel();
    }
  }

  function handlePointerUp(event: PointerEvent<HTMLButtonElement>): void {
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    if (press.holding) {
      event.preventDefault();
      suppressClickRef.current = true;
      if (hasMenuActions) {
        const hoveredIndex = findHoveredMenuIndex(event.clientX, event.clientY);
        if (hoveredIndex === null) {
          // Keep the menu open when released in place so touch and desktop users
          // can either hold-and-drag up OR hold, release, then tap an option.
          pressRef.current = null;
          if (anchorRef.current?.hasPointerCapture(press.pointerId)) {
            anchorRef.current.releasePointerCapture(press.pointerId);
          }
          setSelectedIndex(null);
          return;
        }
        const action = menuActions[hoveredIndex];
        cancel();
        if (action) {
          void action.onSelect();
        }
        return;
      }
      const overTalk = isOverElement(talkTargetRef.current, event.clientX, event.clientY);
      cancel();
      if (overTalk && canTalk) {
        void onStartVoice?.();
      }
      return;
    }
    cancel();
  }

  function handleAnchorKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (!hasMenuActions) return;
    if (event.key === "ArrowUp" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      openedByKeyboardRef.current = true;
      setOpen(true);
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      cancel();
    }
  }

  const buttonTitle = canCreateDraft && canSideChat
    ? `${label}; hold for draft or side chat`
    : canCreateDraft
      ? `${label}; hold to create draft`
      : canSideChat
        ? `${label}; hold or press Alt+Enter to send as side chat`
        : canTalk
          ? `${label}; hold and drag up to dictate`
          : label;

  const panelShapeClass = hasMenuActions && menuActions.length > 1
    ? "clanky-composer-panel flex flex-col gap-1 rounded-2xl border p-1"
    : "clanky-composer-panel rounded-full border p-1";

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
        aria-haspopup={hasMenuActions ? "menu" : undefined}
        aria-expanded={hasMenuActions ? open : undefined}
        aria-keyshortcuts={hasMenuActions ? "ArrowUp Shift+F10 ContextMenu" : undefined}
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
        ariaLabel={hasMenuActions ? "Send options" : "Talk voice input"}
        role={hasMenuActions ? "menu" : "group"}
        placement="top-end"
        className={panelShapeClass}
      >
        {hasMenuActions ? (
          menuActions.map((action, index) => (
            <button
              key={action.id}
              ref={(element) => {
                menuItemRefs.current[index] = element;
              }}
              type="button"
              role="menuitem"
              data-clanky-create-draft={action.id === "draft" ? "" : undefined}
              data-clanky-send-side-chat={action.id === "side_chat" ? "" : undefined}
              aria-label={action.label}
              title={action.label}
              className={`flex h-10 w-full items-center gap-1.5 whitespace-nowrap px-3.5 text-left text-sm font-medium ${
                menuActions.length > 1 ? "rounded-xl" : "rounded-full"
              } ${
                selectedIndex === index ? "bg-blue-600 text-white" : "clanky-composer-button"
              }`}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  cancel();
                  anchorRef.current?.focus();
                } else if (event.key === "ArrowDown") {
                  event.preventDefault();
                  menuItemRefs.current[(index + 1) % menuActions.length]?.focus();
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  menuItemRefs.current[(index - 1 + menuActions.length) % menuActions.length]?.focus();
                } else if (event.key === "Home") {
                  event.preventDefault();
                  menuItemRefs.current[0]?.focus();
                } else if (event.key === "End") {
                  event.preventDefault();
                  menuItemRefs.current[menuActions.length - 1]?.focus();
                }
              }}
              onClick={() => {
                cancel();
                void action.onSelect();
              }}
            >
              <span>{action.label}</span>
            </button>
          ))
        ) : (
          <button
            ref={talkTargetRef}
            type="button"
            aria-label="Start Talk"
            title="Release here to start Talk"
            className={`flex h-12 w-12 items-center justify-center rounded-full ${talkSelected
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
