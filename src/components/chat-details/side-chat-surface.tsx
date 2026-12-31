import type { ReactNode } from "react";
import type { ModelInfo } from "@/contracts";
import type { Chat, HarnessAdapter, ModelConfig } from "@/shared";
import {
  ConversationComposer,
  useConversationVoice,
  type ConversationComposerSubmission,
} from "../conversation-composer";
import {
  StatusBadge,
  TrashIcon,
  getChatStatusBadgeVariant,
  getChatStatusLabel,
} from "../common";
import { ActionIcon } from "../common/Icons";

export type SideChatPanelView =
  | { mode: "list" }
  | { mode: "chat"; sideChatId: string }
  | { mode: "draft" };

function SideChatDraftComposer({
  parentChatId,
  currentModel,
  modelWorkspaceId,
  modelAdapter,
  modelCatalogKey,
  loadModels,
  disabled,
  onSubmitDraft,
}: {
  parentChatId: string;
  currentModel: ModelConfig;
  modelWorkspaceId?: string;
  modelAdapter?: HarnessAdapter;
  modelCatalogKey?: string;
  loadModels?: (signal: AbortSignal) => Promise<ModelInfo[]>;
  disabled: boolean;
  onSubmitDraft: (submission: ConversationComposerSubmission) => Promise<boolean | void>;
}) {
  const voice = useConversationVoice();
  return (
    <ConversationComposer
      draftId={`side-chat-draft:${parentChatId}`}
      currentModel={currentModel}
      modelWorkspaceId={modelWorkspaceId}
      modelAdapter={modelAdapter}
      modelCatalogKey={modelCatalogKey}
      loadModels={loadModels}
      modelEnabled={Boolean(modelWorkspaceId || loadModels)}
      active={false}
      disabled={disabled}
      voice={voice.composer}
      onSubmit={onSubmitDraft}
      onInterrupt={async () => {}}
    />
  );
}

export function SideChatSurface({
  parentChat,
  sideChats,
  surfaceState,
  canCreate,
  readOnly = false,
  creatingSideChat = false,
  deletingSideChatId = null,
  modelWorkspaceId,
  modelAdapter,
  modelCatalogKey,
  loadModels,
  onBackToList,
  onStartNewDraft,
  onSubmitDraft,
  onRequestDeleteSideChat,
  renderSideChat,
}: {
  parentChat: Chat;
  sideChats: readonly Chat[];
  surfaceState: Exclude<SideChatPanelView, { mode: "list" }>;
  canCreate: boolean;
  readOnly?: boolean;
  creatingSideChat?: boolean;
  deletingSideChatId?: string | null;
  modelWorkspaceId?: string;
  modelAdapter?: HarnessAdapter;
  modelCatalogKey?: string;
  loadModels?: (signal: AbortSignal) => Promise<ModelInfo[]>;
  onBackToList: () => void;
  onStartNewDraft: () => void;
  onSubmitDraft: (submission: ConversationComposerSubmission) => Promise<boolean | void>;
  onRequestDeleteSideChat: (sideChat: Chat) => void;
  renderSideChat: (sideChatId: string) => ReactNode;
}) {
  const activeSideChat = surfaceState.mode === "chat"
    ? sideChats.find((entry) => entry.config.id === surfaceState.sideChatId) ?? null
    : null;

  return (
    <div
      data-clanky-side-chat-surface
      data-mode={surfaceState.mode}
      className="flex h-full min-h-0 min-w-0 flex-col"
    >
      {/* Compact in-panel header: back to list, title, status, +, delete */}
      <div className="flex min-w-0 shrink-0 items-center gap-1.5 border-b border-[var(--wapp-border-soft)] pb-2">
        <button
          type="button"
          data-clanky-side-chat-back
          aria-label="Back to side chats"
          title="Back to side chats"
          onClick={onBackToList}
          className="flex size-9 shrink-0 items-center justify-center rounded-lg text-[var(--wapp-primary)] hover:bg-[var(--wapp-surface-pill)]"
        >
          <ActionIcon name="back" size="size-5" />
        </button>

        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-[var(--wapp-text)]">
            {surfaceState.mode === "draft" ? "New side chat" : (activeSideChat?.config.name ?? "Side chat")}
          </div>
        </div>

        {activeSideChat && (
          <StatusBadge size="sm" variant={getChatStatusBadgeVariant(activeSideChat.state.status)}>
            {getChatStatusLabel(activeSideChat.state)}
          </StatusBadge>
        )}

        {!readOnly && surfaceState.mode === "chat" && (
          <button
            type="button"
            data-clanky-surface-new-side-chat
            aria-label="New side chat"
            title="New side chat"
            disabled={!canCreate || creatingSideChat}
            onClick={onStartNewDraft}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-base font-medium text-[var(--wapp-primary)] hover:bg-[var(--wapp-surface-pill)] disabled:opacity-50"
          >
            +
          </button>
        )}

        {!readOnly && activeSideChat && (
          <button
            type="button"
            data-clanky-surface-delete-side-chat
            aria-label={`Delete ${activeSideChat.config.name}`}
            title="Delete side chat"
            disabled={deletingSideChatId === activeSideChat.config.id}
            onClick={() => onRequestDeleteSideChat(activeSideChat)}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-[var(--wapp-muted)] hover:bg-[var(--wapp-surface-pill)] hover:text-red-600 disabled:opacity-50 dark:hover:text-red-400"
          >
            <TrashIcon size="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Body: either live embedded ChatDetails or lazy local draft */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col pt-1">
        {surfaceState.mode === "chat" ? (
          renderSideChat(surfaceState.sideChatId)
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-clanky-side-chat-draft>
            <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-[var(--wapp-muted)]">
              New side chat
            </div>
            <SideChatDraftComposer
              parentChatId={parentChat.config.id}
              currentModel={parentChat.config.model}
              modelWorkspaceId={modelWorkspaceId}
              modelAdapter={modelAdapter}
              modelCatalogKey={modelCatalogKey}
              loadModels={loadModels}
              disabled={readOnly || creatingSideChat || !canCreate}
              onSubmitDraft={onSubmitDraft}
            />
          </div>
        )}
      </div>
    </div>
  );
}
