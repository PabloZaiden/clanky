import type { ReactNode } from "react";
import type {
  TranscriptMessage,
  ConversationLogEntry,
  ToolCallData,
  ToolCallDisplayData,
  WorkspaceFileEntry,
} from "@/shared";
import type { FileExplorerTarget } from "../../hooks/workspaceFileActions";

export interface TranscriptFileLinkTarget {
  /** File path relative to the selected explorer root. */
  path: string;
  /** Explorer root directory that should scope the file open/navigation. */
  startDirectory: string;
  /** Whether the target should open as a file or navigate to a directory root. */
  kind?: "file" | "directory";
  /** Allow click-time filename/suffix fallback search when exact lookup misses. */
  allowFallback?: boolean;
}

export interface TranscriptFileLinkContext {
  /** Explorer target used for async metadata lookups. */
  fileExplorerTarget: FileExplorerTarget;
  /** Effective root directory for absolute-path normalization. */
  rootDirectory: string;
  /** Build the hash href for a resolved file link. */
  getFileHref: (target: TranscriptFileLinkTarget) => string;
  /** Navigate to the resolved file in the code explorer. */
  openFile: (target: TranscriptFileLinkTarget) => void;
  /** Load a validated image target into the shared transcript preview. */
  openImagePreview?: (target: TranscriptFileLinkTarget, file: WorkspaceFileEntry) => void;
  /** Surface a click-time validation error to the user. */
  onFileOpenError?: (message: string) => void;
}

export interface ConversationViewerProps {
  messages: TranscriptMessage[];
  /** Tool calls to display. ToolEntry infers the concrete tool kind from the raw payload shape. */
  toolCalls: ToolCallDisplayData[];
  logs?: ConversationLogEntry[];
  maxHeight?: string;
  markdownEnabled?: boolean;
  /** Whether the conversation is operationally active. Default: false */
  isActive?: boolean;
  /** Whether active-work indicators should be shown. Defaults to isActive. */
  isWorking?: boolean;
  /** Optional content rendered after transcript entries inside the main scroll container. */
  scrollContentFooter?: (renderMessage: (message: TranscriptMessage) => ReactNode) => ReactNode;
  /** ID for the root element (for accessibility) */
  id?: string;
  chatId?: string;
  /** Root directory used to display tool file paths relative to the conversation. */
  toolPathDisplayRoot?: string;
  /** Optional context for turning inline code paths into code explorer links. */
  fileLinkContext?: TranscriptFileLinkContext;
  /** Chat scope used to asynchronously resolve GitHub PR/issue references. */
  githubReferenceScope?: { chatId: string; workspaceId?: string };
  /** Optional base URL for persisted HTML render artifacts (defaults to /api/chats/:id/html-renders). */
  htmlRenderBaseUrl?: string;
  /** Fetches one full tool-call payload for expanded details. */
  onLoadToolDetails?: (toolCallId: string, signal?: AbortSignal) => Promise<ToolCallData | null>;
  hasOlderTranscript?: boolean;
  /** Load the next older transcript page. */
  onLoadMoreTranscript?: () => Promise<void>;
  onLoadFullTranscript?: () => Promise<void>;
  loadingTranscript?: boolean;
  /** Whether an already loaded transcript is reconnecting or refreshing after resume. */
  isResyncing?: boolean;
  /** Monotonic counter incremented when a resync snapshot commits new transcript state. */
  resyncVersion?: number;
  /** Start server-side summary playback for an assistant message. */
  onReadAloud?: (messageId: string) => void;
  /** Current message being played, if any. */
  playingReadAloudKey?: string | null;
  readAloudStatus?: "generating" | "playing" | null;
}

/**
 * Base type for a display entry before render metadata annotation.
 */
export type EntryBase =
  | { type: "message"; data: TranscriptMessage; timestamp: string }
  | { type: "tool"; data: ToolCallDisplayData; timestamp: string }
  | {
      type: "log";
      data: ConversationLogEntry;
      timestamp: string;
      /** Stable identity of the original consecutive reasoning run. */
      reasoningGroupId?: string;
      /** Timestamp of the first non-reasoning event after this reasoning block. */
      reasoningEndTimestamp?: string;
    };

export interface ToolGroupEntryBase {
  type: "tool-group";
  /** Stable identity for a consecutive run of tool calls. */
  id: string;
  /** Tool calls contained in this consecutive run. */
  tools: ToolCallDisplayData[];
  /** Timestamp of the first tool call in the run. */
  timestamp: string;
  /** Timestamp of the last tool call in the run. */
  lastTimestamp: string;
  /** Whether this run is the currently active trailing tool block. */
  isActive: boolean;
}

export interface ReasoningGroupEntryBase {
  type: "reasoning-group";
  /** Stable identity for a consecutive run of reasoning logs. */
  id: string;
  /** Reasoning log entries contained in this consecutive run. */
  logs: ConversationLogEntry[];
  /** Timestamp of the first reasoning log in the run. */
  timestamp: string;
  /** Timestamp of the last reasoning log in the run. */
  lastTimestamp: string;
  /** Timestamp of the first event after the reasoning run, when available. */
  endedAt?: string;
  /** Whether this run is the currently streaming reasoning block. */
  isActive: boolean;
}

export type WorkingGroupChildEntry = ToolGroupEntryBase | ReasoningGroupEntryBase;

export interface WorkingGroupEntryBase {
  type: "working-group";
  /** Stable identity for a consecutive mixed thinking/tools run. */
  id: string;
  /** Existing tool and reasoning groups contained in this outer group. */
  entries: WorkingGroupChildEntry[];
  /** Timestamp of the first thinking/tool event in the run. */
  timestamp: string;
  /** Timestamp of the last thinking/tool event in the run. */
  lastTimestamp: string;
  /** Timestamp of the first event after the run, when available. */
  endedAt?: string;
  /** Whether this run is the currently streaming mixed activity block. */
  isActive: boolean;
}

export type GroupedEntryBase =
  | Exclude<EntryBase, { type: "tool" }>
  | ToolGroupEntryBase
  | ReasoningGroupEntryBase
  | WorkingGroupEntryBase;

/**
 * Display entry with derived metadata for rendering grouped rows.
 */
export type DisplayEntry = GroupedEntryBase & {
  /** Whether this entry should render its visible timestamp. */
  showTimestamp: boolean;
  /** Whether a rendered timestamp should include its local date. */
  showDate: boolean;
  /** Whether this entry starts a new grouped row for spacing and labels. */
  showGroupHeader: boolean;
};
