import { useEffect, useMemo, useRef, useState } from "react";
import { Button, DataList, type WebAppRoute } from "@pablozaiden/webapp/web";
import {
  isHomeDispatchChoicePending,
  type Chat,
  type HomeDispatchRecord,
  type HomeDispatchWorkspaceChoice,
  type Workspace,
} from "@/shared";
import { isWorkspaceReadOnly } from "@/shared/workspace";
import { isEffectivelyPrivate, shouldObscurePrivateItem } from "../../lib/private-items";
import { WorkspaceIdentity } from "../common";
import { ClankyListRow } from "./clanky-list-row";
import { DestinationIcon } from "./destination-section";

function promptPreview(prompt: string, fallback = "Attachment"): string {
  const trimmed = prompt.trim();
  return trimmed || fallback;
}

export function HomeDispatchRoutingList({
  dispatches,
  busyIds,
  onCancel,
}: {
  dispatches: readonly HomeDispatchRecord[];
  busyIds: ReadonlySet<string>;
  onCancel: (dispatchId: string) => void;
}) {
  if (dispatches.length === 0) return null;
  return (
    <div className="space-y-2" aria-live="polite">
      {dispatches.map((dispatch) => {
        const busy = busyIds.has(dispatch.id);
        return (
          <div
            key={dispatch.id}
            className="flex items-center justify-between gap-3 rounded-xl border border-[var(--wapp-border)] bg-[var(--wapp-surface)] px-3 py-2 text-sm"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                className="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-[var(--wapp-accent)] border-t-transparent"
                aria-hidden="true"
              />
              <span className="truncate text-[var(--wapp-text)]">
                {promptPreview(dispatch.prompt)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-xs text-[var(--wapp-muted)]">Routing…</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => onCancel(dispatch.id)}
              >
                Cancel
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function HomeDispatchResultList({
  dispatches,
  workspacesById,
  chatsById,
  showPrivateItems,
  busyIds,
  onNavigate,
  onDismiss,
}: {
  dispatches: readonly HomeDispatchRecord[];
  workspacesById: ReadonlyMap<string, Workspace>;
  chatsById: ReadonlyMap<string, Chat>;
  showPrivateItems: boolean;
  busyIds: ReadonlySet<string>;
  onNavigate: (route: WebAppRoute) => void;
  onDismiss: (dispatchId: string) => void;
}) {
  if (dispatches.length === 0) return null;

  return (
    <div className="space-y-2.5">
      {dispatches.map((dispatch) => {
        const busy = busyIds.has(dispatch.id);
        const heading = dispatch.delegatedChats.length > 1
          ? `Dispatched to ${dispatch.delegatedChats.length} chats`
          : dispatch.delegatedChats.length === 1 && dispatch.actions.length > 0
            ? "Completed"
            : dispatch.actions.length > 0
              ? "Action completed"
              : "Completed";
        return (
          <div
            key={dispatch.id}
            className="rounded-xl border border-[var(--wapp-border)] bg-[var(--wapp-surface)] p-3 space-y-2.5"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium text-[var(--wapp-text)]">{heading}</p>
                <p className="truncate text-xs text-[var(--wapp-muted)]">
                  {promptPreview(dispatch.prompt)}
                </p>
              </div>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => onDismiss(dispatch.id)}
              >
                Dismiss
              </Button>
            </div>
            {dispatch.delegatedChats.length > 0 ? (
              <DataList>
                {dispatch.delegatedChats.map((chat) => {
                  const workspace = workspacesById.get(chat.workspaceId);
                  const liveChat = chatsById.get(chat.chatId);
                  const privateHidden = shouldObscurePrivateItem(
                    isEffectivelyPrivate(liveChat?.config, [workspace]),
                    showPrivateItems,
                  );
                  return (
                    <ClankyListRow
                      key={chat.chatId}
                      title={chat.title}
                      meta={chat.workspaceName}
                      badge={<DestinationIcon name="next" />}
                      privateHidden={privateHidden}
                      onClick={() => onNavigate({ view: "chat", chatId: chat.chatId })}
                    />
                  );
                })}
              </DataList>
            ) : null}
            {dispatch.actions.length > 0 ? (
              <ul className="space-y-1 text-xs text-[var(--wapp-text)]">
                {dispatch.actions.map((action, index) => (
                  <li key={`${dispatch.id}-action-${index}`} className="flex items-baseline gap-2">
                    <span className="text-[var(--wapp-muted)]" aria-hidden="true">•</span>
                    <span className="min-w-0 break-words">{action.summary}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function WorkspaceChoiceCard({
  dispatch,
  choice,
  extraWorkspaceIds,
  workspacesById,
  showPrivateItems,
  busy,
  onSelectWorkspaces,
  onOpenOtherWorkspace,
  onCancel,
}: {
  dispatch: HomeDispatchRecord;
  choice: HomeDispatchWorkspaceChoice;
  extraWorkspaceIds: readonly string[];
  workspacesById: ReadonlyMap<string, Workspace>;
  showPrivateItems: boolean;
  busy: boolean;
  onSelectWorkspaces: (dispatchId: string, workspaceIds: string[], choiceId: string) => void;
  onOpenOtherWorkspace: (dispatchId: string, choiceId: string, multiple: boolean) => void;
  onCancel: (dispatchId: string) => void;
}) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const seenExtraIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!choice.multiple) {
      seenExtraIdsRef.current = new Set(extraWorkspaceIds);
      return;
    }
    const newlyAdded = extraWorkspaceIds.filter((id) => !seenExtraIdsRef.current.has(id));
    seenExtraIdsRef.current = new Set(extraWorkspaceIds);
    if (newlyAdded.length === 0) return;
    setSelectedIds((current) => {
      const additions = newlyAdded.filter((id) => !current.includes(id));
      return additions.length > 0 ? [...current, ...additions] : current;
    });
  }, [choice.multiple, extraWorkspaceIds]);

  const candidates = useMemo(() => {
    const mergedIds = Array.from(new Set([...choice.workspaceIds, ...extraWorkspaceIds]));
    return mergedIds
      .map((id) => workspacesById.get(id))
      .filter((workspace): workspace is Workspace => workspace !== undefined && !isWorkspaceReadOnly(workspace));
  }, [choice.workspaceIds, extraWorkspaceIds, workspacesById]);

  const toggleWorkspace = (workspaceId: string) => {
    setSelectedIds((current) =>
      current.includes(workspaceId)
        ? current.filter((id) => id !== workspaceId)
        : [...current, workspaceId],
    );
  };

  return (
    <div className="p-3 space-y-2.5">
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 text-sm font-medium text-[var(--wapp-text)] line-clamp-2">
          {promptPreview(choice.message || dispatch.prompt)}
        </p>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => onCancel(dispatch.id)}
        >
          Cancel
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {choice.multiple ? (
          <>
            {candidates.map((workspace) => {
              const checked = selectedIds.includes(workspace.id);
              const privateHidden = shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
              return (
                <button
                  key={workspace.id}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  disabled={busy}
                  onClick={() => toggleWorkspace(workspace.id)}
                  className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                    checked
                      ? "border-[var(--wapp-accent)] bg-[color-mix(in_srgb,var(--wapp-accent)_14%,transparent)] text-[var(--wapp-accent)]"
                      : "border-[var(--wapp-border)] bg-[var(--wapp-surface)] text-[var(--wapp-text)] hover:border-[var(--wapp-accent)]"
                  } ${privateHidden ? "blur-[4px]" : ""}`}
                >
                  <WorkspaceIdentity workspace={workspace} iconSize="size-4" showProviderIcon={false} />
                </button>
              );
            })}
            <Button
              size="sm"
              variant="primary"
              disabled={busy || selectedIds.length === 0}
              onClick={() => onSelectWorkspaces(dispatch.id, selectedIds, choice.id)}
            >
              Send
            </Button>
          </>
        ) : (
          candidates.map((workspace) => {
            const privateHidden = shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
            return (
              <button
                key={workspace.id}
                type="button"
                disabled={busy}
                onClick={() => onSelectWorkspaces(dispatch.id, [workspace.id], choice.id)}
                className={`inline-flex items-center gap-2 rounded-full border border-[var(--wapp-border)] bg-[var(--wapp-surface)] px-3 py-1.5 text-xs font-medium text-[var(--wapp-text)] transition-colors hover:border-[var(--wapp-accent)] hover:text-[var(--wapp-accent)] ${privateHidden ? "blur-[4px]" : ""}`}
              >
                <WorkspaceIdentity workspace={workspace} iconSize="size-4" showProviderIcon={false} />
              </button>
            );
          })
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => onOpenOtherWorkspace(dispatch.id, choice.id, choice.multiple)}
        >
          Other workspace…
        </Button>
      </div>
    </div>
  );
}

export function buildHomeDispatchAttentionNodes({
  dispatches,
  workspaces,
  chatsById,
  showPrivateItems,
  busyIds,
  quickChatConfigured,
  extraWorkspaceIdsByChoice,
  onNavigate,
  onSelectWorkspaces,
  onOpenOtherWorkspace,
  onRetry,
  onFallbackQuickChat,
  onCancel,
  onDismiss,
}: {
  dispatches: readonly HomeDispatchRecord[];
  workspaces: readonly Workspace[];
  chatsById: ReadonlyMap<string, Chat>;
  showPrivateItems: boolean;
  busyIds: ReadonlySet<string>;
  quickChatConfigured: boolean;
  extraWorkspaceIdsByChoice: Readonly<Record<string, readonly string[]>>;
  onNavigate: (route: WebAppRoute) => void;
  onSelectWorkspaces: (dispatchId: string, workspaceIds: string[], choiceId: string) => void;
  onOpenOtherWorkspace: (dispatchId: string, choiceId: string, multiple: boolean) => void;
  onRetry: (dispatchId: string) => void;
  onFallbackQuickChat: (dispatchId: string) => void;
  onCancel: (dispatchId: string) => void;
  onDismiss: (dispatchId: string) => void;
}) {
  const workspacesById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const nodes: React.ReactNode[] = [];

  for (const dispatch of dispatches) {
    const busy = busyIds.has(dispatch.id);

    if (dispatch.status === "needs_workspace") {
      const pendingChoices = dispatch.workspaceChoices.filter(isHomeDispatchChoicePending);
      for (const choice of pendingChoices) {
        const choiceKey = `${dispatch.id}:${choice.id}`;
        nodes.push(
          <WorkspaceChoiceCard
            key={choiceKey}
            dispatch={dispatch}
            choice={choice}
            extraWorkspaceIds={extraWorkspaceIdsByChoice[choiceKey] ?? []}
            workspacesById={workspacesById}
            showPrivateItems={showPrivateItems}
            busy={busy}
            onSelectWorkspaces={onSelectWorkspaces}
            onOpenOtherWorkspace={onOpenOtherWorkspace}
            onCancel={onCancel}
          />,
        );
      }
      continue;
    }

    if (dispatch.status === "failed") {
      const hasPartialSideEffects = dispatch.delegatedChats.length > 0
        || dispatch.actions.length > 0
        || dispatch.workspaceChoices.length > 0;
      const hasPendingChoices = dispatch.workspaceChoices.some(isHomeDispatchChoicePending);
      nodes.push(
        <div key={dispatch.id} className="p-3 space-y-2">
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm font-medium text-[var(--wapp-text)] line-clamp-2">
              {promptPreview(dispatch.prompt)}
            </p>
            <p className="text-xs text-[var(--wapp-danger)] break-words">
              {dispatch.errorMessage ?? "Routing failed."}
            </p>
          </div>
          {dispatch.delegatedChats.length > 0 ? (
            <DataList>
              {dispatch.delegatedChats.map((chat) => {
                const workspace = workspacesById.get(chat.workspaceId);
                const liveChat = chatsById.get(chat.chatId);
                const privateHidden = shouldObscurePrivateItem(
                  isEffectivelyPrivate(liveChat?.config, [workspace]),
                  showPrivateItems,
                );
                return (
                  <ClankyListRow
                    key={chat.chatId}
                    title={chat.title}
                    meta={chat.workspaceName}
                    badge={<DestinationIcon name="next" />}
                    privateHidden={privateHidden}
                    onClick={() => onNavigate({ view: "chat", chatId: chat.chatId })}
                  />
                );
              })}
            </DataList>
          ) : null}
          {dispatch.actions.length > 0 ? (
            <ul className="space-y-1 text-xs text-[var(--wapp-text)]">
              {dispatch.actions.map((action, index) => (
                <li key={`${dispatch.id}-partial-action-${index}`} className="flex items-baseline gap-2">
                  <span className="text-[var(--wapp-muted)]" aria-hidden="true">•</span>
                  <span className="min-w-0 break-words">{action.summary}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            {!hasPartialSideEffects ? (
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => onRetry(dispatch.id)}
              >
                Retry
              </Button>
            ) : null}
            {quickChatConfigured && (!hasPartialSideEffects || hasPendingChoices) ? (
              <Button
                size="sm"
                variant="default"
                disabled={busy}
                onClick={() => onFallbackQuickChat(dispatch.id)}
              >
                Send to Quick Chat
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => onDismiss(dispatch.id)}
            >
              Dismiss
            </Button>
          </div>
        </div>,
      );
    }
  }

  return nodes;
}
