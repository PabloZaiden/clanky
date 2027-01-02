import type { ModelInfo } from "@/contracts";
import type {
  ComposerAttachment,
  HarnessAdapter,
  ModelConfig,
} from "@/shared";
import type {
  UseVoiceRecorderResult,
  VoiceTranscriptAction,
} from "../../hooks/useVoiceRecorder";

export interface ConversationComposerSubmission {
  message: string | null;
  model: ModelConfig | null;
  attachments: ComposerAttachment[];
  submissionId?: string;
}

export interface ConversationComposerDraft {
  message: string;
  attachments: ComposerAttachment[];
}

export interface ConversationComposerHandle {
  hasDraft: () => boolean;
  isBusy: () => boolean;
  restoreDraft: (draft: ConversationComposerDraft) => void;
}

export interface ConversationComposerStatus {
  label: string;
  onCancel?: () => void;
}

export interface ConversationComposerPendingSubmission {
  readonly status: "submitting" | "failed";
  readonly message: string;
  readonly attachments: readonly ComposerAttachment[];
  readonly error: string | null;
  readonly submissionId: string | null;
}

export interface ConversationComposerVoice extends UseVoiceRecorderResult {
  available: boolean;
  registerDraft: (
    appendTranscript: (text: string, action: VoiceTranscriptAction) => void,
  ) => () => void;
}

export interface ConversationComposerProps {
  draftId: string;
  currentModel: ModelConfig;
  modelWorkspaceId?: string;
  modelAdapter?: HarnessAdapter;
  modelCatalogKey?: string;
  loadModels?: (signal: AbortSignal) => Promise<ModelInfo[]>;
  modelEnabled?: boolean;
  active: boolean;
  externallyBusy?: boolean;
  disabled?: boolean;
  status?: ConversationComposerStatus;
  pendingSubmission?: ConversationComposerPendingSubmission | null;
  completedSubmissionId?: number;
  acceptedSubmissionId?: string | null;
  onDraftChange?: () => void;
  attachmentPreviewChatId?: string;
  questionAnswerInputFocused?: boolean;
  voice: ConversationComposerVoice;
  onSubmit: (submission: ConversationComposerSubmission) => Promise<boolean | void>;
  onCreateDraft?: (submission: ConversationComposerSubmission) => Promise<boolean | void>;
  onSubmitAsSideChat?: (submission: ConversationComposerSubmission) => Promise<boolean | void>;
  onInterrupt: () => Promise<boolean | void>;
}
