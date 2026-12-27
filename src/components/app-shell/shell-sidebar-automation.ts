import { createElement } from "react";
import type {
  ActionMenuItem,
  SidebarNode,
} from "@pablozaiden/webapp/web";
import type { Automation, Workspace } from "@/shared";
import { isManualSource } from "@/shared/automation-workflow";
import type { ShellSidebarActionHandlers } from "./shell-sidebar-types";
import { EditIcon, PauseIcon, PlayIcon, formatStatusLabel, getAutomationStatusBadgeVariant } from "../common";
import {
  getPrivateHidden,
  privateActions,
  privateSidebarPresentation,
  sidebarActionItems,
  withPrivateToggleAction,
} from "./shell-sidebar-utils";

export type AutomationSidebarContext = Pick<ShellSidebarActionHandlers,
  "setPurgeAutomationTarget" | "automations" | "onError" | "toggleAutomationPrivate" | "showPrivateItems" | "navigateWithinShell">;

export function automationStatusLabel({ config, state }: Automation) {
  if (isManualSource(config.source)) return "Manual";
  if (config.retired) return "Removed";
  if (state.status === "paused" && !config.paused) return config.schedule ? "Schedules off" : "Manual";
  return formatStatusLabel(state.status);
}

export function automationChatRoute(automation: Automation, runId?: string, step?: string) {
  const { source, workspaceId, id } = automation.config;
  if (!runId && source.chatId) return { view: "chat", chatId: source.chatId, automationId: id };
  return {
    view: "compose",
    kind: "chat",
    workspaceId,
    automationId: id,
    ...(runId ? { runId } : { folder: source.folder, ...(source.repository && { ownerRepository: source.repository }) }),
    ...(step ? { step } : {}),
  };
}

export function getAutomationSidebarActions(
  automation: Automation,
  context: AutomationSidebarContext,
): ActionMenuItem[] {
  return withPrivateToggleAction(
    sidebarActionItems([
      {
        id: "run-automation",
        label: "Run",
        icon: createElement(PlayIcon),
        systemImage: "play",
        group: "run",
        groupLabel: "Run",
        quick: true,
        disabled: Boolean(automation.config.issue || automation.config.retired),
        onClick: () => context.navigateWithinShell({ view: "automation", automationId: automation.config.id, action: "run" }),
      },
      ...(automation.config.schedule && !automation.config.retired ? [{
        id: "toggle-automation-paused",
        label: automation.config.paused ? "Resume schedule" : "Pause schedule",
        icon: createElement(automation.config.paused ? PlayIcon : PauseIcon),
        systemImage: automation.config.paused ? "play" : "pause",
        group: "run",
        groupLabel: "Run",
        quick: true,
        onClick: async () => {
          try {
            await context.automations.updateAutomation(automation.config.id, automation.config.paused ? "resume" : "pause");
          } catch (error) {
            context.onError(String(error));
          }
        },
      }] : []),
      {
        id: "edit-automation",
        label: "Edit in chat",
        icon: createElement(EditIcon),
        systemImage: "pencil",
        group: "manage",
        groupLabel: "Manage",
        quick: true,
        onClick: () => context.navigateWithinShell(automationChatRoute(automation)),
      },
      {
        id: "purge-automation-runs",
        label: "Purge runs",
        systemImage: "clock.arrow.circlepath",
        destructive: true,
        onClick: () => context.setPurgeAutomationTarget(automation),
      },
    ]),
    automation.config,
    () => void context.toggleAutomationPrivate(automation),
  );
}

export function createAutomationSidebarNode(
  automation: Automation,
  workspace: Workspace,
  context: AutomationSidebarContext,
): SidebarNode {
  const privateHidden = getPrivateHidden(automation.config, [workspace], context.showPrivateItems);
  const actions = workspace.access === "read" ? [] : getAutomationSidebarActions(automation, context);
  return privateSidebarPresentation({
    type: "item",
    id: `automation:${automation.config.id}`,
    title: automation.config.name,
    subtitle: workspace.name,
    badge: automationStatusLabel(automation),
    badgeVariant: getAutomationStatusBadgeVariant(automation.state.status),
    route: { view: "automation", automationId: automation.config.id },
    actions,
    pinnable: true,
    pinId: `automation:${automation.config.id}`,
  }, privateHidden, privateActions(actions, privateHidden, automation.config.isPrivate === true));
}

export function buildAutomationSidebarNodes(
  automations: Automation[],
  workspaces: Workspace[],
  context: AutomationSidebarContext,
) {
  const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const byWorkspace = new Map<string, SidebarNode[]>();
  const nodes = automations.flatMap((automation) => {
    const workspace = workspaceById.get(automation.config.workspaceId);
    if (!workspace) return [];
    const node = createAutomationSidebarNode(automation, workspace, context);
    const group = byWorkspace.get(workspace.id) ?? [];
    group.push(node);
    byWorkspace.set(workspace.id, group);
    return [node];
  });
  return { nodes, byWorkspace };
}
