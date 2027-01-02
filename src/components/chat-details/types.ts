import type {
  Chat,
  ChatPermissionRequest,
  ChatStatus,
  ChatTranscript,
  QueuedChatMessage,
  ToolCallData,
  Workspace,
} from "@/shared";
import type { QueuedQuestionAnswerTarget } from "@/shared/harness-questions";
import type { MessageAttachment } from "@/shared/message-attachments";
import type {
  ConversationComposerVoice,
} from "../conversation-composer";
import type { TranscriptFileLinkContext } from "../log-viewer";
import type { ChatPreviewScope } from "./chat-preview-links";

export interface EligibleQueuedQuestionMessage {
  message: QueuedChatMessage;
  queueNumber: number;
}

export interface QueuedQuestionFillCommand {
  nonce: number;
  requestId: string;
  questionIndex: number;
  queuedMessage: QueuedChatMessage;
}

export interface LinkedQueuedQuestionTarget {
  requestId: string;
  questionIndex: number;
  shortLabel: string;
}

export interface ChatLifecycleResult {
  chat: Chat | null;
  transcript: ChatTranscript;
  loading: boolean;
  error: string | null;
  notFound: boolean;
  isActive: boolean;
  refreshChat: () => Promise<void>;
  loadToolCallDetails: (toolCallId: string) => Promise<ToolCallData | null>;
  loadMoreTranscript: () => Promise<void>;
  loadFullTranscript: () => Promise<void>;
  loadingTranscript: boolean;
  isResyncing: boolean;
  resyncVersion: number;
  applyChatSnapshot: (nextChat: Chat) => void;
  markChatStarting: () => void;
  handleContinueFromHistory: () => Promise<boolean>;
  isContinuingFromHistory: boolean;
}

export interface ChatTranscriptProps {
  chat: Chat;
  previewScope?: ChatPreviewScope;
  transcript: ChatTranscript;
  lifecycleError: string | null;
  hideAuthError?: boolean;
  isActive: boolean;
  toolPathDisplayRoot: string;
  fileLinkContext?: TranscriptFileLinkContext;
  onLoadToolDetails: (toolCallId: string) => Promise<ToolCallData | null>;
  onLoadMoreTranscript: () => Promise<void>;
  onLoadFullTranscript: () => Promise<void>;
  loadingTranscript: boolean;
  isResyncing?: boolean;
  resyncVersion?: number;
  onChatSnapshot: (nextChat: Chat) => void;
  onQuestionAnswerFocusChange: (focused: boolean) => void;
  transcriptionAvailable: boolean;
  onReadAloud: (messageId: string) => void;
  readAloudAvailable: boolean;
  playingReadAloudKey: string | null;
  readAloudStatus: "generating" | "playing" | null;
  transcriptMessageIds?: ReadonlySet<string>;
  queuedFillCommand?: QueuedQuestionFillCommand | null;
  linkedQuestionTargets?: ReadonlyMap<string, LinkedQueuedQuestionTarget>;
  externalSubmittingRequestId?: string | null;
  onDirectSubmitQueuedAnswer?: (requestId: string, queuedMessage: QueuedChatMessage) => Promise<void>;
  onFillQueuedAnswer?: (requestId: string, questionIndex: number, queuedMessage: QueuedChatMessage) => void;
  onLinkedQueuedMessagesChange?: (
    requestId: string,
    links: ReadonlyArray<{ questionIndex: number; queuedMessageId: string }>,
  ) => void;
}

export interface ChatPermissionPanelProps {
  chatId: string;
  requests: ChatPermissionRequest[];
  onChatSnapshot: (nextChat: Chat) => void;
}

export interface ChatQueuedMessagesPanelProps {
  chatId: string;
  chatStatus?: ChatStatus;
  messages: QueuedChatMessage[];
  onChatSnapshot: (nextChat: Chat) => void;
  onEdit?: (queuedMessageId: string) => void;
  editingId?: string | null;
  editDisabled?: boolean;
  onMoveToSideChat?: (queuedMessageId: string) => void;
  movingToSideChatId?: string | null;
  onRetryQueued?: () => void;
  retryingQueued?: boolean;
  planningKickoffMessageId?: string;
  transcriptMessageIds?: ReadonlySet<string>;
  harness?: Chat["state"]["harness"];
  canSteer: boolean;
  onRefresh: () => Promise<void>;
  readOnly?: boolean;
  questionTargets?: readonly QueuedQuestionAnswerTarget[];
  linkedQuestionTargets?: ReadonlyMap<string, LinkedQueuedQuestionTarget>;
  submittingAnswerMessageId?: string | null;
  onUseAsQuestionAnswer?: (queuedMessage: QueuedChatMessage, target: QueuedQuestionAnswerTarget) => void;
}

export type ChatSendMessageHandler = (options: {
  message?: string;
  attachments: MessageAttachment[];
  submissionId?: string;
  draft?: boolean;
}) => Promise<Chat>;

export interface ChatComposerAdapterOptions {
  chat: Chat | null;
  chatId: string;
  workspace?: Workspace;
  transcriptMessages?: readonly Pick<import("@/shared").PersistedMessage, "role" | "submissionIds">[];
  isEmbedded: boolean;
  isActive: boolean;
  isExternallyBusy?: boolean;
  onChatSnapshot: (nextChat: Chat) => void;
  markChatStarting: () => void;
  refreshChat: () => Promise<void>;
  onSendMessage?: ChatSendMessageHandler;
  voice: ConversationComposerVoice;
}
