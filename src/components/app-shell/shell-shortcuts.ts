import type { WebAppRoute } from "@pablozaiden/webapp/web";

export type ShellShortcutAction =
  | "new-chat"
  | "new-terminal-session"
  | "settings"
  | "code-explorer"
  | "sidebar-search";

interface ShellShortcutDefinition {
  action: ShellShortcutAction;
  key: string;
  route?: WebAppRoute;
}

export const SHELL_SHORTCUTS: Record<ShellShortcutAction, ShellShortcutDefinition> = {
  "new-chat": {
    action: "new-chat",
    key: "c",
    route: { view: "compose", kind: "chat" },
  },
  "new-terminal-session": {
    action: "new-terminal-session",
    key: "s",
    route: { view: "compose", kind: "terminal-session" },
  },
  settings: {
    action: "settings",
    key: ",",
    route: { view: "settings" },
  },
  "code-explorer": {
    action: "code-explorer",
    key: "e",
    route: { view: "code-explorer" },
  },
  "sidebar-search": {
    action: "sidebar-search",
    key: "f",
  },
};

export function getShellShortcutForKeyboardEvent(event: KeyboardEvent): ShellShortcutDefinition | null {
  if (event.defaultPrevented || event.altKey || !event.shiftKey || (!event.metaKey && !event.ctrlKey)) {
    return null;
  }

  const eventKey = event.code === "Comma" && event.key === "<" ? "," : event.key.toLowerCase();
  return Object.values(SHELL_SHORTCUTS).find((shortcut) => shortcut.key === eventKey) ?? null;
}

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  return Boolean(target.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']"));
}
