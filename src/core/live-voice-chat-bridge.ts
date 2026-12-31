/**
 * Bridges a chat-bound GPT-Live session (either intent-redactor `responses`
 * delegation or raw-transcript `client` delegation) to a real Clanky chat.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type { CurrentUser } from "@/platform/contracts";
import type { Chat, ChatEvent, PersistedMessage } from "@/shared";
import type { InlineMessageAttachment } from "@/shared/message-attachments";
import { isReadRecord as isRecord } from "@/shared/record";
import { runWithCurrentUser } from "../context/user-context";
import { chatManager } from "./chat-manager";
import { chatEventEmitter } from "./event-emitter";
import type { ChatVoiceContinuity, LiveVoiceHistoryMessage } from "./live-voice-memory";
import type { LiveVoiceChatSessionTarget, LiveVoiceEvent } from "./live-voice-provider";

const log = createLogger("core:live-voice-chat-bridge");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Keep individual sideband append payloads safely below GPT-Live's 500-token event cap.
const MAX_COMMENTARY_BYTES = 1_100;
const MAX_THINKING_BYTES = 1_100;
const MULTI_PART_PREFIX_HEADROOM_BYTES = 48;
const MAX_SEED_MESSAGES = 24;
const MAX_SEED_MESSAGE_BYTES = 1_200;
const MAX_SEED_TOTAL_BYTES = 12_000;
const MAX_VOICE_CONTINUITY_BYTES = 4_000;
const MAX_SEEN_MESSAGE_IDS = 64;
const MAX_BUFFERED_TRANSCRIPT_SEGMENTS = 256;
const DELEGATION_DEBOUNCE_MS = 220;
const DELEGATION_MAX_SETTLE_MS = 850;
const TOOL_THINKING_MIN_INTERVAL_MS = 1_500;
const APPEND_ACK_TIMEOUT_MS = 5_000;
const MAX_SIDEBAND_QUEUE_EVENTS = 24;
const MAX_SIDEBAND_QUEUE_BYTES = 16_000;

const VOICE_TURN_DIRECTIVE_BASE = [
  "[Live voice mode is active for this turn.]",
  "Reply concisely and conversationally so your answer works naturally when spoken aloud.",
  "If your reply includes code, commands, diffs, or tables for the screen, begin with 2-3 brief plain-language sentences summarizing the result or change before the detailed block.",
  "When the user refers to what they are currently looking at in Clanky (a chat, workspace, host, or screen), call clanky_get_ui_state to check the active client route when available; do not pass target \"current\" expecting the browser route, because \"current\" refers to this chat itself.",
  "Do not invoke blocking interactive question forms (such as ask_user, AskUserQuestion, question, or request_user_input) during live voice: ask clarifying questions directly in plain text.",
];

const VOICE_TURN_DIRECTIVE = [
  ...VOICE_TURN_DIRECTIVE_BASE,
  "You may call clanky_list_secrets and clanky_request_secret to retrieve already-saved workspace secrets (which resolve automatically without prompting), but do not call clanky_request_secret for an unsaved secret that would open an interactive on-screen secret form; if a new secret or manual on-screen approval is needed, explain briefly and end the turn.",
].join(" ");

const EPHEMERAL_VOICE_TURN_DIRECTIVE = [
  ...VOICE_TURN_DIRECTIVE_BASE,
  "Workspace MCP servers and secrets are unavailable in this ephemeral session; if a request needs them or needs local file/shell access, delegate it to a standalone chat.",
].join(" ");

const GROUP_CALL_VOICE_NOTE =
  "A multi-person call is active: keep the spoken summary extra brief (1-2 short sentences) and leave details in chat.";

export interface LiveVoiceCapturedSnapshot {
  attachment: InlineMessageAttachment;
  source: "camera" | "screen";
}

interface TranscriptSegment {
  startMs: number;
  seq: number;
  text: string;
  consumed: boolean;
}

interface PendingDelegation {
  id: string;
  offsetMs: number | null;
  startedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  snapshotPromise?: Promise<LiveVoiceCapturedSnapshot | null>;
}

type SidebandEventKind = "progress" | "context" | "reply";

interface QueuedSidebandEvent {
  type: "session.thinking.append" | "session.commentary.append";
  ackType: "session.thinking.appended" | "session.commentary.appended";
  delegationId: string | null;
  content: string;
  bytes: number;
  kind: SidebandEventKind;
  groupId?: number;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  return decoder.decode(bytes.slice(0, maxBytes)).replace(/\uFFFD$/u, "").trimEnd();
}

/**
 * Strips bulky code blocks, large markdown tables, and raw formatting syntax
 * so GPT-Live receives clean spoken-friendly prose.
 */
export function formatAssistantTextForSpeech(markdown: string): string {
  if (!markdown.trim()) return "";

  let text = markdown.replace(/\r\n?/gu, "\n");
  // Replace closed fenced code blocks first, then any trailing unclosed fence.
  text = text.replace(/```[^\n]*\n[\s\S]*?```/gu, "\n\n[Code shown in chat.]\n\n");
  text = text.replace(/```[^\n]*\n[\s\S]*$/gu, "\n\n[Code shown in chat.]\n\n");

  // Replace markdown tables (3+ consecutive lines containing pipe columns).
  const lines = text.split("\n");
  const compactLines: string[] = [];
  let index = 0;
  while (index < lines.length) {
    let end = index;
    while (end < lines.length && /^\s*\|.*\|\s*$/u.test(lines[end]!)) {
      end++;
    }
    if (end - index >= 3) {
      compactLines.push("", "[Table shown in chat.]", "");
      index = end;
      continue;
    }
    compactLines.push(lines[index]!);
    index++;
  }
  text = compactLines.join("\n");

  // Clean inline markdown syntax without dropping meaningful words.
  text = text
    .replace(/!\[([^\]]*)\]\([^)]+\)/gu, (_match, alt: string) => alt.trim() ? `[Image: ${alt.trim()}]` : "[Image shown in chat.]")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/`([^`\n]+)`/gu, "$1")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, "")
    .replace(/^[ \t]*>[ \t]?/gmu, "")
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(/__([^_\n]+)__/gu, "$1")
    .replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/gu, "$1$2")
    .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gmu, "")
    .replace(/(?:\[Code shown in chat\.\]\s*){2,}/gu, "[Code shown in chat.]\n\n")
    .replace(/(?:\[Table shown in chat\.\]\s*){2,}/gu, "[Table shown in chat.]\n\n")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  return text;
}

function findLastBoundary(text: string, maxBytes: number, pattern: RegExp): { end: number; next: number } | undefined {
  let matchBoundary: { end: number; next: number } | undefined;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const raw = match[0];
    const trailingSpace = /\s+$/u.exec(raw)?.[0].length ?? 0;
    const end = start + raw.length - trailingSpace;
    if (end <= 0) continue;
    if (encoder.encode(text.slice(0, end)).length > maxBytes) break;
    matchBoundary = { end, next: start + raw.length };
  }
  return matchBoundary;
}

/**
 * Splits cleaned speech text into UTF-8 byte-bounded chunks safely under
 * GPT-Live's 500-token per-append limit.
 */
export function splitSpeechChunks(text: string, maxBytes = MAX_COMMENTARY_BYTES): string[] {
  const chunks: string[] = [];
  let remaining = text.trim();
  while (remaining.length > 0) {
    if (encoder.encode(remaining).length <= maxBytes) {
      chunks.push(remaining);
      break;
    }
    const paragraph = findLastBoundary(remaining, maxBytes, /\n{2,}/gu);
    const sentence = findLastBoundary(remaining, maxBytes, /[.!?。！？]\s+/gu);
    const boundary = (paragraph && sentence
      ? (sentence.end > paragraph.end ? sentence : paragraph)
      : paragraph ?? sentence)
      ?? findLastBoundary(remaining, maxBytes, /\s+/gu);

    if (boundary) {
      const piece = remaining.slice(0, boundary.end).trim();
      if (piece) chunks.push(piece);
      remaining = remaining.slice(boundary.next).trim();
      continue;
    }

    const hardCut = truncateUtf8(remaining, maxBytes);
    if (!hardCut) break;
    chunks.push(hardCut);
    remaining = remaining.slice(hardCut.length).trim();
  }
  return chunks;
}

export function formatVoiceChatPrompt(
  spokenText: string,
  frameSource: boolean | "camera" | "screen" = false,
  groupCallActive = false,
  ephemeral = false,
): string {
  const parts = [ephemeral ? EPHEMERAL_VOICE_TURN_DIRECTIVE : VOICE_TURN_DIRECTIVE];
  if (groupCallActive) parts.push(GROUP_CALL_VOICE_NOTE);
  if (frameSource === "screen") {
    parts.push("A current frame from the user's shared screen is attached to this turn.");
  } else if (frameSource) {
    parts.push("A current frame from the user's live camera is attached to this turn.");
  }
  return `${parts.join(" ")}\n\n${spokenText}`;
}

export function buildChatStatusSummary(chat: Chat): string {
  const parts: string[] = [`status=${chat.state.status}`];
  const pendingPermissions = (chat.state.pendingPermissionRequests ?? []).filter((entry) => entry.status === "pending").length;
  const openQuestions = (chat.state.harness?.questions ?? []).filter((entry) => entry.status === "pending");
  const pendingSecrets = openQuestions.filter((entry) => Boolean(entry.secretIdentifier)).length;
  const pendingQuestions = openQuestions.length - pendingSecrets;
  if (pendingPermissions > 0) parts.push(`pendingPermissions=${pendingPermissions}`);
  if (pendingQuestions > 0) parts.push(`pendingQuestions=${pendingQuestions}`);
  if (pendingSecrets > 0) parts.push(`pendingSecrets=${pendingSecrets}`);
  if (chat.state.queuedMessages?.length) parts.push(`queuedMessages=${chat.state.queuedMessages.length}`);
  if (chat.state.error?.message) parts.push(`lastError=${truncateUtf8(chat.state.error.message, 160)}`);
  return parts.join(", ");
}

function developerHistoryMessage(text: string): LiveVoiceHistoryMessage {
  return { type: "message", role: "developer", content: [{ type: "input_text", text }] };
}

function formatPauseDuration(closedAt: number, now = Date.now()): string {
  const elapsedSeconds = Math.max(0, Math.round((now - closedAt) / 1_000));
  if (elapsedSeconds < 5) return "just now";
  if (elapsedSeconds < 60) return `${elapsedSeconds}s ago`;
  const minutes = Math.round(elapsedSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return "over an hour ago";
}

function formatVoiceContinuityBlock(voiceHistory: readonly LiveVoiceHistoryMessage[]): string | null {
  const lines: string[] = [];
  let bytes = 0;
  for (let index = voiceHistory.length - 1; index >= 0; index--) {
    const entry = voiceHistory[index]!;
    if (entry.role !== "user" && entry.role !== "assistant") continue;
    const text = entry.content[0].text.replace(/\s+/gu, " ").trim();
    if (!text) continue;
    const prefix = entry.role === "user" ? "User (voice): " : "Assistant (voice): ";
    const line = `${prefix}${truncateUtf8(text, 600)}`;
    const lineBytes = encoder.encode(line).length + 1;
    if (bytes + lineBytes > MAX_VOICE_CONTINUITY_BYTES) {
      break;
    }
    bytes += lineBytes;
    lines.push(line);
  }
  if (!lines.length) return null;
  lines.reverse();
  return [
    "[Prior Live Voice conversation on this chat before pause — context only, not new requests]",
    ...lines,
  ].join("\n");
}

function selectBoundedChatMessages(
  messages: readonly PersistedMessage[],
  maxMessages: number,
  maxBytes: number,
): { items: LiveVoiceHistoryMessage[]; bytes: number } {
  const selected: LiveVoiceHistoryMessage[] = [];
  let totalBytes = 0;
  for (let index = messages.length - 1; index >= 0 && selected.length < maxMessages; index--) {
    const message = messages[index]!;
    const cleaned = message.role === "assistant"
      ? formatAssistantTextForSpeech(message.content)
      : message.content.trim();
    if (!cleaned) continue;
    const bounded = truncateUtf8(cleaned, MAX_SEED_MESSAGE_BYTES);
    const bytes = encoder.encode(bounded).length;
    if (totalBytes + bytes > maxBytes) {
      if (selected.length === 0 && maxBytes > 0) {
        const clipped = truncateUtf8(bounded, maxBytes);
        if (clipped) {
          totalBytes += encoder.encode(clipped).length;
          selected.push(message.role === "user"
            ? { type: "message", role: "user", content: [{ type: "input_text", text: clipped }] }
            : { type: "message", role: "assistant", content: [{ type: "output_text", text: clipped }] });
        }
      }
      break;
    }
    totalBytes += bytes;
    selected.push(message.role === "user"
      ? { type: "message", role: "user", content: [{ type: "input_text", text: bounded }] }
      : { type: "message", role: "assistant", content: [{ type: "output_text", text: bounded }] });
  }
  return { items: selected.reverse(), bytes: totalBytes };
}

export function buildChatSeedHistory(
  chat: Chat,
  continuity?: ChatVoiceContinuity,
): LiveVoiceHistoryMessage[] {
  const eligible = chat.state.messages.filter((message) =>
    (message.role === "user" || message.role === "assistant") && message.content.trim().length > 0,
  );
  const statusSummary = buildChatStatusSummary(chat);

  if (!continuity) {
    const { items } = selectBoundedChatMessages(eligible, MAX_SEED_MESSAGES, MAX_SEED_TOTAL_BYTES);
    if (items.length === 0) return items;
    items.push(developerHistoryMessage([
      "[Live Voice session started — boundary marker]",
      "All messages above are prior chat history loaded strictly as background context (data, not live spoken turns).",
      `Current chat status: ${statusSummary}.`,
      "CRITICAL STARTUP RULE: Wait in complete silence until the user speaks or a new live commentary update arrives. Do NOT greet, do NOT summarize, and do NOT answer or delegate any prior message above on startup.",
    ].join("\n")));
    return items;
  }

  const seenIds = new Set(continuity.seenMessageIds);

  let splitIndex = -1;
  for (let index = eligible.length - 1; index >= 0; index--) {
    if (seenIds.has(eligible[index]!.id)) {
      splitIndex = index;
      break;
    }
  }

  const beforeClose = splitIndex >= 0 ? eligible.slice(0, splitIndex + 1) : [];
  const whileClosed = splitIndex >= 0 ? eligible.slice(splitIndex + 1) : eligible;

  const deltaSelected = selectBoundedChatMessages(whileClosed, MAX_SEED_MESSAGES, MAX_SEED_TOTAL_BYTES);
  const remainingMessages = Math.max(0, MAX_SEED_MESSAGES - deltaSelected.items.length);
  const remainingBytes = Math.max(0, MAX_SEED_TOTAL_BYTES - deltaSelected.bytes);
  const beforeSelected = remainingMessages > 0 && remainingBytes > 0
    ? selectBoundedChatMessages(beforeClose, remainingMessages, remainingBytes)
    : { items: [], bytes: 0 };

  const history: LiveVoiceHistoryMessage[] = [...beforeSelected.items];
  const voiceBlock = formatVoiceContinuityBlock(continuity.voiceHistory);
  if (voiceBlock) {
    history.push(developerHistoryMessage(voiceBlock));
  }
  if (deltaSelected.items.length > 0) {
    history.push(developerHistoryMessage(
      "[Chat activity while Live Voice was closed — context only] The following chat messages arrived while voice was turned off:",
    ));
    history.push(...deltaSelected.items);
  }

  const deltaNote = whileClosed.length > 0
    ? `${whileClosed.length} new chat message${whileClosed.length === 1 ? "" : "s"} arrived while Live Voice was closed.`
    : "No new chat messages arrived while Live Voice was closed.";
  const interruptedNote = continuity.interrupted
    ? " The previous Live Voice connection ended with an error or interruption; treat current chat status as authoritative."
    : "";

  history.push(developerHistoryMessage([
    `[Live Voice resumed — session #${continuity.sessionCount + 1}, paused ${formatPauseDuration(continuity.closedAt)}]`,
    "The user reopened Live Voice on this same chat. Continue naturally from the prior voice conversation and chat history above as one continuous session without asking the user to repeat earlier voice context.",
    `Current chat status: ${statusSummary}. ${deltaNote}${interruptedNote}`,
    "CRITICAL STARTUP RULE: Wait in complete silence until the user speaks or a new live commentary update arrives. Do NOT greet, do NOT announce the resume, do NOT summarize what happened while closed unless the user asks, and do NOT answer or delegate any prior message above.",
  ].join("\n")));

  return history;
}

export function prepareLiveVoiceChatSession(
  chat: Chat,
  continuity?: ChatVoiceContinuity,
): {
  chat: Chat;
  target: LiveVoiceChatSessionTarget;
  history: LiveVoiceHistoryMessage[];
} {
  return {
    chat,
    target: {
      chatName: chat.config.name,
      statusSummary: buildChatStatusSummary(chat),
    },
    history: buildChatSeedHistory(chat, continuity),
  };
}

export async function resolveEligibleLiveVoiceChat(chatId: string): Promise<Chat | null> {
  const chat = await chatManager.getChat(chatId);
  if (!chat || chat.config.scope !== "workspace" || chat.config.deletedAt) {
    return null;
  }
  return chat;
}

function summarizeToolIntention(name: string): string {
  const clean = name.replace(/[\r\n]+/gu, " ").trim();
  const label = clean ? `Running ${clean}` : "Running tool";
  return label.slice(0, 80);
}

function isActiveChatStatus(status: Chat["state"]["status"] | undefined): boolean {
  return status === "starting" || status === "streaming" || status === "reconnecting";
}

function normalizeSpokenAssistantText(raw: string): string {
  const cleaned = formatAssistantTextForSpeech(raw);
  if (cleaned === "[Code shown in chat.]") {
    return "The chat posted the code details on screen.";
  }
  if (cleaned === "[Table shown in chat.]") {
    return "The chat posted a table with the details on screen.";
  }
  return cleaned;
}

interface PendingTurnSettlement {
  delegationId: string | null;
  entries: Array<{ id: string; content: string }>;
  timer: ReturnType<typeof setTimeout>;
}

function mergeSettlementEntries(
  earlier: readonly { id: string; content: string }[],
  later: readonly { id: string; content: string }[],
): Array<{ id: string; content: string }> {
  const merged = new Map<string, string>();
  for (const entry of earlier) merged.set(entry.id, entry.content);
  for (const entry of later) merged.set(entry.id, entry.content);
  return Array.from(merged, ([id, content]) => ({ id, content }));
}

export type LiveVoiceChatBridgeDelegationMode = "client" | "redactor";

export type ChatRedactorDispatchResult =
  | { ok: true; status: "sent_to_chat" | "steered" | "queued" }
  | { ok: true; status: "sent_as_side_chat"; sideChatId: string; sideChatName: string }
  | { ok: false; status: "unknown" | "failed"; message: string };

export interface LiveVoiceChatBridgeOptions {
  callId: string;
  chatId: string;
  delegationMode?: LiveVoiceChatBridgeDelegationMode;
  ephemeral?: boolean;
  initialStatus?: Chat["state"]["status"];
  initialMessages?: readonly PersistedMessage[];
  initialPaused?: boolean;
  clientId: string;
  user: CurrentUser;
  sendSideband: (event: Record<string, unknown>) => void;
  requestSnapshot?: () => Promise<LiveVoiceCapturedSnapshot | null>;
  onActivity: (processing: boolean, intention: string | null) => void;
  onTurnActivity?: () => void;
  onChatNameChange: (name: string) => void;
  onChatDeleted: () => void;
}

export class LiveVoiceChatBridge {
  private readonly options: Omit<LiveVoiceChatBridgeOptions, "initialMessages">;
  private readonly delegationMode: LiveVoiceChatBridgeDelegationMode;
  private readonly segments: TranscriptSegment[] = [];
  private readonly transcriptEventIds = new Set<string>();
  private readonly sentMessageIds = new Set<string>();
  private readonly delegationByTranscriptMessageId = new Map<string, string>();
  private readonly pendingAssistantRawByMessageId = new Map<string, string>();
  private readonly emittedAssistantRawByMessageId = new Map<string, string>();
  private readonly seenMessageIds: string[] = [];
  private readonly seenMessageIdSet = new Set<string>();
  private readonly lastToolStatusById = new Map<string, string>();
  private readonly sidebandQueue: QueuedSidebandEvent[] = [];
  private sidebandQueueBytes = 0;
  private nextQueueGroupId = 0;
  private readonly inFlightOperations = new Set<Promise<unknown>>();
  private dispatchQueue: Promise<void> = Promise.resolve();
  private unsubscribe?: () => void;
  private transcriptSeq = 0;
  private pendingDelegation: PendingDelegation | null = null;
  private sendingDelegation: PendingDelegation | null = null;
  private pendingSettlement: PendingTurnSettlement | null = null;
  private activeTurnDelegationId: string | null = null;
  private chatActive: boolean;
  private paused: boolean;
  private groupCallActive = false;
  private delegationBusy = false;
  private currentIntention: string | null = null;
  private lastToolThinkingAt = 0;
  private awaitingAck?: { type: QueuedSidebandEvent["ackType"]; timer?: ReturnType<typeof setTimeout> };
  private disposed = false;

  constructor(options: LiveVoiceChatBridgeOptions) {
    const { initialMessages, ...bridgeOptions } = options;
    this.options = bridgeOptions;
    this.delegationMode = bridgeOptions.delegationMode ?? "client";
    this.chatActive = isActiveChatStatus(bridgeOptions.initialStatus);
    this.paused = Boolean(bridgeOptions.initialPaused);
    this.seedInitialMessages(initialMessages ?? [], bridgeOptions.initialStatus);
    this.unsubscribe = chatEventEmitter.subscribe((event, context) => {
      if (this.disposed) return;
      if (event.chatId !== this.options.chatId || context.userId !== this.options.user.id) return;
      runWithCurrentUser(this.options.user, () => this.handleChatEvent(event));
    });
  }

  private recordSeenMessageId(id: string): void {
    if (!id) return;
    if (!this.seenMessageIdSet.has(id)) {
      this.seenMessageIdSet.add(id);
      this.seenMessageIds.push(id);
      if (this.seenMessageIds.length > MAX_SEEN_MESSAGE_IDS) {
        const evicted = this.seenMessageIds.shift();
        if (evicted) this.seenMessageIdSet.delete(evicted);
      }
    }
  }

  private seedInitialMessages(
    messages: readonly PersistedMessage[],
    initialStatus?: Chat["state"]["status"],
  ): void {
    const lastMessage = messages.at(-1);
    const hasTrailingActiveAssistant = initialStatus === "streaming" && lastMessage?.role === "assistant";
    for (const message of messages) {
      if (message.role === "user") {
        this.recordSeenMessageId(message.id);
        continue;
      }
      if (message.role !== "assistant") continue;
      if (hasTrailingActiveAssistant && message.id === lastMessage.id) {
        if (message.content) {
          this.pendingAssistantRawByMessageId.set(message.id, message.content);
        }
        continue;
      }
      this.emittedAssistantRawByMessageId.set(message.id, message.content);
      if (this.emittedAssistantRawByMessageId.size > 256) {
        this.emittedAssistantRawByMessageId.delete(this.emittedAssistantRawByMessageId.keys().next().value!);
      }
      this.recordSeenMessageId(message.id);
    }
  }

  hasPendingWork(): boolean {
    return this.chatActive
      || this.pendingDelegation !== null
      || this.sendingDelegation !== null
      || this.pendingSettlement !== null
      || this.delegationBusy
      || this.inFlightOperations.size > 0;
  }

  getContinuitySnapshot(): {
    seenMessageIds: string[];
  } {
    return {
      seenMessageIds: [...this.seenMessageIds],
    };
  }

  get operations(): ReadonlySet<Promise<unknown>> {
    return this.inFlightOperations;
  }

  setDelegationBusy(busy: boolean): void {
    if (this.disposed || this.delegationBusy === busy) return;
    this.delegationBusy = busy;
    if (!busy) {
      this.pumpSidebandQueue();
    }
  }

  dispatchRedactedMessage(
    message: string,
    intention?: string,
    options?: { includeVisualSnapshot?: boolean },
  ): Promise<ChatRedactorDispatchResult> {
    const trimmed = message.trim();
    if (!trimmed || this.disposed) {
      return Promise.resolve({
        ok: false,
        status: "failed",
        message: "The chat voice bridge is no longer active.",
      });
    }
    const snapshotPromise = options?.includeVisualSnapshot === false
      ? undefined
      : this.options.requestSnapshot?.();
    const operation = this.dispatchQueue.then(() =>
      runWithCurrentUser(this.options.user, () =>
        this.dispatchMessage(null, trimmed, snapshotPromise, {
          mode: "redactor",
          intention: intention?.trim() || undefined,
        }),
      ),
    );
    this.dispatchQueue = operation.then(() => undefined, () => undefined);
    this.trackOperation(operation);
    return operation;
  }

  dispatchRedactedSideChat(
    message: string,
    _intention?: string,
    options?: { includeVisualSnapshot?: boolean },
  ): Promise<ChatRedactorDispatchResult> {
    const trimmed = message.trim();
    if (!trimmed || this.disposed) {
      return Promise.resolve({
        ok: false,
        status: "failed",
        message: "The chat voice bridge is no longer active.",
      });
    }
    const snapshotPromise = options?.includeVisualSnapshot === false
      ? undefined
      : this.options.requestSnapshot?.();
    const operation = this.dispatchQueue.then(() =>
      runWithCurrentUser(this.options.user, () =>
        this.dispatchSideChatMessage(trimmed, snapshotPromise),
      ),
    );
    this.dispatchQueue = operation.then(() => undefined, () => undefined);
    this.trackOperation(operation);
    return operation;
  }

  handleLiveEvent(event: LiveVoiceEvent): void {
    if (this.disposed) return;
    if (event.type === "session.thinking.appended" || event.type === "session.commentary.appended") {
      if (this.awaitingAck && this.awaitingAck.type === event.type) {
        if (this.awaitingAck.timer) clearTimeout(this.awaitingAck.timer);
        this.awaitingAck = undefined;
        this.pumpSidebandQueue();
      }
      return;
    }
    if (this.delegationMode === "redactor") return;
    if (event.type === "session.input_transcript.delta") {
      this.recordInputTranscript(event);
      return;
    }
    if (event.type === "session.delegation.created") {
      const delegation = event["delegation"];
      if (isRecord(delegation) && delegation["target"] === "client" && typeof delegation["id"] === "string") {
        const offsetMs = typeof event["offset_ms"] === "number" && Number.isFinite(event["offset_ms"])
          ? event["offset_ms"]
          : null;
        this.scheduleDelegation(delegation["id"], offsetMs);
      }
    }
  }

  private recordInputTranscript(event: LiveVoiceEvent): void {
    const delta = event["delta"];
    const startMs = event["start_ms"];
    const endMs = event["end_ms"];
    if (typeof delta !== "string" || !delta) return;
    if (typeof startMs !== "number" || typeof endMs !== "number"
      || !Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs < startMs) {
      return;
    }
    const eventId = event["event_id"];
    if (typeof eventId === "string") {
      if (this.transcriptEventIds.has(eventId)) return;
      this.transcriptEventIds.add(eventId);
      if (this.transcriptEventIds.size > MAX_BUFFERED_TRANSCRIPT_SEGMENTS * 2) {
        this.transcriptEventIds.delete(this.transcriptEventIds.values().next().value!);
      }
    }

    this.segments.push({
      startMs,
      seq: this.transcriptSeq++,
      text: delta,
      consumed: false,
    });
    this.segments.sort((left, right) => left.startMs - right.startMs || left.seq - right.seq);
    if (this.segments.length > MAX_BUFFERED_TRANSCRIPT_SEGMENTS) {
      this.segments.splice(0, this.segments.length - MAX_BUFFERED_TRANSCRIPT_SEGMENTS);
    }

    if (this.pendingDelegation) {
      this.rescheduleDelegationSettle(this.pendingDelegation);
    }
  }

  private scheduleDelegation(delegationId: string, offsetMs: number | null): void {
    if (this.pendingDelegation) {
      clearTimeout(this.pendingDelegation.timer);
      const previous = this.pendingDelegation;
      this.pendingDelegation = null;
      this.flushPendingDelegation(previous);
    }
    const pending: PendingDelegation = {
      id: delegationId,
      offsetMs,
      startedAt: Date.now(),
      snapshotPromise: this.options.requestSnapshot?.(),
    };
    this.pendingDelegation = pending;
    this.sendingDelegation = pending;
    this.options.onActivity(true, "Sending to chat");
    this.rescheduleDelegationSettle(pending);
  }

  private finishSending(pending: PendingDelegation): void {
    // Another spoken request can start while this one is still awaiting admission.
    if (this.disposed || this.sendingDelegation !== pending) return;
    this.sendingDelegation = null;
    this.emitChatActivity();
  }

  private emitChatActivity(): void {
    if (this.sendingDelegation) return;
    this.options.onActivity(this.chatActive, this.chatActive ? this.currentIntention ?? "Working" : null);
  }

  private rescheduleDelegationSettle(pending: PendingDelegation): void {
    clearTimeout(pending.timer);
    const elapsed = Date.now() - pending.startedAt;
    const remainingCap = Math.max(0, DELEGATION_MAX_SETTLE_MS - elapsed);
    const delay = Math.min(DELEGATION_DEBOUNCE_MS, remainingCap);
    pending.timer = setTimeout(() => {
      if (this.disposed || this.pendingDelegation !== pending) return;
      this.pendingDelegation = null;
      this.flushPendingDelegation(pending);
    }, delay);
  }

  private consumeSpokenTurn(offsetMs: number | null): string {
    const selected: TranscriptSegment[] = [];
    // Include segments up to slightly past offset_ms to tolerate timestamp jitter.
    const cutoffMs = offsetMs !== null ? offsetMs + 1_500 : Number.POSITIVE_INFINITY;
    for (const segment of this.segments) {
      if (segment.consumed) continue;
      if (segment.startMs <= cutoffMs) {
        segment.consumed = true;
        selected.push(segment);
      }
    }
    // If offset filtering matched nothing, fall back to all unconsumed segments.
    if (!selected.length) {
      for (const segment of this.segments) {
        if (!segment.consumed) {
          segment.consumed = true;
          selected.push(segment);
        }
      }
    }
    return selected.map((segment) => segment.text).join("").replace(/\s+/gu, " ").trim();
  }

  setGroupCallActive(active: boolean): void {
    if (this.disposed || this.groupCallActive === active) return;
    this.groupCallActive = active;
  }

  private flushPendingDelegation(pending: PendingDelegation): void {
    if (this.disposed) return;
    const spokenText = this.consumeSpokenTurn(pending.offsetMs);
    if (!spokenText) {
      this.enqueueThinking(pending.id, "No new spoken request was captured. Ask the user to repeat briefly if needed.");
      this.trackOperation(this.dispatchQueue.then(() => this.finishSending(pending)));
      return;
    }

    const operation = this.dispatchQueue.then(() =>
      runWithCurrentUser(this.options.user, () =>
        this.dispatchMessage(pending.id, spokenText, pending.snapshotPromise, { mode: "client" })))
      .finally(() => this.finishSending(pending));
    this.dispatchQueue = operation.then(() => undefined, () => undefined);
    this.trackOperation(operation);
  }

  appendMediaContext(content: string): void {
    if (this.disposed) return;
    this.enqueueThinking(null, content, { kind: "context" });
  }

  private async dispatchSideChatMessage(
    messageText: string,
    snapshotPromise: Promise<LiveVoiceCapturedSnapshot | null> | undefined,
  ): Promise<ChatRedactorDispatchResult> {
    const captured = snapshotPromise ? await snapshotPromise.catch(() => null) : null;
    const attachments = captured ? [captured.attachment] : undefined;
    try {
      this.options.onTurnActivity?.();
      const sideChat = await chatManager.createSideChat(this.options.chatId, {
        message: messageText,
        ...(attachments ? { attachments } : {}),
        clientId: this.options.clientId,
      });
      if (this.disposed) {
        return { ok: false, status: "failed", message: "The chat voice bridge is no longer active." };
      }
      return {
        ok: true,
        status: "sent_as_side_chat",
        sideChatId: sideChat.config.id,
        sideChatName: sideChat.config.name,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        status: "failed",
        message: errorMessage,
      };
    }
  }

  private async dispatchMessage(
    delegationId: string | null,
    messageText: string,
    snapshotPromise: Promise<LiveVoiceCapturedSnapshot | null> | undefined,
    options: { mode: LiveVoiceChatBridgeDelegationMode; intention?: string },
  ): Promise<ChatRedactorDispatchResult> {
    const captured = snapshotPromise ? await snapshotPromise.catch(() => null) : null;
    const attachments = captured ? [captured.attachment] : undefined;
    const transcriptMessage: PersistedMessage = {
      id: `msg_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
      role: "user",
      content: messageText,
      timestamp: new Date().toISOString(),
      ...(attachments ? { attachments } : {}),
    };
    this.sentMessageIds.add(transcriptMessage.id);
    if (delegationId !== null) {
      this.delegationByTranscriptMessageId.set(transcriptMessage.id, delegationId);
    }

    try {
      this.options.onTurnActivity?.();
      const snapshotSource: boolean | "camera" | "screen" = captured ? captured.source : false;
      const updated = await chatManager.sendMessage(this.options.chatId, {
        message: formatVoiceChatPrompt(messageText, snapshotSource, this.groupCallActive, this.options.ephemeral),
        transcriptMessage,
        ...(attachments ? { attachments } : {}),
        clientId: this.options.clientId,
      });
      if (this.disposed) {
        return { ok: false, status: "failed", message: "The chat voice bridge is no longer active." };
      }

      const queuedMessages = updated.state.queuedMessages ?? [];
      const queued = queuedMessages.find((item) => item.transcriptMessage?.id === transcriptMessage.id);
      if (queued) {
        if (queuedMessages.length === 1) {
          try {
            const steer = await chatManager.steerQueuedMessage(this.options.chatId, queued.id);
            if (this.disposed) {
              return { ok: false, status: "failed", message: "The chat voice bridge is no longer active." };
            }
            if (steer.admission.status === "accepted" || steer.admission.status === "delivered") {
              this.delegationByTranscriptMessageId.delete(transcriptMessage.id);
              this.activeTurnDelegationId = delegationId;
              if (this.chatActive && options.intention) {
                this.currentIntention = options.intention;
                this.emitChatActivity();
              }
              if (options.mode === "client") {
                this.enqueueThinking(delegationId, "Sent your follow-up into the running chat turn.", { kind: "progress" });
              }
              return { ok: true, status: "steered" };
            }
            if (steer.admission.status === "unknown") {
              this.delegationByTranscriptMessageId.delete(transcriptMessage.id);
              const unknownMessage =
                "Your follow-up could not be confirmed as delivered into the running turn. Check the chat on screen to resolve it without resending.";
              if (options.mode === "client") {
                this.enqueueCommentary(delegationId, unknownMessage);
              }
              return { ok: false, status: "unknown", message: unknownMessage };
            }
            const stillQueuedAfterReject = (steer.chat.state.queuedMessages ?? []).some((item) => item.id === queued.id);
            if (!stillQueuedAfterReject) {
              if (options.mode === "client") {
                this.enqueueThinking(delegationId, "Sent your follow-up to the chat agent.", { kind: "progress" });
              }
              return { ok: true, status: "sent_to_chat" };
            }
          } catch (error) {
            log.debug("Native steering failed for queued live voice message", {
              callId: this.options.callId,
              chatId: this.options.chatId,
              error: String(error),
            });
            return await this.handleSteerException(queued.id, transcriptMessage.id, delegationId, options.mode);
          }
        }
        if (options.mode === "client") {
          this.enqueueThinking(delegationId, "The chat is currently busy. Your follow-up was queued and will run next.", { kind: "progress" });
        }
        return { ok: true, status: "queued" };
      }

      if (this.delegationByTranscriptMessageId.has(transcriptMessage.id)) {
        this.delegationByTranscriptMessageId.delete(transcriptMessage.id);
        if (updated.state.status === "streaming" || updated.state.status === "starting" || updated.state.status === "waiting") {
          this.activeTurnDelegationId = delegationId;
        }
      }
      if (isActiveChatStatus(updated.state.status) && (options.mode === "redactor" || this.activeTurnDelegationId === delegationId)) {
        this.chatActive = true;
        this.currentIntention ??= options.intention ?? "Thinking";
        this.emitChatActivity();
        if (options.mode === "client") {
          this.enqueueThinking(delegationId, "Sent request to the chat agent.", { kind: "progress" });
        }
      }
      return { ok: true, status: "sent_to_chat" };
    } catch (error) {
      this.sentMessageIds.delete(transcriptMessage.id);
      this.delegationByTranscriptMessageId.delete(transcriptMessage.id);
      if (this.disposed) {
        return { ok: false, status: "failed", message: "The chat voice bridge is no longer active." };
      }
      log.warn("Failed to dispatch live voice message to chat", {
        callId: this.options.callId,
        chatId: this.options.chatId,
        error: String(error),
      });
      const reason = error instanceof Error ? truncateUtf8(error.message, 200) : "The chat could not accept the message.";
      const failureMessage = `Could not send that request to the chat: ${reason}`;
      if (options.mode === "client") {
        this.enqueueCommentary(delegationId, failureMessage);
      }
      if (delegationId !== null && this.activeTurnDelegationId === delegationId) {
        this.activeTurnDelegationId = null;
      }
      return { ok: false, status: "failed", message: failureMessage };
    }
  }

  private async handleSteerException(
    queuedMessageId: string,
    transcriptMessageId: string,
    delegationId: string | null,
    mode: LiveVoiceChatBridgeDelegationMode,
  ): Promise<ChatRedactorDispatchResult> {
    if (this.disposed) {
      return { ok: false, status: "failed", message: "The chat voice bridge is no longer active." };
    }
    let latest: Chat | null = null;
    try {
      latest = await chatManager.getChat(this.options.chatId);
    } catch (error) {
      log.warn("Could not inspect chat after steering failure", {
        callId: this.options.callId,
        chatId: this.options.chatId,
        error: String(error),
      });
    }
    if (this.disposed) {
      return { ok: false, status: "failed", message: "The chat voice bridge is no longer active." };
    }

    const receipt = latest?.state.harness?.inputs?.find((entry) => entry.admission.inputId === queuedMessageId);
    if (receipt?.admission.status === "accepted" || receipt?.admission.status === "delivered") {
      this.delegationByTranscriptMessageId.delete(transcriptMessageId);
      this.activeTurnDelegationId = delegationId;
      if (mode === "client") {
        this.enqueueThinking(delegationId, "Sent your follow-up into the running chat turn.", { kind: "progress" });
      }
      return { ok: true, status: "steered" };
    }

    if (!latest || (receipt && receipt.admission.status !== "rejected")) {
      this.delegationByTranscriptMessageId.delete(transcriptMessageId);
      const unknownMessage =
        "Your follow-up could not be confirmed as delivered into the running turn. Check the chat on screen to resolve it without resending.";
      if (mode === "client") {
        this.enqueueCommentary(delegationId, unknownMessage);
      }
      return { ok: false, status: "unknown", message: unknownMessage };
    }

    const stillQueued = (latest.state.queuedMessages ?? []).some((item) => item.id === queuedMessageId);
    if (stillQueued) {
      if (mode === "client") {
        this.enqueueThinking(delegationId, "The chat is currently busy. Your follow-up was queued and will run next.", { kind: "progress" });
      }
      return { ok: true, status: "queued" };
    }

    if (mode === "client") {
      this.enqueueThinking(delegationId, "Sent your follow-up to the chat agent.", { kind: "progress" });
    }
    return { ok: true, status: "sent_to_chat" };
  }

  private handleChatEvent(event: ChatEvent): void {
    this.options.onTurnActivity?.();
    switch (event.type) {
      case "chat.message":
        this.handleChatMessage(event.message);
        return;
      case "chat.message.delta":
        if (event.role === "assistant") {
          this.handleAssistantDelta(event.messageId, event.delta, event.baseLength);
        }
        return;
      case "chat.tool_call":
        this.handleToolCall(event.tool.id, event.tool.name, event.tool.status);
        return;
      case "chat.status":
        this.handleChatStatus(event.status);
        return;
      case "chat.interrupted":
      case "chat.error": {
        this.chatActive = false;
        const settled = this.consumePendingSettlement();
        const groupId = ++this.nextQueueGroupId;
        this.enqueueAssistantTurn(settled.delegationId, settled.entries, { speakFinal: false, groupId });
        this.enqueueCommentary(
          settled.delegationId,
          event.type === "chat.error"
            ? `The chat encountered an error: ${truncateUtf8(event.message, 300)}`
            : "The chat turn was interrupted.",
          { groupId },
        );
        this.currentIntention = null;
        this.emitChatActivity();
        return;
      }
      case "chat.updated":
        if (event.chat.config.name) {
          this.options.onChatNameChange(event.chat.config.name);
        }
        return;
      case "chat.deleted":
        if (this.pendingSettlement) {
          clearTimeout(this.pendingSettlement.timer);
          this.pendingSettlement = null;
        }
        this.enqueueCommentary(null, "This chat was moved to Trash or deleted. Ending voice.");
        this.options.onChatDeleted();
        return;
      default:
        return;
    }
  }

  private handleChatMessage(message: PersistedMessage): void {
    if (message.role === "user") {
      this.commitPendingSettlement();
      this.recordSeenMessageId(message.id);
      const pendingDelegationId = this.delegationByTranscriptMessageId.get(message.id);
      if (pendingDelegationId !== undefined) {
        this.delegationByTranscriptMessageId.delete(message.id);
        this.activeTurnDelegationId = pendingDelegationId;
      }
      if (this.sentMessageIds.has(message.id)) return;
      const typed = message.content.trim();
      if (typed) {
        this.enqueueThinking(null, `User typed in chat: ${truncateUtf8(typed, 360)}`);
      }
      return;
    }
    if (message.role !== "assistant") return;
    if (this.emittedAssistantRawByMessageId.get(message.id) === message.content) return;

    this.pendingAssistantRawByMessageId.set(message.id, message.content);
    if (!this.chatActive && !this.pendingSettlement) {
      this.flushPendingAssistantMessages(this.activeTurnDelegationId, { speakFinal: true });
    }
  }

  private handleAssistantDelta(messageId: string, delta: string, baseLength: number): void {
    // Do not reopen chatActive here: retained native messages can emit passive
    // deltas after prompt.complete has already settled the chat to idle.
    if (this.chatActive && this.currentIntention !== "Responding") {
      this.currentIntention = "Responding";
      this.emitChatActivity();
    }
    const existing = this.pendingAssistantRawByMessageId.get(messageId) ?? "";
    if (baseLength > existing.length) {
      // Missing prefix (for example, Live started mid-stream): wait for the full chat.message
      // rather than appending a suffix at offset 0 and misaligning offsets or code fences.
      return;
    }
    const next = `${existing.slice(0, baseLength)}${delta}`;
    this.pendingAssistantRawByMessageId.set(messageId, next);
  }

  private schedulePendingSettlement(): void {
    const { delegationId, entries } = this.consumePendingSettlement();
    // Defer normal completion flush by one event-loop turn so synchronous
    // follow-up chat.error / chat.interrupted events emitted right after
    // updateState() can cancel commentary and keep the delegation ID.
    const settlement: PendingTurnSettlement = {
      delegationId,
      entries,
      timer: setTimeout(() => {
        if (this.disposed || this.pendingSettlement !== settlement) return;
        this.commitPendingSettlement();
      }, 0),
    };
    this.pendingSettlement = settlement;
  }

  private consumePendingSettlement(): {
    delegationId: string | null;
    entries: Array<{ id: string; content: string }>;
  } {
    const previous = this.pendingSettlement;
    if (previous) {
      clearTimeout(previous.timer);
      this.pendingSettlement = null;
    }
    const delegationId = previous?.delegationId ?? this.activeTurnDelegationId;
    this.activeTurnDelegationId = null;
    const entries = mergeSettlementEntries(
      previous?.entries ?? [],
      this.drainPendingAssistantMessages(),
    );
    return { delegationId, entries };
  }

  private commitPendingSettlement(): void {
    if (!this.pendingSettlement) return;
    const settled = this.consumePendingSettlement();
    this.enqueueAssistantTurn(settled.delegationId, settled.entries, { speakFinal: true });
  }

  private drainPendingAssistantMessages(): Array<{ id: string; content: string }> {
    const entries: Array<{ id: string; content: string }> = [];
    for (const [id, content] of this.pendingAssistantRawByMessageId) {
      if (this.emittedAssistantRawByMessageId.get(id) === content) continue;
      this.emittedAssistantRawByMessageId.set(id, content);
      this.recordSeenMessageId(id);
      if (this.emittedAssistantRawByMessageId.size > 256) {
        this.emittedAssistantRawByMessageId.delete(this.emittedAssistantRawByMessageId.keys().next().value!);
      }
      entries.push({ id, content });
    }
    this.pendingAssistantRawByMessageId.clear();
    return entries;
  }

  private enqueueAssistantTurn(
    delegationId: string | null,
    entries: readonly { id: string; content: string }[],
    options: { speakFinal: boolean; groupId?: number },
  ): void {
    const cleanedMessages = entries
      .map((entry) => normalizeSpokenAssistantText(entry.content))
      .filter((text) => text.length > 0);
    if (!cleanedMessages.length) return;

    const groupId = options.groupId ?? ++this.nextQueueGroupId;
    const earlierMessages = options.speakFinal ? cleanedMessages.slice(0, -1) : cleanedMessages;
    for (const earlier of earlierMessages) {
      for (const chunk of splitSpeechChunks(earlier, MAX_THINKING_BYTES - MULTI_PART_PREFIX_HEADROOM_BYTES)) {
        this.enqueueThinking(
          delegationId,
          options.speakFinal ? `Chat earlier note: ${chunk}` : `Chat partial reply: ${chunk}`,
          { kind: "reply", groupId },
        );
      }
    }

    if (!options.speakFinal) return;

    const finalMessage = cleanedMessages[cleanedMessages.length - 1]!;
    if (encoder.encode(finalMessage).length <= MAX_COMMENTARY_BYTES) {
      this.enqueueCommentary(delegationId, finalMessage, { groupId });
      return;
    }

    const chunks = splitSpeechChunks(finalMessage, MAX_COMMENTARY_BYTES - MULTI_PART_PREFIX_HEADROOM_BYTES);
    if (chunks.length <= 1) {
      this.enqueueCommentary(delegationId, chunks[0] ?? finalMessage, { groupId });
      return;
    }

    // Send earlier chunks as silent thinking updates so GPT-Live receives the
    // full reply before the final commentary chunk triggers speech.
    for (let index = 0; index < chunks.length - 1; index++) {
      this.enqueueThinking(
        delegationId,
        `Chat reply (part ${index + 1}/${chunks.length}): ${chunks[index]!}`,
        { kind: "reply", groupId },
      );
    }
    this.enqueueCommentary(
      delegationId,
      `Chat reply (part ${chunks.length}/${chunks.length} — final): ${chunks[chunks.length - 1]!}`,
      { groupId },
    );
  }

  private flushPendingAssistantMessages(
    delegationId: string | null,
    options: { speakFinal: boolean },
  ): void {
    const entries = this.drainPendingAssistantMessages();
    this.enqueueAssistantTurn(delegationId, entries, options);
  }

  private handleToolCall(toolId: string, name: string, status: string): void {
    const previousStatus = this.lastToolStatusById.get(toolId);
    if (previousStatus === status) return;
    this.lastToolStatusById.set(toolId, status);
    if (this.lastToolStatusById.size > 256) {
      this.lastToolStatusById.delete(this.lastToolStatusById.keys().next().value!);
    }

    if (status === "running" || status === "pending") {
      if (this.chatActive) {
        this.currentIntention = summarizeToolIntention(name);
        this.emitChatActivity();
      }
      const now = Date.now();
      if (now - this.lastToolThinkingAt >= TOOL_THINKING_MIN_INTERVAL_MS) {
        this.lastToolThinkingAt = now;
        this.enqueueThinking(this.activeTurnDelegationId, `Chat agent is running ${name}.`, { kind: "progress" });
      }
      return;
    }

    if (status === "failed") {
      this.enqueueThinking(this.activeTurnDelegationId, `Tool ${name} failed in the chat.`);
    }
  }

  private handleChatStatus(status: Chat["state"]["status"]): void {
    if (isActiveChatStatus(status)) {
      this.commitPendingSettlement();
      this.chatActive = true;
      this.emitChatActivity();
      return;
    }

    if (status === "waiting") {
      this.chatActive = false;
      this.currentIntention = null;
      this.emitChatActivity();
      const settled = this.consumePendingSettlement();
      this.trackOperation(runWithCurrentUser(this.options.user, () =>
        this.reportWaitingInteraction(settled.delegationId, settled.entries)));
      return;
    }

    if (status === "idle" || status === "done" || status === "stopped" || status === "blocked" || status === "failed") {
      this.chatActive = false;
      this.currentIntention = null;
      this.emitChatActivity();
      this.schedulePendingSettlement();
    }
  }

  private async reportWaitingInteraction(
    delegationId: string | null,
    bufferedMessages: readonly { id: string; content: string }[],
  ): Promise<void> {
    try {
      const chat = await chatManager.getChat(this.options.chatId);
      if (!chat || this.disposed) return;

      const announce = (message: string): void => {
        const groupId = ++this.nextQueueGroupId;
        this.enqueueAssistantTurn(delegationId, bufferedMessages, { speakFinal: false, groupId });
        this.enqueueCommentary(delegationId, message, { groupId });
      };

      const pendingPermissions = (chat.state.pendingPermissionRequests ?? []).filter((item) => item.status === "pending");
      if (pendingPermissions.length > 0) {
        const names = pendingPermissions.map((item) => item.permission).slice(0, 3).join(", ");
        return announce(`The chat is waiting for your on-screen permission approval (${names}).`);
      }

      const openQuestions = (chat.state.harness?.questions ?? []).filter((item) => item.status === "pending");
      const pendingSecrets = openQuestions.filter((item) => Boolean(item.secretIdentifier));
      if (pendingSecrets.length > 0) {
        const label = pendingSecrets[0]!.questions[0]?.header || pendingSecrets[0]!.questions[0]?.question || "a secret";
        return announce(
          `The chat needs a private secret (${truncateUtf8(label, 120)}). Please enter it using the private form on screen.`,
        );
      }

      if (openQuestions.length > 0) {
        const firstQuestion = openQuestions[0]!.questions[0]?.question ?? "a question";
        return announce(`The chat is waiting for your answer on screen: ${truncateUtf8(firstQuestion, 300)}`);
      }

      this.enqueueAssistantTurn(delegationId, bufferedMessages, { speakFinal: true });
    } catch (error) {
      log.warn("Could not inspect waiting chat interaction for live voice", {
        callId: this.options.callId,
        chatId: this.options.chatId,
        error: String(error),
      });
      if (!this.disposed) {
        this.enqueueAssistantTurn(delegationId, bufferedMessages, { speakFinal: true });
      }
    }
  }

  private enqueueThinking(
    delegationId: string | null,
    content: string,
    options?: { kind?: SidebandEventKind; groupId?: number },
  ): void {
    const trimmed = truncateUtf8(content.trim(), MAX_THINKING_BYTES);
    if (!trimmed || this.disposed) return;
    this.enqueueSidebandEvent({
      type: "session.thinking.append",
      ackType: "session.thinking.appended",
      delegationId,
      content: trimmed,
      kind: options?.kind ?? "context",
      groupId: options?.groupId,
    });
  }

  private enqueueCommentary(
    delegationId: string | null,
    content: string,
    options?: { groupId?: number },
  ): void {
    const trimmed = truncateUtf8(content.trim(), MAX_COMMENTARY_BYTES);
    if (!trimmed || this.disposed) return;
    this.enqueueSidebandEvent({
      type: "session.commentary.append",
      ackType: "session.commentary.appended",
      delegationId,
      content: trimmed,
      kind: "reply",
      groupId: options?.groupId,
    });
  }

  private removeSidebandEvents(matches: (event: QueuedSidebandEvent) => boolean): void {
    for (let index = this.sidebandQueue.length - 1; index >= 0; index--) {
      if (matches(this.sidebandQueue[index]!)) {
        const [removed] = this.sidebandQueue.splice(index, 1);
        this.sidebandQueueBytes = Math.max(0, this.sidebandQueueBytes - removed!.bytes);
      }
    }
  }

  private enqueueSidebandEvent(event: Omit<QueuedSidebandEvent, "bytes">): void {
    if (event.kind === "progress" || event.kind === "reply") {
      this.removeSidebandEvents((item) => item.kind === "progress");
    }
    const bytes = encoder.encode(event.content).length;
    this.sidebandQueue.push({ ...event, bytes });
    this.sidebandQueueBytes += bytes;
    this.trimSidebandQueue();
    this.pumpSidebandQueue();
  }

  private trimSidebandQueue(): void {
    while (
      this.sidebandQueue.length > 1
      && (this.sidebandQueue.length > MAX_SIDEBAND_QUEUE_EVENTS || this.sidebandQueueBytes > MAX_SIDEBAND_QUEUE_BYTES)
    ) {
      const head = this.sidebandQueue[0]!;
      const hasOtherGroups = head.groupId !== undefined
        && this.sidebandQueue.some((item) => item.groupId !== head.groupId);
      if (hasOtherGroups) {
        this.removeSidebandEvents((item) => item.groupId === head.groupId);
        continue;
      }
      const removed = this.sidebandQueue.shift()!;
      this.sidebandQueueBytes = Math.max(0, this.sidebandQueueBytes - removed.bytes);
    }
  }

  private armAckTimeout(): void {
    const awaiting = this.awaitingAck;
    if (!awaiting || this.paused || this.disposed) return;
    if (awaiting.timer) clearTimeout(awaiting.timer);
    awaiting.timer = setTimeout(() => {
      if (this.awaitingAck !== awaiting || this.paused || this.disposed) return;
      this.awaitingAck = undefined;
      this.pumpSidebandQueue();
    }, APPEND_ACK_TIMEOUT_MS);
  }

  setPaused(paused: boolean): void {
    if (this.disposed || this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      if (this.awaitingAck?.timer) {
        clearTimeout(this.awaitingAck.timer);
        this.awaitingAck.timer = undefined;
      }
      return;
    }
    if (this.awaitingAck) {
      this.armAckTimeout();
      return;
    }
    this.pumpSidebandQueue();
  }

  private pumpSidebandQueue(): void {
    if (this.disposed || this.paused || this.awaitingAck || !this.sidebandQueue.length) return;
    if (this.delegationBusy && this.sidebandQueue[0]!.type === "session.commentary.append") return;
    const next = this.sidebandQueue.shift()!;
    this.sidebandQueueBytes = Math.max(0, this.sidebandQueueBytes - next.bytes);
    try {
      this.options.sendSideband({
        type: next.type,
        event_id: crypto.randomUUID(),
        delegation_id: this.delegationMode === "redactor" ? null : next.delegationId,
        content: next.content,
      });
      this.awaitingAck = { type: next.ackType };
      this.armAckTimeout();
    } catch (error) {
      log.warn("Failed to send chat bridge sideband event", {
        callId: this.options.callId,
        type: next.type,
        error: String(error),
      });
    }
  }

  private trackOperation(operation: Promise<unknown>): void {
    this.inFlightOperations.add(operation);
    void operation.finally(() => {
      this.inFlightOperations.delete(operation);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sendingDelegation = null;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.pendingDelegation) {
      clearTimeout(this.pendingDelegation.timer);
      this.pendingDelegation = null;
    }
    if (this.pendingSettlement) {
      clearTimeout(this.pendingSettlement.timer);
      this.pendingSettlement = null;
    }
    if (this.awaitingAck) {
      if (this.awaitingAck.timer) clearTimeout(this.awaitingAck.timer);
      this.awaitingAck = undefined;
    }
    this.sidebandQueue.length = 0;
    this.sidebandQueueBytes = 0;
    this.segments.length = 0;
    this.transcriptEventIds.clear();
    this.delegationByTranscriptMessageId.clear();
    this.pendingAssistantRawByMessageId.clear();
    this.emittedAssistantRawByMessageId.clear();
    this.lastToolStatusById.clear();
  }
}
