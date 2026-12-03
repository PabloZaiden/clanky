import type { ReactNode } from "react";
import { SidebarItemContent } from "@pablozaiden/webapp/web";
import type {
  ActionMenuItem,
  SidebarItemRenderContext,
  SidebarNode,
  WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { Chat, Workspace } from "@/shared";
import {
  isEffectivelyPrivate,
  PRIVATE_SIDEBAR_BADGE,
  shouldObscurePrivateItem,
  type PrivateEntity,
  type PrivateSidebarNode,
} from "../../lib/private-items";
import { usePrivateItemReveal } from "../../hooks/usePrivateItemReveal";
import { getRouteString } from "./route-fields";
import {
  ActiveWorkSidebarItem,
  type ActiveWorkSidebarItemType,
} from "./active-work-sidebar-item";
import {
  ServerSidebarItem,
  type ServerTransportKind,
} from "./server-sidebar-item";
import { WorkspaceIdentity } from "../common";
import type { SearchableSidebarNode, SidebarAction } from "./shell-sidebar-types";

export function sidebarActionItems(
  items: Array<Omit<ActionMenuItem, "onAction" | "form"> & {
    systemImage: string;
    onClick: SidebarAction;
  }>,
): ActionMenuItem[] {
  return items.map(({ onClick, ...item }) => ({
    ...item,
    onAction: () => void onClick(),
  }));
}

export function withPrivateToggleAction(
  items: ActionMenuItem[],
  entity: PrivateEntity,
  onToggle: () => void,
): ActionMenuItem[] {
  return [
    ...items,
    {
      id: entity.isPrivate ? "unmark-private" : "mark-private",
      label: entity.isPrivate ? "Unmark private" : "Mark as private",
      systemImage: entity.isPrivate ? "lock.open" : "lock",
      onAction: onToggle,
    },
  ];
}

export function privateActions(
  items: ActionMenuItem[],
  privateHidden: boolean,
  selfPrivate: boolean,
): ActionMenuItem[] {
  if (!privateHidden) {
    return items;
  }
  if (!selfPrivate) {
    return [];
  }
  return items.filter((item) => item.id === "unmark-private");
}

export function getPrivateHidden(
  entity: PrivateEntity | null | undefined,
  ancestors: Array<PrivateEntity | null | undefined>,
  showPrivateItems: boolean,
): boolean {
  return shouldObscurePrivateItem(
    isEffectivelyPrivate(entity, ancestors),
    showPrivateItems,
  );
}

type PrivateSidebarActivationGate = {
  canActivate: boolean;
};

function PrivateSidebarReveal({
  children,
  activationGate,
}: {
  children: ReactNode;
  activationGate: PrivateSidebarActivationGate;
}) {
  const reveal = usePrivateItemReveal(true);
  activationGate.canActivate = reveal.canActivate;

  return (
    <>
      {children}
      <span
        aria-hidden="true"
        className={`clanky-private-sidebar-reveal ${reveal.stateClassName}`.trim()}
        onPointerEnter={(event) => {
          activationGate.canActivate = false;
          reveal.onPointerEnter(event);
        }}
        onPointerLeave={(event) => {
          activationGate.canActivate = false;
          reveal.onPointerLeave(event);
        }}
      />
    </>
  );
}

export function privateSidebarPresentation<T extends SidebarNode>(
  node: T,
  privateHidden: boolean,
  contextActions: ActionMenuItem[] = node.actions ?? [],
): T & PrivateSidebarNode {
  if (!privateHidden) {
    return {
      ...node,
      privateHidden: false,
    };
  }

  const originalRender = node.render;
  const activationGate: PrivateSidebarActivationGate = { canActivate: false };

  return {
    ...node,
    onActivate: () => activationGate.canActivate,
    contextActions,
    badge: PRIVATE_SIDEBAR_BADGE,
    badgeVariant: "disabled",
    privateHidden: true,
    render: (context) => (
      <PrivateSidebarReveal activationGate={activationGate}>
        {originalRender?.(context) ?? <SidebarItemContent node={context.node} />}
      </PrivateSidebarReveal>
    ),
  };
}

export function filterSidebarNodes(nodes: SearchableSidebarNode[], search: string): SidebarNode[] {
  const normalized = search.trim().toLowerCase();
  if (!normalized) {
    return nodes;
  }

  const matches = (node: SearchableSidebarNode) => {
    if (node.privateHidden) {
      return false;
    }
    return `${node.title} ${node.subtitle ?? ""} ${node.searchText ?? ""}`.toLowerCase().includes(normalized);
  };
  return nodes.flatMap((node) => {
    const children = node.children
      ? filterSidebarNodes(node.children as SearchableSidebarNode[], search)
      : undefined;
    const childMatches = children !== undefined && children.length > 0;
    if (childMatches || (node.type !== "section" && matches(node))) {
      return [{ ...node, children, defaultCollapsed: false }];
    }
    return [];
  });
}

export function flattenSidebarNodes(nodes: SidebarNode[]): SidebarNode[] {
  return nodes.flatMap((node) => [
    node,
    ...(node.children ? flattenSidebarNodes(node.children) : []),
  ]);
}

export function sortSidebarNodesByActivity(
  items: Array<{ node: SidebarNode; lastActivityAt: string }>,
): SidebarNode[] {
  return items.sort((left, right) => (
    right.lastActivityAt.localeCompare(left.lastActivityAt)
      || left.node.id.localeCompare(right.node.id)
  )).map((item) => item.node);
}

export function sidebarNodeMatchesRoute(node: SidebarNode, route: WebAppRoute): boolean {
  if (!node.route || node.route.view !== route.view) {
    return false;
  }
  return Object.entries(node.route).every(([key, value]) => route[key] === value);
}

export function getSidebarNodePrimaryAction(node: SidebarNode, editingAutomationId: string | null) {
  switch (node.route?.view) {
    case "workspace":
    case "execution-host":
      return node.actions?.find((action) => action.id === "new-chat");
    case "chat":
      return node.actions?.find((action) => "primary" in action && action.primary === true);
    case "automation":
      return node.route["automationId"] === editingAutomationId ? undefined
        : node.actions?.find((action) => action.id === "run-automation" || action.id === "interrupt-automation");
    default:
      return undefined;
  }
}

export function getHeaderOwnerRoute(route: WebAppRoute): WebAppRoute | null {
  switch (route.view) {
    case "chat":
    case "chat-transcript":
      return getRouteString(route, "chatId")
        ? { view: "chat", chatId: getRouteString(route, "chatId")! }
        : null;
    case "terminal":
      return getRouteString(route, "terminalSessionId")
        ? { view: "terminal", terminalSessionId: getRouteString(route, "terminalSessionId")! }
        : null;
    case "workspace":
    case "workspace-files":
    case "workspace-previews":
    case "workspace-settings":
    case "scratchpad":
    case "rebuild-workspace":
    case "restart-workspace":
      return getRouteString(route, "workspaceId")
        ? { view: "workspace", workspaceId: getRouteString(route, "workspaceId")! }
        : null;
    case "execution-host":
    case "execution-host-files":
      return getRouteString(route, "hostKind") && getRouteString(route, "hostId")
        ? {
            view: "execution-host",
            hostKind: getRouteString(route, "hostKind")!,
            hostId: getRouteString(route, "hostId")!,
          }
        : null;
    case "automation":
    case "automation-run":
      return getRouteString(route, "automationId")
        ? { view: "automation", automationId: getRouteString(route, "automationId")! }
        : null;
    case "code-explorer": {
      const contentType = getRouteString(route, "contentType");
      if (contentType === "chat" && getRouteString(route, "chatId")) {
        return { view: "chat", chatId: getRouteString(route, "chatId")! };
      }
      if (contentType === "workspace" && getRouteString(route, "workspaceId")) {
        return { view: "workspace", workspaceId: getRouteString(route, "workspaceId")! };
      }
      if (contentType === "execution-host") {
        const hostKind = getRouteString(route, "hostKind");
        const hostId = getRouteString(route, "hostId");
        if ((hostKind === "local" || hostKind === "mesh") && hostId) {
          return { view: "execution-host", hostKind, hostId };
        }
      }
      return null;
    }
    default:
      return null;
  }
}

export const ACTIVE_WORK_ITEM_PRESENTATION = {
  badgeAppearance: "text",
  itemLayout: "subtitle-above-title",
} as const satisfies Pick<SidebarNode, "badgeAppearance" | "itemLayout">;

export function renderActiveWorkSidebarItem(
  itemType: ActiveWorkSidebarItemType,
  lastInteractionAt: string,
  workspace?: Workspace,
) {
  return ({ node }: SidebarItemRenderContext, visibleChat?: Chat) => (
    <ActiveWorkSidebarItem
      node={node}
      itemType={itemType}
      lastInteractionAt={lastInteractionAt}
      workspace={workspace}
      visibleChat={visibleChat}
    />
  );
}

export function renderWorkspaceSidebarItem(workspace: Workspace) {
  return () => (
    <WorkspaceIdentity
      workspace={workspace}
      className="text-sm text-gray-900 dark:text-gray-100"
    />
  );
}

export function renderServerSidebarItem(transport: ServerTransportKind) {
  return ({ node }: SidebarItemRenderContext) => (
    <ServerSidebarItem node={node} transport={transport} />
  );
}
