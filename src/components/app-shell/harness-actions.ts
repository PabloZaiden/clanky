import { createElement } from "react";
import type { ActionMenuItem } from "@pablozaiden/webapp/web";
import type { HarnessCapabilities } from "@/shared/harness-control";
import { ActivityIcon } from "../common";

export function harnessActivityActions({
  capabilities,
  hasSubagentChats = false,
  onOpenActivity,
  embeddedChat = false,
}: {
  capabilities?: HarnessCapabilities;
  hasSubagentChats?: boolean;
  onOpenActivity: () => void;
  embeddedChat?: boolean;
}): ActionMenuItem[] {
  return (capabilities && capabilities.activity !== "unavailable") || hasSubagentChats ? [{
    id: embeddedChat ? "chat-harness-activity" : "harness-activity",
    label: embeddedChat ? "Chat activity" : "Activity",
    icon: createElement(ActivityIcon),
    systemImage: "waveform.path.ecg",
    group: "inspect",
    groupLabel: "Inspect",
    onAction: onOpenActivity,
  }] : [];
}
