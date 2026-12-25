import { createElement } from "react";
import type {
  ActionMenuItem,
  WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { ExecutionHostDescriptor } from "@/shared";
import {
  getExecutionHostDefaultDirectory,
  getExecutionHostSourceId,
  supportsExecutionHostCapability,
} from "@/shared";
import { ChatIcon, FolderTreeIcon, TerminalIcon } from "../common";
import type { RenameWorkerTarget } from "../RenameWorkerModal";
import type { UpdateWorkerTarget } from "../UpdateWorkerModal";
import { sidebarActionItems } from "./shell-sidebar-utils";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";

export interface ExecutionHostSidebarContext {
  navigateWithinShell: (route: WebAppRoute) => void;
  canUpdateWorkers: boolean;
  openUpdateWorker: (target: UpdateWorkerTarget) => void;
  canRenameWorkers: boolean;
  openRenameWorker: (target: RenameWorkerTarget) => void;
}

export function executionHostId(host: ExecutionHostDescriptor): string {
  return getExecutionHostSourceId(host.ref);
}

export function getExecutionHostWorkspaceRoute(host: ExecutionHostDescriptor): WebAppRoute {
  return {
    view: "compose",
    kind: "workspace",
    workspaceMode: "automatic",
    executionHostKind: host.ref.kind,
    executionHostId: executionHostId(host),
    basePath: getExecutionHostDefaultDirectory(host),
  };
}

function getExecutionHostComposeRoute(
  host: ExecutionHostDescriptor,
  kind: "execution-host-chat" | "execution-host-terminal",
): WebAppRoute {
  return {
    view: "compose",
    kind,
    hostKind: host.ref.kind,
    hostId: executionHostId(host),
  };
}

export function getExecutionHostSidebarActions(
  host: ExecutionHostDescriptor,
  context: ExecutionHostSidebarContext,
): ActionMenuItem[] {
  const usable = host.acceptRemoteExecution;
  const standaloneMeshWorkerNodeId = host.ref.kind === "mesh" && !("scope" in host.ref)
    ? host.ref.nodeId
    : null;
  return sidebarActionItems([
    {
      id: "new-chat",
      label: "New Chat",
      icon: createElement(ChatIcon),
      systemImage: "plus.bubble",
      group: "create",
      groupLabel: "Create",
      quick: true,
      disabled: !usable || !host.capabilities.commandExecution,
      onClick: () => context.navigateWithinShell(getExecutionHostComposeRoute(host, "execution-host-chat")),
    },
    {
      id: "new-terminal",
      label: "New Terminal",
      icon: createElement(TerminalIcon),
      systemImage: "terminal",
      group: "create",
      groupLabel: "Create",
      quick: true,
      disabled: !usable || !host.capabilities.interactiveTerminal || !getClankyClientCapabilities().terminalManagement,
      onClick: () => context.navigateWithinShell(getExecutionHostComposeRoute(host, "execution-host-terminal")),
    },
    {
      id: "new-workspace",
      label: "New Workspace",
      systemImage: "folder.badge.plus",
      group: "create",
      groupLabel: "Create",
      disabled: !usable || !host.capabilities.provisioning,
      onClick: () => context.navigateWithinShell(getExecutionHostWorkspaceRoute(host)),
    },
    {
      id: "open-code-explorer",
      label: "Code Explorer",
      icon: createElement(FolderTreeIcon),
      systemImage: "folder",
      group: "explore",
      groupLabel: "Explore",
      quick: true,
      disabled: !usable || !supportsExecutionHostCapability(host.capabilities, "fileOperations"),
      onClick: () => context.navigateWithinShell({
        view: "code-explorer",
        contentType: "execution-host",
        hostKind: host.ref.kind,
        hostId: executionHostId(host),
      }),
    },
    ...(context.canRenameWorkers && standaloneMeshWorkerNodeId ? [{
      id: "rename-worker",
      label: "Rename",
      systemImage: "pencil",
      group: "manage",
      groupLabel: "Manage",
      onClick: () => context.openRenameWorker({
        workerNodeId: standaloneMeshWorkerNodeId,
        currentName: host.name,
        displayName: host.displayName ?? null,
        reportedName: host.reportedName ?? null,
      }),
    }] : []),
    ...(context.canUpdateWorkers && standaloneMeshWorkerNodeId ? [{
      id: "update-worker",
      label: "Update",
      systemImage: "arrow.down.circle",
      group: "maintenance",
      groupLabel: "Maintenance",
      onClick: () => context.openUpdateWorker({
        workerNodeId: standaloneMeshWorkerNodeId,
        name: host.name,
        returnParams: {
          returnView: "execution-host",
          returnKind: host.ref.kind,
          returnId: executionHostId(host),
        },
      }),
    }] : []),
  ]);
}
