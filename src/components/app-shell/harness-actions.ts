import { createElement } from "react";
import type { ActionMenuItem, WebAppRoute } from "@pablozaiden/webapp/web";
import type { HarnessCapabilities } from "@/shared/harness-control";
import { ActivityIcon } from "../common";

export function harnessActivityActions({
  route,
  capabilities,
  hasSubagentChats = false,
  onOpenActivity,
  embeddedChat = false,
}: {
  route: WebAppRoute;
  capabilities?: HarnessCapabilities;
  hasSubagentChats?: boolean;
  onOpenActivity: (route: WebAppRoute) => void;
  embeddedChat?: boolean;
}): ActionMenuItem[] {
  return (capabilities && capabilities.activity !== "unavailable") || hasSubagentChats ? [{
    id: embeddedChat ? "chat-harness-activity" : "harness-activity",
    label: embeddedChat ? "Chat activity" : "Activity",
    icon: createElement(ActivityIcon),
    systemImage: "waveform.path.ecg",
    group: "inspect",
    groupLabel: "Inspect",
    quick: !embeddedChat,
    onAction: () => onOpenActivity(route),
  }] : [];
}
