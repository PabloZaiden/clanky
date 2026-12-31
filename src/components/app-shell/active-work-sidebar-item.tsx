import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import {
  Badge,
  formatStatusLabel,
  type SidebarNode,
} from "@pablozaiden/webapp/web";
import { resolveChatProvider, type AgentProvider, type Chat, type Workspace } from "@/shared";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { useDocumentVisibility } from "../../hooks/useDocumentVisibility";
import { formatSidebarRelativeTime } from "../../utils";
import { ProviderIcon, StateText, WorkspaceIdentity } from "../common";
import { SidebarPullRequestBadge } from "./sidebar-pull-requests";
import { getSidebarQueuedMessageCount, SidebarQueuedMessagesBadge } from "./sidebar-queued-messages";
import { useIsInsideSmoothList } from "./smooth-list";

export type ActiveWorkSidebarItemType = "Chat" | "Terminal";

export function getChatSidebarItemType(_chat: Chat): ActiveWorkSidebarItemType {
  return "Chat";
}

const ACTIVE_WORK_CLOCK_INTERVAL_MS = 60_000;
const activeWorkClockSubscribers = new Set<() => void>();
let activeWorkClockTimer: ReturnType<typeof setTimeout> | null = null;
let activeWorkClockSnapshot = Date.now();

function getActiveWorkClockSnapshot(): number {
  return activeWorkClockSnapshot;
}

function scheduleActiveWorkClockTick(): void {
  if (activeWorkClockTimer !== null || activeWorkClockSubscribers.size === 0) {
    return;
  }

  const delayMs = ACTIVE_WORK_CLOCK_INTERVAL_MS
    - (Date.now() % ACTIVE_WORK_CLOCK_INTERVAL_MS);
  activeWorkClockTimer = setTimeout(() => {
    activeWorkClockTimer = null;
    activeWorkClockSnapshot = Date.now();
    [...activeWorkClockSubscribers].forEach((listener) => listener());
    scheduleActiveWorkClockTick();
  }, delayMs);
}

// Keep one timer for all visible Active work rows.
function subscribeToActiveWorkClock(listener: () => void): () => void {
  activeWorkClockSubscribers.add(listener);
  if (activeWorkClockSubscribers.size === 1) {
    activeWorkClockSnapshot = Date.now();
  }
  scheduleActiveWorkClockTick();

  return () => {
    activeWorkClockSubscribers.delete(listener);
    if (activeWorkClockSubscribers.size === 0 && activeWorkClockTimer !== null) {
      clearTimeout(activeWorkClockTimer);
      activeWorkClockTimer = null;
    }
  };
}

export function useActiveWorkClock(): number {
  return useSyncExternalStore(
    subscribeToActiveWorkClock,
    getActiveWorkClockSnapshot,
    getActiveWorkClockSnapshot,
  );
}

function ActiveWorkMetadata({
  itemType,
  chatId,
  lastInteractionAt,
  provider,
  prBadge,
}: {
  itemType: ActiveWorkSidebarItemType;
  chatId?: string;
  lastInteractionAt: string;
  provider?: AgentProvider;
  prBadge?: ReactNode;
}) {
  const nowMs = useActiveWorkClock();
  const relativeTime = formatSidebarRelativeTime(lastInteractionAt, nowMs);
  return (
    <>
      {relativeTime ? (
        <small className="min-w-0 truncate"><time dateTime={lastInteractionAt}>{relativeTime}</time></small>
      ) : null}
      <span data-clanky-chat-selection={chatId} className="ml-auto inline-flex shrink-0 items-center gap-1">
        {prBadge}
        <small>{itemType}</small>
        {provider ? (
          <ProviderIcon
            provider={provider}
            size="h-3 w-4"
            className="opacity-80"
          />
        ) : null}
      </span>
    </>
  );
}

function getSidebarScrollTop(element: HTMLElement): number {
  let node = element.parentElement;
  while (node) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") {
      return node.scrollTop;
    }
    node = node.parentElement;
  }
  return window.scrollY;
}

function getCurrentTranslateY(element: HTMLElement): number {
  const transform = getComputedStyle(element).transform;
  if (!transform || transform === "none") return 0;
  const matrix = new DOMMatrixReadOnly(transform);
  return Number.isFinite(matrix.m42) ? matrix.m42 : 0;
}

const SIDEBAR_RANK_SHIFT_MAX_PX = 120;

export function ActiveWorkSidebarItem({
  node,
  pinned,
  itemType,
  lastInteractionAt,
  workspace,
  visibleChat,
  listIndex,
}: {
  node: SidebarNode;
  pinned?: boolean;
  itemType: ActiveWorkSidebarItemType;
  lastInteractionAt: string;
  workspace?: Workspace;
  visibleChat?: Chat;
  listIndex?: number;
}) {
  const visible = useDocumentVisibility();
  const inSmoothList = useIsInsideSmoothList();
  const contentRef = useRef<HTMLSpanElement>(null);
  const previousPlacementRef = useRef<{ index: number | undefined; y: number | null }>({
    index: listIndex,
    y: null,
  });

  useLayoutEffect(() => {
    if (!visible) return;
    const rowElement = contentRef.current?.closest<HTMLElement>(".wapp-sidebar-item") ?? null;
    const prior = previousPlacementRef.current;
    let activeOffsetY = 0;
    if (rowElement) {
      for (const animation of rowElement.getAnimations()) {
        if (animation.id === "clanky-sidebar-rank-shift") {
          activeOffsetY = getCurrentTranslateY(rowElement);
          animation.cancel();
        }
      }
    }
    const isMeasurable = Boolean(
      rowElement
      && rowElement.getClientRects().length > 0
      && getComputedStyle(rowElement).visibility === "visible",
    );
    const nextY = isMeasurable && rowElement
      ? rowElement.getBoundingClientRect().top + getSidebarScrollTop(rowElement)
      : null;
    previousPlacementRef.current = { index: listIndex, y: nextY };
    if (
      inSmoothList
      || listIndex === undefined
      || prior.index === undefined
      || prior.index === listIndex
      || !rowElement
      || nextY === null
    ) {
      return;
    }

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (reducedMotion.matches) return;

    const fallbackDelta = listIndex < prior.index ? 6 : -6;
    const rawDelta = prior.y !== null ? (prior.y + activeOffsetY) - nextY : fallbackDelta;
    const deltaY = Math.abs(rawDelta) >= 1
      ? Math.max(-SIDEBAR_RANK_SHIFT_MAX_PX, Math.min(SIDEBAR_RANK_SHIFT_MAX_PX, rawDelta))
      : fallbackDelta;

    let animation: Animation | null = rowElement.animate(
      [
        { transform: `translateY(${deltaY}px)` },
        { transform: "translateY(0)" },
      ],
      {
        id: "clanky-sidebar-rank-shift",
        duration: 240,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
    );
    const release = (): void => {
      reducedMotion.removeEventListener("change", cancel);
      if (animation) animation.onfinish = null;
      animation = null;
    };
    const cancel = (): void => {
      animation?.cancel();
      release();
    };
    animation.onfinish = release;
    reducedMotion.addEventListener("change", cancel);
    return cancel;
  }, [inSmoothList, listIndex, visible]);

  const requests = visibleChat && !decodeCollaborationResourceReference(visibleChat.config.id)
    ? visibleChat.pullRequests
    : undefined;
  const queuedCount = visibleChat ? getSidebarQueuedMessageCount(visibleChat) : 0;
  const titleIcon = pinned && !node.onActivate ? node.pinIcon : undefined;
  const subtitle = workspace && !pinned ? (
    <WorkspaceIdentity
      workspace={workspace}
      iconSize="h-3.5 w-3.5"
      className="mt-0.5 text-xs text-gray-500 dark:text-gray-400"
      showProviderIcon={false}
    />
  ) : node.subtitle;
  const badgeLabel = node.badge ? formatStatusLabel(node.badge) : "";
  const isTextBadge = node.badgeAppearance === "text";
  const badge = node.badge ? (
    <Badge
      variant={node.badgeVariant}
      appearance={isTextBadge ? "text" : "pill"}
      className={`wapp-sidebar-badge${isTextBadge ? " wapp-sidebar-badge-text" : ""}`}
      title={badgeLabel}
      aria-label={badgeLabel}
    >
      {isTextBadge ? <StateText>{badgeLabel}</StateText> : " "}
    </Badge>
  ) : null;
  const badgePrefix = queuedCount > 0 && visibleChat
    ? <SidebarQueuedMessagesBadge chat={visibleChat} />
    : null;
  const trailing = badgePrefix ? (
    <span className="wapp-sidebar-badge-group">
      {badgePrefix}
      {badge}
    </span>
  ) : badge;

  const metadataProvider = visibleChat
    ? (resolveChatProvider(visibleChat, workspace) ?? undefined)
    : workspace?.serverSettings.agent.provider;

  return (
    <>
      <span ref={contentRef}>
        <strong>
          {titleIcon ? <span className="wapp-sidebar-title-icon">{titleIcon}</span> : null}
          <StateText>{node.title}</StateText>
        </strong>
        {subtitle ? <small>{subtitle}</small> : null}
        <span className="wapp-sidebar-item-metadata">
          <ActiveWorkMetadata
            itemType={itemType}
            chatId={visibleChat?.config.id}
            lastInteractionAt={lastInteractionAt}
            provider={metadataProvider}
            prBadge={requests?.length ? <SidebarPullRequestBadge requests={requests} /> : undefined}
          />
        </span>
      </span>
      {trailing}
    </>
  );
}
