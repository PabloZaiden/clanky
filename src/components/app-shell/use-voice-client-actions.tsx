/**
 * Originating-tab UI context and sidebar control actions.
 */

import { useCallback } from "react";
import type { WebAppRootController } from "@pablozaiden/webapp/web";
import type { ControlUiActionEvent, ControlUiActionOutcome } from "@/shared/clanky-control";
import type { UseLiveVoiceResult } from "../../hooks/useLiveVoice";

export function useVoiceClientActions(options: {
  voice: UseLiveVoiceResult;
  rootRef: React.RefObject<WebAppRootController | null>;
}) {
  const handleAction = useCallback(async (event: ControlUiActionEvent): Promise<ControlUiActionOutcome | null> => {
    const action = event.action;
    if (action.type === "sidebar") {
      const sidebar = options.rootRef.current?.sidebar;
      if (!sidebar) return { status: "failed", code: "navigation_failed", message: "The sidebar is unavailable." };
      if (action.command === "open") sidebar.open();
      else if (action.command === "search") sidebar.focusSearch();
      else {
        if (!action.tabId || !["active", "workspaces", "servers"].includes(action.tabId)) {
          return { status: "failed", code: "navigation_failed", message: "The sidebar tab is unavailable." };
        }
        sidebar.selectTab(action.tabId);
        sidebar.open();
      }
      return { status: "opened", action };
    }
    if (action.type === "get_context" && event.source.kind === "chat_turn") {
      return { status: "context", context: options.voice.getContext() };
    }
    return null;
  }, [options.voice.getContext, options.rootRef]);

  return {
    handleAction,
    dialogs: null,
  };
}
