import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { usePerformanceContent } from "@/platform/web/use-performance-content";
import {
  getChatWorkspaceId,
  hasPersistentHomeDispatchResult,
  hasWorkspaceAdapter,
  isProvisioningJobTerminal,
  isSingleChatHomeDispatch,
  isWorkspaceChat,
  resolveChatAdapter,
  type Automation,
  type Chat,
  type ComposerAttachment,
  type HarnessAdapter,
  type ModelConfig,
  type PublicProvisioningJob,
  type QuickChatSettings,
  type RecentWorkspaceChatModel,
  type WorkerUpdateJob,
  type Workspace,
} from "@/shared";
import type { CreateChatRequest } from "@/contracts";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { isWorkspaceReadOnly } from "@/shared/workspace";
import {
  ConfirmModal,
  DataList,
  EmptyState,
  ErrorState,
  Input,
  Modal,
  useHeaderActions,
  useToast,
  type ActionMenuItem,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type {
  DismissAllProvisioningJobsResult,
  UseChatsResult,
  UseWorkerUpdateJobsResult,
} from "../../hooks";
import { useDraftFlush } from "../../hooks/useDraftFlush";
import { useHomeDispatches } from "../../hooks/useHomeDispatches";
import { useForegroundPresentation } from "../../hooks/useForegroundPresentation";
import { startChatMessageSubmission } from "../../lib/chat-message-submissions";
import {
  createHomeComposerDraftPersistence,
  getStoredHomeComposerDraft,
} from "../../lib/home-composer-drafts";
import { makeModelKey, parseModelKey } from "../ModelSelector";
import { Button, ChatIcon, StateText, StatusBadge, WorkspaceIconMark, WorkspaceIdentity } from "../common";
import { SmoothDataList, SmoothSectionPresence } from "./smooth-list";
import { getWorkspaceDisplayName } from "../../lib/workspace-label";
import { getProvisioningStatusBadgeVariant, getProvisioningStatusLabel } from "../common/status-variants";
import {
  getMostRecentChat,
  type SidebarExecutionHostNode,
  type SidebarWorkspaceGroupNode,
} from "./shell-types";
import { isEffectivelyPrivate, shouldObscurePrivateItem } from "../../lib/private-items";
import { ClankyListRow } from "./clanky-list-row";
import { WorkerUpdateJobsSection } from "./worker-update-jobs-section";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";
import { DestinationIcon, DestinationSection } from "./destination-section";
import { OverviewWork } from "./overview-work";
import { JobListRow } from "../job-list-row";
import { HomeComposer, type HomeComposerTarget } from "./home-composer";
import {
  buildHomeDispatchAttentionNodes,
  HomeDispatchResultList,
  HomeDispatchRoutingList,
} from "./home-dispatch-items";

type WorkspacePickerMode =
  | { kind: "new-chat" }
  | { kind: "composer-workspace" }
  | { kind: "dispatch-other-workspace"; dispatchId: string; choiceId: string; multiple: boolean };

function resolveHomeWorkspaceAdapter(
  workspace: Workspace,
  quickChatSettings: QuickChatSettings,
): HarnessAdapter {
  if (
    workspace.id === quickChatSettings.workspaceId
    && quickChatSettings.model
    && quickChatSettings.adapter
    && hasWorkspaceAdapter(workspace.serverSettings, quickChatSettings.adapter)
  ) {
    return quickChatSettings.adapter;
  }
  return workspace.serverSettings.agent.adapter;
}

function getProvisioningJobModeLabel(job: PublicProvisioningJob): string {
  switch (job.config.mode) {
    case "rebuild":
      return "Rebuild";
    case "restart":
      return "Restart";
    case "arise":
      return "Arise";
    case "provision":
    default:
      return "Provision";
  }
}

function readHomePresentation(view: RefObject<HTMLDivElement | null>): string | undefined {
  if (!view.current) return undefined;
  const parts: string[] = [];
  function read(node: Node): void {
    if (node.nodeType === Node.TEXT_NODE && node.nodeValue) {
      parts.push(node.nodeValue);
      return;
    }
    // A relative clock tick is not a new server update.
    if (node instanceof HTMLTimeElement && node.dateTime) {
      parts.push(node.dateTime);
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) read(child);
  }
  read(view.current);
  return JSON.stringify(parts);
}

export function OverviewView({
  measurePerformance,
  executionHostNodes,
  remoteOnly = false,
  automations,
  workspaceGroups,
  sidebarWorkspaceGroups,
  workspacesLoaded,
  workspacesLoading,
  workspacesLoadError,
  onRetryWorkspaces,
  onNavigate,
  quickChatSettings,
  createChat,
  provisioningJobs,
  onDismissAllProvisioningJobs,
  dismissingAllProvisioningJobs,
  workerUpdateJobs,
  onDismissAllWorkerUpdateJobs,
  dismissingAllWorkerUpdateJobs,
  getChatActions,
  showPrivateItems = false,
}: {
  measurePerformance: boolean;
  executionHostNodes: SidebarExecutionHostNode[];
  remoteOnly?: boolean;
  automations: Automation[];
  workspaceGroups: { workspace: Workspace }[];
  sidebarWorkspaceGroups: SidebarWorkspaceGroupNode[];
  workspacesLoaded: boolean;
  workspacesLoading: boolean;
  workspacesLoadError: string | null;
  onRetryWorkspaces: () => Promise<void>;
  onNavigate: (route: WebAppRoute) => void;
  quickChatSettings: QuickChatSettings;
  createChat: UseChatsResult["createChat"];
  provisioningJobs: PublicProvisioningJob[];
  onDismissAllProvisioningJobs: () => Promise<DismissAllProvisioningJobsResult>;
  dismissingAllProvisioningJobs: boolean;
  workerUpdateJobs: WorkerUpdateJob[];
  onDismissAllWorkerUpdateJobs: UseWorkerUpdateJobsResult["dismissAllJobs"];
  dismissingAllWorkerUpdateJobs: boolean;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  showPrivateItems?: boolean;
}) {
  const view = useRef<HTMLDivElement>(null);
  usePerformanceContent("home", measurePerformance, view, readHomePresentation, { observe: view });
  const toast = useToast();
  const [dismissConfirmOpen, setDismissConfirmOpen] = useState(false);
  const [workspacePickerMode, setWorkspacePickerMode] = useState<WorkspacePickerMode | null>(null);
  const [workspaceFilter, setWorkspaceFilter] = useState("");
  const [initialComposerDraft] = useState(() => getStoredHomeComposerDraft());
  const draftPersistence = useMemo(() => createHomeComposerDraftPersistence(), []);
  useDraftFlush(draftPersistence.flush);
  const [composerMessage, setComposerMessage] = useState(
    () => initialComposerDraft?.message ?? "",
  );
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    () => initialComposerDraft?.workspaceId ?? null,
  );
  const [selectedModelKey, setSelectedModelKey] = useState<string>(() =>
    initialComposerDraft?.workspaceId && initialComposerDraft.model
      ? makeModelKey(
          initialComposerDraft.model.providerID,
          initialComposerDraft.model.modelID,
          initialComposerDraft.model.variant,
        )
      : "",
  );
  const [hasComposerAttachments, setHasComposerAttachments] = useState(false);
  const composerMessageRef = useRef(composerMessage);
  composerMessageRef.current = composerMessage;
  const selectedWorkspaceIdRef = useRef(selectedWorkspaceId);
  selectedWorkspaceIdRef.current = selectedWorkspaceId;
  const selectedModelKeyRef = useRef(selectedModelKey);
  selectedModelKeyRef.current = selectedModelKey;
  const composerMemoryOnlyRef = useRef(Boolean(initialComposerDraft?.memoryOnly));
  const hasComposerDraft = composerMessage.trim().length > 0 || hasComposerAttachments;
  const hasComposerDraftRef = useRef(hasComposerDraft);
  hasComposerDraftRef.current = hasComposerDraft;
  const mountedRef = useRef(true);
  const [extraWorkspaceIdsByChoice, setExtraWorkspaceIdsByChoice] = useState<Record<string, string[]>>({});
  const homeDispatches = useHomeDispatches();
  const seenRoutingIdsRef = useRef<Set<string>>(new Set());
  const autoOpenedIdsRef = useRef<Set<string>>(new Set());
  const presented = useForegroundPresentation(useMemo(() => ({
    workspaceGroups,
    sidebarWorkspaceGroups,
    executionHostNodes,
    automations,
    provisioningJobs,
    workerUpdateJobs,
    homeDispatches: homeDispatches.dispatches,
  }), [
    automations,
    executionHostNodes,
    homeDispatches.dispatches,
    provisioningJobs,
    sidebarWorkspaceGroups,
    workerUpdateJobs,
    workspaceGroups,
  ]));

  const resetComposerState = useCallback(() => {
    composerMessageRef.current = "";
    selectedWorkspaceIdRef.current = null;
    selectedModelKeyRef.current = "";
    composerMemoryOnlyRef.current = false;
    hasComposerDraftRef.current = false;
    setComposerMessage("");
    setSelectedWorkspaceId(null);
    setSelectedModelKey("");
    setHasComposerAttachments(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(
    () => draftPersistence.onExternalClear(resetComposerState),
    [draftPersistence, resetComposerState],
  );

  const handleComposerMessageChange = useCallback((nextMessage: string) => {
    composerMessageRef.current = nextMessage;
    setComposerMessage(nextMessage);
    if (nextMessage.trim().length === 0 && selectedWorkspaceIdRef.current === null) {
      composerMemoryOnlyRef.current = false;
    }
    draftPersistence.schedule({
      message: nextMessage,
      workspaceId: selectedWorkspaceIdRef.current,
      model: selectedWorkspaceIdRef.current ? parseModelKey(selectedModelKeyRef.current) : null,
      memoryOnly: composerMemoryOnlyRef.current,
    });
  }, [draftPersistence]);

  const updateSelectedWorkspaceId = useCallback((nextWorkspaceId: string | null) => {
    const workspaceChanged = nextWorkspaceId !== selectedWorkspaceIdRef.current;
    const nextModelKey = nextWorkspaceId && !workspaceChanged ? selectedModelKeyRef.current : "";
    const nextMemoryOnly = Boolean(
      nextWorkspaceId && decodeCollaborationResourceReference(nextWorkspaceId),
    );
    composerMemoryOnlyRef.current = nextMemoryOnly;
    selectedWorkspaceIdRef.current = nextWorkspaceId;
    selectedModelKeyRef.current = nextModelKey;
    setSelectedWorkspaceId(nextWorkspaceId);
    setSelectedModelKey(nextModelKey);
    draftPersistence.saveNow({
      message: composerMessageRef.current,
      workspaceId: nextWorkspaceId,
      model: nextWorkspaceId ? parseModelKey(nextModelKey) : null,
      memoryOnly: nextMemoryOnly,
    });
  }, [draftPersistence]);

  const handleSelectedModelKeyChange = useCallback((nextModelKey: string) => {
    selectedModelKeyRef.current = nextModelKey;
    setSelectedModelKey(nextModelKey);
    draftPersistence.saveNow({
      message: composerMessageRef.current,
      workspaceId: selectedWorkspaceIdRef.current,
      model: selectedWorkspaceIdRef.current ? parseModelKey(nextModelKey) : null,
      memoryOnly: composerMemoryOnlyRef.current,
    });
  }, [draftPersistence]);

  const clearComposerDraft = useCallback((expectedRevision?: number) => {
    if (!draftPersistence.clear(expectedRevision)) {
      return;
    }
    if (mountedRef.current) {
      resetComposerState();
    }
  }, [draftPersistence, resetComposerState]);

  const workspaceSessionCounts = useMemo(
    () => new Map(presented.sidebarWorkspaceGroups.flatMap((group) => group.workspaces.map((node) => [
      node.workspace.id,
      node.chats.length + node.historyChats.length,
    ] as const))),
    [presented.sidebarWorkspaceGroups],
  );
  const chatsById = useMemo(
    () => new Map(presented.sidebarWorkspaceGroups.flatMap((group) => group.workspaces.flatMap((node) => [
      ...node.chats,
      ...node.historyChats,
    ].map((chatNode) => [chatNode.chat.config.id, chatNode.chat] as const)))),
    [presented.sidebarWorkspaceGroups],
  );
  const allWorkspaces = useMemo(
    () => presented.sidebarWorkspaceGroups.flatMap((group) => group.workspaces.map((node) => node.workspace)),
    [presented.sidebarWorkspaceGroups],
  );
  const visibleWorkspaces = useMemo(
    () => presented.workspaceGroups.map((group) => group.workspace),
    [presented.workspaceGroups],
  );
  const archivedWorkspaces = useMemo(
    () => allWorkspaces.filter((workspace) => workspace.archived === true),
    [allWorkspaces],
  );
  const workspacesById = useMemo(
    () => new Map(allWorkspaces.map((workspace) => [workspace.id, workspace] as const)),
    [allWorkspaces],
  );
  const writableWorkspaces = useMemo(
    () => visibleWorkspaces.filter((workspace) => !isWorkspaceReadOnly(workspace)),
    [visibleWorkspaces],
  );
  const quickChatWorkspace = useMemo(
    () => writableWorkspaces.find((workspace) => workspace.id === quickChatSettings.workspaceId) ?? null,
    [quickChatSettings.workspaceId, writableWorkspaces],
  );
  const quickChatConfigured = Boolean(
    homeDispatches.available
    && quickChatWorkspace
    && !decodeCollaborationResourceReference(quickChatWorkspace.id)
    && quickChatSettings.model,
  );
  const selectedComposerWorkspace = useMemo(
    () => (selectedWorkspaceId
      ? writableWorkspaces.find((workspace) => workspace.id === selectedWorkspaceId) ?? null
      : null),
    [selectedWorkspaceId, writableWorkspaces],
  );
  const selectedWorkspaceAdapter = useMemo(
    () => (selectedComposerWorkspace
      ? resolveHomeWorkspaceAdapter(selectedComposerWorkspace, quickChatSettings)
      : undefined),
    [quickChatSettings, selectedComposerWorkspace],
  );
  const selectedWorkspaceQuickChatModel = useMemo(
    () => (selectedComposerWorkspace
      && selectedComposerWorkspace.id === quickChatSettings.workspaceId
      && quickChatSettings.model
      ? quickChatSettings.model
      : null),
    [quickChatSettings.model, quickChatSettings.workspaceId, selectedComposerWorkspace],
  );
  const latestSelectedWorkspaceChat = useMemo<RecentWorkspaceChatModel | null>(() => {
    if (!selectedComposerWorkspace || !selectedWorkspaceAdapter) return null;
    const workspaceChats = presented.sidebarWorkspaceGroups.flatMap((group) =>
      group.workspaces
        .filter((node) => node.workspace.id === selectedComposerWorkspace.id)
        .flatMap((node) => [...node.chats, ...node.historyChats].map((chatNode) => chatNode.chat)),
    );
    const latest = getMostRecentChat(
      workspaceChats,
      (chat) =>
        isWorkspaceChat(chat)
        && getChatWorkspaceId(chat) === selectedComposerWorkspace.id
        && resolveChatAdapter(chat, selectedComposerWorkspace) === selectedWorkspaceAdapter,
    );
    if (!latest?.config.model) return null;
    return {
      chatId: latest.config.id,
      createdAt: latest.config.createdAt,
      model: latest.config.model,
    };
  }, [presented.sidebarWorkspaceGroups, selectedComposerWorkspace, selectedWorkspaceAdapter]);
  const composerTarget = useMemo<HomeComposerTarget | null>(() => {
    if (selectedWorkspaceId !== null) {
      return selectedComposerWorkspace
        ? { kind: "workspace", workspace: selectedComposerWorkspace }
        : null;
    }
    if (quickChatConfigured) {
      return { kind: "auto" };
    }
    return null;
  }, [quickChatConfigured, selectedComposerWorkspace, selectedWorkspaceId]);

  useEffect(() => {
    if (
      selectedWorkspaceId === null
      || !workspacesLoaded
      || selectedComposerWorkspace !== null
    ) {
      return;
    }
    const stillWritable = workspaceGroups.some(
      ({ workspace }) => workspace.id === selectedWorkspaceId && !isWorkspaceReadOnly(workspace),
    );
    if (stillWritable) {
      return;
    }
    const preserveMemoryOnly = (
      composerMemoryOnlyRef.current
      || Boolean(decodeCollaborationResourceReference(selectedWorkspaceId))
    ) && composerMessageRef.current.trim().length > 0;
    composerMemoryOnlyRef.current = preserveMemoryOnly;
    selectedWorkspaceIdRef.current = null;
    selectedModelKeyRef.current = "";
    setSelectedWorkspaceId(null);
    setSelectedModelKey("");
    draftPersistence.saveNow({
      message: composerMessageRef.current,
      workspaceId: null,
      model: null,
      memoryOnly: preserveMemoryOnly,
    });
  }, [
    draftPersistence,
    selectedComposerWorkspace,
    selectedWorkspaceId,
    workspaceGroups,
    workspacesLoaded,
  ]);

  const filteredWritableWorkspaces = useMemo(() => {
    const query = workspaceFilter.trim().toLowerCase();
    if (!query) return writableWorkspaces;
    return writableWorkspaces.filter((workspace) => {
      if (shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems)) {
        return false;
      }
      return getWorkspaceDisplayName(workspace).toLowerCase().includes(query);
    });
  }, [showPrivateItems, workspaceFilter, writableWorkspaces]);

  const routingDispatches = useMemo(
    () => presented.homeDispatches.filter((dispatch) => dispatch.status === "routing"),
    [presented.homeDispatches],
  );
  const persistentResultDispatches = useMemo(
    () => presented.homeDispatches.filter((dispatch) => hasPersistentHomeDispatchResult(dispatch)),
    [presented.homeDispatches],
  );

  // Auto-open single-chat dispatches created from this tab when the user stayed on Home with no new draft.
  useEffect(() => {
    for (const dispatch of homeDispatches.dispatches) {
      if (dispatch.status === "routing" && dispatch.originClientId === homeDispatches.originClientId) {
        seenRoutingIdsRef.current.add(dispatch.id);
      }
    }

    if (hasComposerDraft) return;
    for (const dispatch of homeDispatches.dispatches) {
      if (
        isSingleChatHomeDispatch(dispatch)
        && dispatch.originClientId === homeDispatches.originClientId
        && seenRoutingIdsRef.current.has(dispatch.id)
        && !autoOpenedIdsRef.current.has(dispatch.id)
      ) {
        const targetChat = dispatch.delegatedChats[0];
        if (!targetChat) continue;
        autoOpenedIdsRef.current.add(dispatch.id);
        onNavigate({ view: "chat", chatId: targetChat.chatId });
        break;
      }
    }
  }, [hasComposerDraft, homeDispatches.dispatches, homeDispatches.originClientId, onNavigate]);

  const openWorkspacePicker = useCallback((mode: WorkspacePickerMode) => {
    setWorkspaceFilter("");
    setWorkspacePickerMode(mode);
  }, []);

  const handleSubmitAuto = useCallback(async ({
    prompt,
    attachments,
    onUploadProgress,
  }: {
    prompt: string;
    attachments: ComposerAttachment[];
    onUploadProgress: (progress: import("../../lib/image-attachments").AttachmentUploadProgress) => void;
  }) => {
    const submissionRevision = draftPersistence.captureRevision();
    const created = await homeDispatches.createDispatch({
      prompt,
      attachments,
      onUploadProgress,
    });
    seenRoutingIdsRef.current.add(created.id);
    clearComposerDraft(submissionRevision);
  }, [clearComposerDraft, draftPersistence, homeDispatches]);

  const handleSubmitWorkspace = useCallback(async ({
    workspace,
    adapter,
    model,
    prompt,
    attachments,
  }: {
    workspace: Workspace;
    adapter: HarnessAdapter;
    model: ModelConfig;
    prompt: string;
    attachments: ComposerAttachment[];
  }) => {
    const submissionRevision = draftPersistence.captureRevision();
    const isQuickChatWorkspace = workspace.id === quickChatSettings.workspaceId && Boolean(quickChatSettings.model);
    const expectedQuickChatAdapter = quickChatSettings.adapter ?? workspace.serverSettings.agent.adapter;
    const matchesQuickChatModel = Boolean(
      isQuickChatWorkspace
      && quickChatSettings.model
      && quickChatSettings.model.providerID === model.providerID
      && quickChatSettings.model.modelID === model.modelID
      && quickChatSettings.model.variant === (model.variant ?? "")
      && expectedQuickChatAdapter === adapter,
    );
    const useWorktree = workspace.workspaceType === "multi-git"
      || (workspace.workspaceType === "git"
        && workspace.allowWorktrees !== false
        && (isQuickChatWorkspace ? quickChatSettings.useWorktree : true));
    const chat = await createChat({
      workspaceId: workspace.id,
      ...(adapter !== workspace.serverSettings.agent.adapter ? { adapter } : {}),
      model,
      useWorktree,
      quick: matchesQuickChatModel,
    } satisfies CreateChatRequest);
    startChatMessageSubmission({
      chatId: chat.config.id,
      message: prompt || null,
      model: null,
      attachments,
      isActive: false,
      onBackgroundFailure: (error) => toast.error(error),
    });
    clearComposerDraft(submissionRevision);
    onNavigate({ view: "chat", chatId: chat.config.id });
  }, [clearComposerDraft, createChat, draftPersistence, onNavigate, quickChatSettings, toast]);

  const handleResolveWorkspaceChoice = useCallback(async (
    dispatchId: string,
    workspaceIds: string[],
    choiceId: string,
  ) => {
    try {
      const updated = await homeDispatches.resolveWorkspaceChoice(dispatchId, workspaceIds, choiceId);
      setExtraWorkspaceIdsByChoice((current) => {
        const key = `${dispatchId}:${choiceId}`;
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
      if (isSingleChatHomeDispatch(updated) && mountedRef.current && !hasComposerDraftRef.current) {
        const targetChat = updated.delegatedChats[0];
        if (targetChat) {
          autoOpenedIdsRef.current.add(updated.id);
          onNavigate({ view: "chat", chatId: targetChat.chatId });
        }
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [homeDispatches, onNavigate, toast]);

  const handleRetryDispatch = useCallback(async (dispatchId: string) => {
    try {
      seenRoutingIdsRef.current.add(dispatchId);
      await homeDispatches.retryDispatch(dispatchId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [homeDispatches, toast]);

  const handleFallbackQuickChat = useCallback(async (dispatchId: string) => {
    const priorChatIds = new Set(
      homeDispatches.dispatches
        .find((dispatch) => dispatch.id === dispatchId)
        ?.delegatedChats.map((chat) => chat.chatId) ?? [],
    );
    try {
      const updated = await homeDispatches.fallbackToQuickChat(dispatchId);
      const addedChats = updated.delegatedChats.filter((chat) => !priorChatIds.has(chat.chatId));
      if (mountedRef.current && !hasComposerDraftRef.current && addedChats.length === 1) {
        const targetChat = addedChats[0];
        if (targetChat) {
          autoOpenedIdsRef.current.add(updated.id);
          onNavigate({ view: "chat", chatId: targetChat.chatId });
        }
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [homeDispatches, onNavigate, toast]);

  const handleCancelDispatch = useCallback(async (dispatchId: string) => {
    try {
      await homeDispatches.cancelDispatch(dispatchId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [homeDispatches, toast]);

  const handleDismissDispatch = useCallback(async (dispatchId: string) => {
    try {
      await homeDispatches.dismissDispatch(dispatchId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [homeDispatches, toast]);

  const homeDispatchAttentionItems = useMemo(
    () => buildHomeDispatchAttentionNodes({
      dispatches: presented.homeDispatches,
      workspaces: visibleWorkspaces,
      chatsById,
      showPrivateItems,
      busyIds: homeDispatches.busyIds,
      quickChatConfigured,
      extraWorkspaceIdsByChoice,
      onNavigate,
      onSelectWorkspaces: (dispatchId, workspaceIds, choiceId) => {
        void handleResolveWorkspaceChoice(dispatchId, workspaceIds, choiceId);
      },
      onOpenOtherWorkspace: (dispatchId, choiceId, multiple) => {
        openWorkspacePicker({ kind: "dispatch-other-workspace", dispatchId, choiceId, multiple });
      },
      onRetry: (dispatchId) => {
        void handleRetryDispatch(dispatchId);
      },
      onFallbackQuickChat: (dispatchId) => {
        void handleFallbackQuickChat(dispatchId);
      },
      onCancel: (dispatchId) => {
        void handleCancelDispatch(dispatchId);
      },
      onDismiss: (dispatchId) => {
        void handleDismissDispatch(dispatchId);
      },
    }),
    [
      chatsById,
      extraWorkspaceIdsByChoice,
      handleCancelDispatch,
      handleDismissDispatch,
      handleFallbackQuickChat,
      handleResolveWorkspaceChoice,
      handleRetryDispatch,
      homeDispatches.busyIds,
      onNavigate,
      openWorkspacePicker,
      presented.homeDispatches,
      quickChatConfigured,
      showPrivateItems,
      visibleWorkspaces,
    ],
  );

  const newChatAction = useMemo(() => writableWorkspaces.length > 0 ? [{
    id: "new-chat",
    label: "New Chat",
    icon: <ChatIcon />,
    systemImage: "plus.bubble",
    onAction: () => {
      const singleWorkspace = writableWorkspaces.length === 1 ? writableWorkspaces[0] : null;
      if (
        singleWorkspace
        && !shouldObscurePrivateItem(isEffectivelyPrivate(singleWorkspace), showPrivateItems)
      ) {
        onNavigate({ view: "compose", kind: "chat", scopeId: singleWorkspace.id, returnView: "home" });
        return;
      }
      openWorkspacePicker({ kind: "new-chat" });
    },
  }] : [], [onNavigate, openWorkspacePicker, showPrivateItems, writableWorkspaces]);
  useHeaderActions({ primary: newChatAction });
  const knownWorkspaceAutomations = useMemo(
    () => presented.automations.filter((automation) => workspacesById.has(automation.config.workspaceId)),
    [presented.automations, workspacesById],
  );
  const failedJobs = presented.provisioningJobs.filter(({ state }) => state.status === "failed" || state.status === "connection_failed");
  const otherJobs = presented.provisioningJobs.filter((job) => !failedJobs.includes(job));
  const dismissJobs = presented.provisioningJobs.some((job) => isProvisioningJobTerminal(job.state.status)) ? (
    <Button type="button" variant="ghost" size="xs" loading={dismissingAllProvisioningJobs}
      onClick={() => setDismissConfirmOpen(true)} data-testid="dismiss-all-provisioning-jobs">
      Dismiss all
    </Button>
  ) : null;

  async function handleDismissAllProvisioningJobs(): Promise<void> {
    try {
      const result = await onDismissAllProvisioningJobs();
      setDismissConfirmOpen(false);
      if (result.failedJobIds.length > 0) {
        toast.error(
          `Dismissed ${result.dismissedJobIds.length} provisioning job${
            result.dismissedJobIds.length === 1 ? "" : "s"
          }, but ${result.failedJobIds.length} could not be dismissed.`,
        );
      }
    } catch (error) {
      toast.error(String(error));
    }
  }

  const showHomeComposer = writableWorkspaces.length > 0 || quickChatConfigured;
  const showHomeDispatchArea = showHomeComposer
    || routingDispatches.length > 0
    || persistentResultDispatches.length > 0;
  function renderWorkspaceRow(workspace: Workspace) {
    const privateHidden = shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
    const sessionCount = workspaceSessionCounts.get(workspace.id) ?? 0;
    return (
      <ClankyListRow
        key={workspace.id}
        title={<WorkspaceIdentity workspace={workspace} iconSize="size-[23px]" className="!gap-3" showProviderIcon={false} />}
        meta={<StateText>{`${sessionCount} session${sessionCount === 1 ? "" : "s"}`}</StateText>}
        badge={<DestinationIcon name="next" />}
        onClick={() => onNavigate({ view: "workspace", workspaceId: workspace.id })}
        privateHidden={privateHidden}
      />
    );
  }

  return (
    <div ref={view} className="@container mx-auto max-w-[960px] space-y-5">
      {showHomeDispatchArea ? (
        <div className="space-y-2.5">
          {showHomeComposer ? (
            <HomeComposer
              message={composerMessage}
              onMessageChange={handleComposerMessageChange}
              target={composerTarget}
              selectedModelKey={selectedModelKey}
              onSelectedModelKeyChange={handleSelectedModelKeyChange}
              workspaceAdapter={selectedWorkspaceAdapter}
              quickChatModel={selectedWorkspaceQuickChatModel}
              latestWorkspaceChat={latestSelectedWorkspaceChat}
              quickChatConfigured={quickChatConfigured}
              hasWritableWorkspaces={writableWorkspaces.length > 0}
              showPrivateItems={showPrivateItems}
              onOpenWorkspacePicker={() => openWorkspacePicker({ kind: "composer-workspace" })}
              onAttachmentsChange={setHasComposerAttachments}
              onSubmitAuto={handleSubmitAuto}
              onSubmitWorkspace={handleSubmitWorkspace}
            />
          ) : null}
          <HomeDispatchRoutingList
            dispatches={routingDispatches}
            busyIds={homeDispatches.busyIds}
            onCancel={(dispatchId) => void handleCancelDispatch(dispatchId)}
          />
          <HomeDispatchResultList
            dispatches={persistentResultDispatches}
            workspacesById={workspacesById}
            chatsById={chatsById}
            showPrivateItems={showPrivateItems}
            busyIds={homeDispatches.busyIds}
            onNavigate={onNavigate}
            onDismiss={(dispatchId) => void handleDismissDispatch(dispatchId)}
          />
        </div>
      ) : null}

      <OverviewWork
        sidebarWorkspaceGroups={presented.sidebarWorkspaceGroups}
        executionHostNodes={presented.executionHostNodes}
        remoteOnly={remoteOnly}
        automations={knownWorkspaceAutomations}
        workspaces={allWorkspaces}
        onNavigate={onNavigate}
        getChatActions={getChatActions}
        showPrivateItems={showPrivateItems}
        homeDispatchAttentionItems={homeDispatchAttentionItems}
        attentionAction={otherJobs.length === 0 ? dismissJobs : null}
        failedJobs={failedJobs.map((job) => {
          const workspace = allWorkspaces.find((item) => item.id === job.config.workspaceId);
          const hidden = workspace && shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
          return (
            <div key={job.config.id} className="rounded-xl bg-[color-mix(in_srgb,var(--wapp-danger)_6%,transparent)] px-3 py-2">
              <ClankyListRow
                title={<span className="flex items-center gap-3">
                  {workspace ? <WorkspaceIconMark workspace={workspace} size="size-[23px]" /> : null}
                  <span className="truncate">{getProvisioningJobModeLabel(job)} · {job.config.name}</span>
                </span>}
                description={<time dateTime={job.state.updatedAt} title={new Date(job.state.updatedAt).toLocaleString()}
                  className={workspace ? "pl-[35px]" : ""}>Provisioning</time>}
                privateHidden={hidden}
                badge={<span className="flex items-center gap-3">
                  <StatusBadge variant={getProvisioningStatusBadgeVariant(job.state.status)}>
                    <StateText>{getProvisioningStatusLabel(job.state.status)}</StateText>
                  </StatusBadge>
                  <DestinationIcon name="next" className="!text-(--wapp-danger)" />
                </span>}
                onClick={() => onNavigate({ view: "provisioning-job", provisioningJobId: job.config.id, returnView: "home" })}
              />
            </div>
          );
        })}
      >
        <div className="min-w-0 space-y-5">
          <DestinationSection title="Workspaces" icon={<DestinationIcon name="folder" />}
            actions={getClankyClientCapabilities().workspaceCreation ? (
              <Button variant="ghost" icon={<DestinationIcon name="plus" />} aria-label="New workspace"
                onClick={() => onNavigate({ view: "compose", kind: "workspace" })}>New</Button>
            ) : null}>
            {visibleWorkspaces.length > 0 ? (
              <SmoothDataList>
                {visibleWorkspaces.map(renderWorkspaceRow)}
              </SmoothDataList>
            ) : workspacesLoadError ? (
              <ErrorState
                title="Could not load workspaces"
                description={workspacesLoadError}
                action={<Button disabled={workspacesLoading} onClick={() => void onRetryWorkspaces()}>Retry</Button>}
              />
            ) : <EmptyState title="No workspaces" />}
          </DestinationSection>
          <SmoothSectionPresence show={archivedWorkspaces.length > 0}>
            <DestinationSection data-testid="home-archived-workspaces-card" title="Archived workspaces" icon={<DestinationIcon name="folder" />}>
              <SmoothDataList>
                {archivedWorkspaces.map(renderWorkspaceRow)}
              </SmoothDataList>
            </DestinationSection>
          </SmoothSectionPresence>
        </div>
      </OverviewWork>

      <SmoothSectionPresence show={otherJobs.length > 0}>
        <DestinationSection title="Provisioning" icon={<DestinationIcon name="history" />} actions={dismissJobs}>
          <SmoothDataList>
            {otherJobs.map((job) => (
              <JobListRow
                key={job.config.id}
                title={`${getProvisioningJobModeLabel(job)} · ${job.config.name}`}
                timestamp={job.state.updatedAt}
                status={getProvisioningStatusLabel(job.state.status)}
                statusVariant={getProvisioningStatusBadgeVariant(job.state.status)}
                onClick={() => onNavigate({
                  view: "provisioning-job",
                  provisioningJobId: job.config.id,
                  returnView: "home",
                })}
              />
            ))}
          </SmoothDataList>
        </DestinationSection>
      </SmoothSectionPresence>

      <WorkerUpdateJobsSection
        jobs={presented.workerUpdateJobs}
        onNavigate={onNavigate}
        onDismissAll={onDismissAllWorkerUpdateJobs}
        dismissingAll={dismissingAllWorkerUpdateJobs}
      />

      <Modal
        isOpen={workspacePickerMode !== null}
        onClose={() => setWorkspacePickerMode(null)}
        title="Choose workspace"
        size="sm"
      >
        <div className="space-y-3">
          {writableWorkspaces.length > 1 ? (
            <Input
              type="search"
              fieldWidth="full"
              value={workspaceFilter}
              onChange={(event) => setWorkspaceFilter(event.target.value)}
              placeholder="Filter workspaces..."
              aria-label="Filter workspaces"
            />
          ) : null}
          {(workspacePickerMode?.kind === "composer-workspace" && quickChatConfigured && !workspaceFilter.trim())
            || filteredWritableWorkspaces.length > 0 ? (
            <DataList>
              {workspacePickerMode?.kind === "composer-workspace"
                && quickChatConfigured
                && !workspaceFilter.trim() ? (
                <ClankyListRow
                  key="__auto__"
                  title="Auto"
                  badge={composerTarget?.kind === "auto"
                    ? <StatusBadge variant="info">Selected</StatusBadge>
                    : <DestinationIcon name="next" />}
                  onClick={() => {
                    updateSelectedWorkspaceId(null);
                    setWorkspacePickerMode(null);
                  }}
                />
              ) : null}
              {filteredWritableWorkspaces.map((workspace) => {
                const privateHidden = shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
                const sessionCount = workspaceSessionCounts.get(workspace.id) ?? 0;
                const isSelectedComposer = workspacePickerMode?.kind === "composer-workspace"
                  && selectedComposerWorkspace?.id === workspace.id;
                return (
                  <ClankyListRow
                    key={workspace.id}
                    title={<WorkspaceIdentity workspace={workspace} iconSize="size-[23px]" className="!gap-3" showProviderIcon={false} />}
                    meta={`${sessionCount} session${sessionCount === 1 ? "" : "s"}`}
                    badge={isSelectedComposer
                      ? <StatusBadge variant="info">Selected</StatusBadge>
                      : <DestinationIcon name="next" />}
                    onClick={() => {
                      const mode = workspacePickerMode;
                      setWorkspacePickerMode(null);
                      if (!mode) return;
                      if (mode.kind === "new-chat") {
                        onNavigate({ view: "compose", kind: "chat", scopeId: workspace.id, returnView: "home" });
                        return;
                      }
                      if (mode.kind === "composer-workspace") {
                        updateSelectedWorkspaceId(workspace.id);
                        return;
                      }
                      if (mode.multiple) {
                        const key = `${mode.dispatchId}:${mode.choiceId}`;
                        setExtraWorkspaceIdsByChoice((current) => {
                          const existing = current[key] ?? [];
                          return existing.includes(workspace.id)
                            ? current
                            : { ...current, [key]: [...existing, workspace.id] };
                        });
                        return;
                      }
                      void handleResolveWorkspaceChoice(mode.dispatchId, [workspace.id], mode.choiceId);
                    }}
                    privateHidden={privateHidden}
                  />
                );
              })}
            </DataList>
          ) : (
            <EmptyState title="No matching workspaces" />
          )}
        </div>
      </Modal>

      <ConfirmModal
        isOpen={dismissConfirmOpen}
        onClose={() => {
          if (!dismissingAllProvisioningJobs) {
            setDismissConfirmOpen(false);
          }
        }}
        onConfirm={() => void handleDismissAllProvisioningJobs()}
        title="Dismiss terminal provisioning jobs?"
        message="This permanently removes the selected jobs, their logs, and their retry configuration."
        confirmLabel="Dismiss all"
        loading={dismissingAllProvisioningJobs}
        variant="danger"
      />
    </div>
  );
}
