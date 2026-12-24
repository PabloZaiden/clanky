import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DataList,
  DataListRow,
  EmptyState,
  ErrorState,
  LoadingState,
  Modal,
  useScreenFade,
} from "@pablozaiden/webapp/web";
import { isChatBusyStatus } from "@/shared/chat";
import type {
  HarnessActivity,
  HarnessActivitySnapshot,
  HarnessCapabilities,
  HarnessInputReceipt,
  HarnessConversationBinding,
} from "@/shared/harness-control";
import { apiRequest } from "../lib/api-client";
import { formatStatusLabel, StateText, StatusBadge, WorkspaceIconMark } from "./common";
import { NameMark } from "./common/WorkspaceIdentity";
import type { Workspace } from "@/shared";
import "./chat-details/chat-sheet.css";
import {
  getEffectiveHarnessInputAdmission,
  HarnessInputReconciliationProvider,
  useRetryHarnessInputReconciliation,
  useHarnessInputReconciliation,
} from "./harness-input-reconciliation";
import { useHarnessActivity } from "./use-harness-activity";
import { useWorkspaceReadOnly } from "../context/workspace-access-context";
import type { Subagent, SubagentChatSummary } from "@/shared/subagent";
import type { TranscriptFileLinkContext } from "./log-viewer";
import { SubagentChatTranscript } from "./subagent-chat-transcript";
import { SubagentTranscript } from "./subagent-transcript";
import type { useSavedSubagents } from "./use-saved-subagents";

interface HarnessActivityProps {
  kind: "chat";
  entityId: string;
  snapshot?: HarnessActivitySnapshot;
  capabilities?: HarnessCapabilities;
  onBack: () => void;
  onOpenActivity?: () => void;
  inputs?: HarnessInputReceipt[];
  onInputUpdated?: () => Promise<void>;
  binding?: HarnessConversationBinding | null;
  fileLinkContext?: TranscriptFileLinkContext;
  workspaces?: readonly Workspace[];
  saved: ReturnType<typeof useSavedSubagents>;
}

const ToolActivityContext = createContext<{
  byTool: ReadonlyMap<string, HarnessActivity[]>;
  onOpenActivity?: () => void;
  inputs: ReadonlyMap<string, HarnessInputReceipt>;
} | null>(null);

export function HarnessMessageAdmission({ inputId }: { inputId: string }) {
  const context = useContext(ToolActivityContext);
  const reconciliation = useHarnessInputReconciliation(inputId);
  const retryReconciliation = useRetryHarnessInputReconciliation();
  const receipt = context?.inputs.get(inputId);
  const admission = getEffectiveHarnessInputAdmission(reconciliation?.admission, receipt?.admission);
  if (!context || !admission) return null;
  const delivered = admission.status === "delivered";
  const rejected = admission.status === "rejected";
  const permanentReconciliationError = reconciliation?.error?.kind === "reconciliation"
    && !reconciliation.error.retrying;
  return (
    <div className="flex flex-wrap items-center gap-x-2 pt-1 text-xs">
      <span role="status" aria-live="polite" aria-atomic="true" className="flex flex-wrap items-center gap-x-2">
        <span className="text-gray-500 dark:text-gray-400">
          {rejected
            ? "Steering was not admitted."
            : delivered ? "Steered" : "Admitting"}
        </span>
        {reconciliation?.error && (
          <span className="break-words text-amber-700 dark:text-amber-300">
            {reconciliation.error.kind === "refresh"
              ? delivered
                ? `Delivery confirmed; entity refresh failed: ${reconciliation.error.message}`
                : `Entity refresh failed; delivery reconciliation continues: ${reconciliation.error.message}`
              : reconciliation.error.retrying
                ? `Delivery check failed; retrying automatically: ${reconciliation.error.message}`
                : `Delivery check failed; automatic retries stopped: ${reconciliation.error.message}`}
          </span>
        )}
      </span>
      {permanentReconciliationError && (
        <button
          type="button"
          onClick={() => retryReconciliation(inputId)}
          className="font-medium text-gray-500 underline decoration-dotted underline-offset-2 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
        >
          Retry check
        </button>
      )}
    </div>
  );
}

export function HarnessToolActivity({ toolIds }: { toolIds: readonly string[] }) {
  const context = useContext(ToolActivityContext);
  const activities = useMemo(() => toolIds.flatMap((id) => context?.byTool.get(id) ?? []), [context, toolIds]);
  const hasRunningActivity = activities.some((activity) => activity.status === "running");
  const onOpenActivity = context?.onOpenActivity;
  if (!hasRunningActivity || !onOpenActivity) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
      <button type="button" className="underline decoration-dotted underline-offset-2 hover:text-gray-900 dark:hover:text-gray-100" onClick={onOpenActivity}>
        Activity
      </button>
    </div>
  );
}

function SubagentRow({ title, subtitle, status, workspace, location, onOpen, actions }: {
  title: string;
  subtitle: string;
  status: string;
  workspace?: Workspace;
  location?: string;
  onOpen: (trigger: HTMLButtonElement) => void;
  actions?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1 py-2.5 text-left hover:bg-[var(--wapp-surface-pill)]"
        onClick={(event) => onOpen(event.currentTarget)}
        aria-label={`Open transcript for ${title}`}
        aria-description={`${subtitle} · ${formatStatusLabel(status)}`}
      >
        {workspace ? <WorkspaceIconMark workspace={workspace} size="size-6" /> : <NameMark name={location || title} size="size-6" />}
        <span className="min-w-0 flex-1">
          <span className="block truncate">{title}</span>
          <span className="mt-0.5 block truncate text-[13px] text-[var(--wapp-muted)]">{subtitle}</span>
        </span>
        <StateText className={`shrink-0 text-[13px] ${
          status === "done" || status === "completed" ? "text-[var(--wapp-toast-success)]"
            : status === "failed" ? "text-[var(--wapp-danger)]" : "text-[var(--wapp-muted)]"
        }`}>{formatStatusLabel(status)}</StateText>
        <svg aria-hidden="true" className="size-5 shrink-0 text-[var(--wapp-primary)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
          <path d="m9 5 7 7-7 7" />
        </svg>
      </button>
      {actions}
    </div>
  );
}

function ActivityRow({
  activity,
  canStop,
  stopping,
  disabled,
  onStop,
  onOpen,
  parentDescription,
  workspace,
}: {
  activity: HarnessActivity;
  canStop: boolean;
  stopping: boolean;
  disabled: boolean;
  onStop: () => void;
  onOpen?: (trigger: HTMLButtonElement) => void;
  parentDescription?: string;
  workspace?: Workspace;
}) {
  const actions = canStop ? (
    <button type="button" className="min-h-11 shrink-0 px-2 text-sm text-[var(--wapp-primary)] disabled:opacity-50" disabled={disabled || stopping} onClick={onStop}>
      {stopping ? "Stopping" : "Stop"}
    </button>
  ) : undefined;
  const model = activity.effectiveModel ?? activity.requestedModel ?? "Model not reported";
  if (onOpen) {
    return <SubagentRow title={activity.description} status={activity.status} workspace={workspace}
      subtitle={[workspace?.name, model, parentDescription].filter(Boolean).join(" · ")}
      actions={actions} onOpen={onOpen} />;
  }
  return (
    <DataListRow
      title={<span className="block truncate">{activity.description}</span>}
      description={activity.kind === "subagent" ? model
        : activity.kind === "process" ? "Process" : "External activity"}
      descriptionClassName="!mt-0"
      badge={<StatusBadge size="sm"><StateText>{activity.status}</StateText></StatusBadge>}
      actions={actions}
    />
  );
}

function HarnessActivityPage({ kind, entityId, snapshot, capabilities, onBack, binding, fileLinkContext, workspaces, saved }: HarnessActivityProps) {
  const readOnly = useWorkspaceReadOnly();
  const nativeActivitySupported = capabilities !== undefined && capabilities.activity !== "unavailable";
  const { activity, loaded, error, stoppingId, unconfirmedId, stop } = useHarnessActivity({ kind, entityId, snapshot });
  const [selected, setSelected] = useState<Subagent | null>(null);
  const [selectedChildChatId, setSelectedChildChatId] = useState<string | null>(null);
  const [stoppingChildChatId, setStoppingChildChatId] = useState<string | undefined>();
  const [childStopError, setChildStopError] = useState<string | undefined>();
  const selectedChildChat = useMemo(
    () => selectedChildChatId ? saved.childChats.find((chat) => chat.id === selectedChildChatId) ?? null : null,
    [saved.childChats, selectedChildChatId],
  );
  const stopChildChat = useCallback(async (childChatId: string) => {
    setStoppingChildChatId(childChatId);
    setChildStopError(undefined);
    try {
      await apiRequest(`/api/chats/${encodeURIComponent(childChatId)}/interrupt`, {
        method: "POST",
        body: JSON.stringify({}),
        action: "Stop subagent chat",
      });
      await saved.refresh();
    } catch (failure) {
      setChildStopError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStoppingChildChatId((current) => current === childChatId ? undefined : current);
    }
  }, [saved]);
  const nativeItems = activity?.observation === "available" ? activity.activities : [];
  const savedCurrent = new Set(saved.items.filter((item) => item.binding.nativeId === binding?.nativeId).map((item) => item.activity.id));
  const canStop = (item: HarnessActivity) => !readOnly && item.ownership === "owned"
    && ["queued", "running", "waiting", "unknown"].includes(item.status)
    && (item.kind === "process" ? capabilities?.stopScopes.includes("command") === true
      : item.kind === "subagent" && capabilities?.stopScopes.includes("child-execution") === true);
  const childToolContext = useMemo(() => {
    const byTool = new Map<string, HarnessActivity[]>();
    for (const item of saved.items) {
      if (!selected || item.binding.nativeId !== selected.binding.nativeId || item.activity.parentId !== selected.activity.id
        || !item.activity.spawningToolCallId) continue;
      const key = item.activity.spawningToolCallId;
      byTool.set(key, [...(byTool.get(key) ?? []), item.activity]);
    }
    return { byTool, inputs: new Map<string, HarnessInputReceipt>(), onOpenActivity: () => setSelected(null) };
  }, [saved.items, selected]);
  const hasOverlay = Boolean(selected || selectedChildChat);
  const activityRef = useScreenFade(hasOverlay);
  const hasAnySubagentConversations = saved.items.length > 0 || saved.childChats.length > 0;
  const showNativeActivityPanel = nativeActivitySupported || (saved.loaded && !hasAnySubagentConversations);
  const lastTrigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (hasOverlay || !lastTrigger.current) return;
    lastTrigger.current.focus({ preventScroll: true });
    lastTrigger.current = null;
  }, [hasOverlay]);
  const nativeSection = showNativeActivityPanel && (
      <section>
        {!loaded ? <LoadingState title="Observing activity" /> : error ? (
          <ErrorState
            title="Activity could not be observed"
            description={error}
          />
        ) : activity?.observation !== "available" ? (
          <ErrorState
            title={activity?.reason === "unsupported" ? "Activity is not supported" : "Activity is unavailable"}
            description={activity?.reason === "disconnected" ? "The native session is disconnected." : "Active work cannot be confirmed."}
          />
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span>Principal: <StateText>{activity.principalProcessing ? "Running" : "Idle"}</StateText></span>
            </div>
            {activity.coverage === "partial" && (
              <ErrorState title="Partial observation" description="Some background work may not be visible." />
            )}
            {unconfirmedId && (
              <ErrorState title="Termination unconfirmed" description="Waiting for native termination confirmation." />
            )}
            <DataList>
              {nativeItems.filter((item) => !savedCurrent.has(item.id)).map((item) => (
                <ActivityRow
                  key={item.id}
                  activity={item}
                  canStop={canStop(item)}
                  stopping={stoppingId === item.id}
                  disabled={stoppingId !== undefined && stoppingId !== item.id}
                  onStop={() => void stop(item.id)}
                />
              ))}
            </DataList>
          </div>
        )}
      </section>
  );
  const savedSection = (
      <section>
        <h3 className="clanky-chat-heading px-1">Subagent conversations</h3>
        {!saved.loaded && <LoadingState title="Loading saved subagents" />}
        {saved.error && <ErrorState title="Saved subagents could not be loaded" description={saved.error} />}
        {childStopError && <ErrorState title="Subagent chat could not be stopped" description={childStopError} />}
        {saved.loaded && !saved.error && !hasAnySubagentConversations && <EmptyState title="No saved subagent conversations" />}
        <div>
          {saved.childChats.map((child: SubagentChatSummary) => {
            const modelLabel = [child.model.modelID, child.model.variant].filter(Boolean).join(" ") || child.model.providerID;
            const locationLabel = child.workspaceName ?? child.executionHostName;
            const nestedParent = child.parentChatId !== entityId
              ? saved.childChats.find((candidate) => candidate.id === child.parentChatId)
              : undefined;
            const nestingLabel = child.parentChatId !== entityId
              ? (nestedParent ? `From ${nestedParent.name}` : "Nested subagent")
              : undefined;
            const childCanStop = !readOnly && (isChatBusyStatus(child.status) || child.status === "reconnecting");
            return (
              <SubagentRow
                key={`chat:${child.id}`}
                title={child.name}
                location={locationLabel}
                workspace={workspaces?.find(({ id }) => id === child.workspaceId)}
                subtitle={[locationLabel, modelLabel, nestingLabel].filter(Boolean).join(" · ")}
                status={child.status}
                onOpen={(trigger) => {
                  lastTrigger.current = trigger;
                  setChildStopError(undefined);
                  setSelectedChildChatId(child.id);
                }}
                actions={childCanStop ? (
                  <button
                    type="button"
                    className="min-h-11 shrink-0 px-2 text-sm text-[var(--wapp-primary)] disabled:opacity-50"
                    disabled={stoppingChildChatId !== undefined}
                    onClick={() => void stopChildChat(child.id)}
                  >
                    {stoppingChildChatId === child.id ? "Stopping" : "Stop"}
                  </button>
                ) : undefined}
              />
            );
          })}
          {saved.items.map((item) => {
            const currentSession = item.binding.nativeId === binding?.nativeId;
            const native = currentSession ? nativeItems.find((candidate) => candidate.id === item.activity.id) : undefined;
            const parent = item.activity.parentId ? saved.items.find((candidate) => candidate.binding.nativeId === item.binding.nativeId && candidate.activity.id === item.activity.parentId) : undefined;
            return <ActivityRow key={item.id} activity={native ?? item.activity}
              workspace={workspaces?.find(({ id }) => id === item.workspaceId)}
              parentDescription={[parent ? `From ${parent.activity.description}` : item.activity.parentId ? "Nested subagent" : undefined,
                !currentSession ? "Previous session" : undefined, item.coverage === "partial" ? "Partial history" : undefined].filter(Boolean).join(" / ")}
              canStop={Boolean(native && canStop(native))} stopping={currentSession && stoppingId === item.activity.id}
              disabled={stoppingId !== undefined && stoppingId !== item.activity.id}
              onStop={() => void stop(item.activity.id)} onOpen={(trigger) => {
                lastTrigger.current = trigger;
                setSelected(item);
              }} />;
          })}
        </div>
        {saved.hasMore && <button type="button" className="mt-3 text-xs underline decoration-dotted underline-offset-2 disabled:opacity-50"
          disabled={saved.loading} onClick={saved.loadMore}>{saved.loading ? "Loading" : "Load older subagents"}</button>}
      </section>
  );
  return (
    <Modal isOpen title="Activity" onClose={onBack} className="clanky-chat-sheet">
      <div ref={activityRef} className="relative flex h-full min-h-0 min-w-0 flex-col">
        <div
          className={`dark-scrollbar min-h-0 flex-1 overflow-x-hidden overflow-y-auto transition-none ${hasOverlay ? "opacity-0" : ""}`}
          inert={hasOverlay || undefined}
          aria-hidden={hasOverlay || undefined}
        >
          {nativeSection}
          {savedSection}
        </div>
        {hasOverlay && (
          <div className="absolute inset-0 flex min-h-0 flex-col">
            <ToolActivityContext.Provider value={childToolContext}>
              {selected && (
                <SubagentTranscript key={selected.id} kind={kind} entityId={entityId} initialSubagent={selected}
                  workspace={workspaces?.find(({ id }) => id === selected.workspaceId)}
                  binding={binding} fileLinkContext={fileLinkContext} onBack={() => setSelected(null)} />
              )}
              {selectedChildChat && (
                <SubagentChatTranscript
                  key={selectedChildChat.id}
                  initialChat={selectedChildChat}
                  workspace={workspaces?.find(({ id }) => id === selectedChildChat.workspaceId)}
                  stopping={stoppingChildChatId === selectedChildChat.id}
                  stopError={childStopError}
                  onStop={() => void stopChildChat(selectedChildChat.id)}
                  onBack={() => {
                    setChildStopError(undefined);
                    setSelectedChildChatId(null);
                  }}
                />
              )}
            </ToolActivityContext.Provider>
          </div>
        )}
      </div>
    </Modal>
  );
}

export function HarnessEntityView({
  showActivity,
  children,
  footer,
  ...props
}: HarnessActivityProps & { showActivity: boolean; children: ReactNode; footer?: ReactNode }) {
  const readOnly = useWorkspaceReadOnly();
  const byTool = useMemo(() => {
    const result = new Map<string, HarnessActivity[]>();
    if (props.snapshot?.observation === "available") {
      for (const activity of props.snapshot.activities) {
        if (!activity.spawningToolCallId) continue;
        const siblings = result.get(activity.spawningToolCallId) ?? [];
        siblings.push(activity);
        result.set(activity.spawningToolCallId, siblings);
      }
    }
    return result;
  }, [props.snapshot]);
  const inputs = useMemo(() => new Map(props.inputs?.map((receipt) => [receipt.admission.inputId, receipt])), [props.inputs]);
  const toolActivity = useMemo(() => ({
    byTool,
    inputs,
    onOpenActivity: props.onOpenActivity,
  }), [byTool, inputs, props.onOpenActivity]);
  return (
    <HarnessInputReconciliationProvider
      kind={props.kind}
      entityId={props.entityId}
      inputs={readOnly ? undefined : props.inputs}
      onUpdated={props.onInputUpdated}
    >
      <ToolActivityContext.Provider value={toolActivity}>
        <div className="relative flex h-full min-h-0 flex-col">
          <div data-chat-reading-area className="relative flex min-h-0 min-w-0 flex-1 basis-6 flex-col">
            {children}
          </div>
          {footer}
        </div>
        {showActivity && <HarnessActivityPage key={`${props.kind}:${props.entityId}`} {...props} />}
      </ToolActivityContext.Provider>
    </HarnessInputReconciliationProvider>
  );
}
