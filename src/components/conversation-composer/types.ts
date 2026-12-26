import type { ModelInfo } from "@/contracts";
import type {
  ComposerAttachment,
  ModelConfig,
} from "@/shared";
import type { UseVoiceRecorderResult } from "../../hooks/useVoiceRecorder";

export interface ConversationComposerSubmission {
  message: string | null;
  model: ModelConfig | null;
  attachments: ComposerAttachment[];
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

export interface ConversationComposerVoice extends UseVoiceRecorderResult {
  available: boolean;
  registerDraft: (appendTranscript: (text: string) => void) => () => void;
}

export interface ConversationComposerProps {
  draftId: string;
  currentModel: ModelConfig;
  modelWorkspaceId?: string;
  modelCatalogKey?: string;
  loadModels?: (signal: AbortSignal) => Promise<ModelInfo[]>;
  modelEnabled?: boolean;
  active: boolean;
  externallyBusy?: boolean;
  disabled?: boolean;
  status?: ConversationComposerStatus;
  attachmentPreviewChatId?: string;
  questionAnswerInputFocused?: boolean;
  voice: ConversationComposerVoice;
  onSubmit: (submission: ConversationComposerSubmission) => Promise<boolean | void>;
  onInterrupt: () => Promise<boolean | void>;
}
