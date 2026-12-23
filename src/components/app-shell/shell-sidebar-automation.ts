import { createElement } from "react";
import type {
  ActionMenuItem,
  SidebarNode,
} from "@pablozaiden/webapp/web";
import type { Automation, Workspace } from "@/shared";
import type { UseAutomationsResult } from "../../hooks/useAutomations";
import { EditIcon, PauseIcon, PlayIcon, StopCircleIcon, formatStatusLabel } from "../common";
import {
  getPrivateHidden,
  privateActions,
  privateSidebarPresentation,
  sidebarActionItems,
  withPrivateToggleAction,
} from "./shell-sidebar-utils";

export interface AutomationSidebarContext {
  setEditingAutomationId: (automationId: string) => void;
  setDeleteAutomationTarget: (automation: Automation) => void;
  setPurgeAutomationTarget: (automation: Automation) => void;
  exportAutomation: (automation: Automation) => void | Promise<void>;
  automations: Pick<UseAutomationsResult, "pauseAutomation" | "resumeAutomation" | "interruptAutomation" | "runAutomation">;
  onError: (message: string) => void;
  toggleAutomationPrivate: (automation: Automation) => void | Promise<void>;
  showPrivateItems: boolean;
}

export function getAutomationSidebarActions(
  automation: Automation,
  context: AutomationSidebarContext,
): ActionMenuItem[] {
  return withPrivateToggleAction(
    sidebarActionItems([
      automation.state.status === "running"
        ? {
            id: "interrupt-automation",
            label: "Interrupt",
            icon: createElement(StopCircleIcon),
            systemImage: "stop.circle",
            group: "run",
            groupLabel: "Run",
            quick: true,
            onClick: () => void context.automations.interruptAutomation(automation.config.id),
          }
        : {
            id: "run-automation",
            label: "Run now",
            icon: createElement(PlayIcon),
            systemImage: "play",
            group: "run",
            groupLabel: "Run",
            quick: true,
            onClick: () => void context.automations.runAutomation(automation.config.id),
          },
      {
        id: "toggle-automation-paused",
        label: automation.config.enabled ? "Pause" : "Resume",
        icon: createElement(automation.config.enabled ? PauseIcon : PlayIcon),
        systemImage: automation.config.enabled ? "pause" : "play",
        group: "run",
        groupLabel: "Run",
        quick: true,
        onClick: () => {
          const request = automation.config.enabled
            ? context.automations.pauseAutomation(automation.config.id)
            : context.automations.resumeAutomation(automation.config.id);
          void request.then((updated) => {
            if (!updated) {
              context.onError(automation.config.enabled ? "Failed to pause automation" : "Failed to resume automation");
            }
          });
        },
      },
      {
        id: "edit-automation",
        label: "Edit",
        icon: createElement(EditIcon),
        systemImage: "pencil",
        group: "manage",
        groupLabel: "Manage",
        quick: true,
        onClick: () => context.setEditingAutomationId(automation.config.id),
      },
      {
        id: "export-automation",
        label: "Export",
        systemImage: "square.and.arrow.up",
        group: "manage",
        groupLabel: "Manage",
        onClick: () => void context.exportAutomation(automation),
      },
      {
        id: "purge-automation-runs",
        label: "Purge runs",
        systemImage: "clock.arrow.circlepath",
        destructive: true,
        onClick: () => context.setPurgeAutomationTarget(automation),
      },
      {
        id: "delete-automation",
        label: "Delete",
        systemImage: "trash",
        destructive: true,
        onClick: () => context.setDeleteAutomationTarget(automation),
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
  const actions = getAutomationSidebarActions(automation, context);
  const statusLabel = automation.config.enabled ? "Automation" : "Paused automation";
  return privateSidebarPresentation({
    type: "item",
    id: `automation:${automation.config.id}`,
    title: automation.config.name,
    subtitle: `${workspace.name} · ${statusLabel}`,
    badge: formatStatusLabel(automation.config.enabled ? "enabled" : "paused"),
    badgeVariant: automation.config.enabled ? "success" : "disabled",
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
