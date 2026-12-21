/**
 * Bounded voice transcript continuity for chat-backed Live sessions, without stored recordings.
 */

import { createLogger } from "@pablozaiden/webapp/server";

const log = createLogger("core:live-voice-memory");
const CHAT_CONTINUITY_MS = 60 * 60_000;
const MAX_CHAT_CONTINUITIES = 128;
const MAX_MESSAGES = 64;
const MAX_CHAT_VOICE_MESSAGES = 24;
// UTF-8 bytes conservatively bound text tokens, leaving room for message framing.
const MAX_TEXT_BYTES = 7_000;
const MAX_CHAT_VOICE_BYTES = 4_000;
const MAX_SEEN_MESSAGE_IDS = 64;
const MAX_FRAGMENTS = 512;
const encoder = new TextEncoder();

export type LiveVoiceHistoryMessage =
  | { type: "message"; role: "developer"; content: [{ type: "input_text"; text: string }] }
  | { type: "message"; role: "user"; content: [{ type: "input_text"; text: string }] }
  | { type: "message"; role: "assistant"; content: [{ type: "output_text"; text: string }] };

export interface ChatVoiceContinuity {
  voiceHistory: LiveVoiceHistoryMessage[];
  closedAt: number;
  sessionCount: number;
  lastSeenMessageId: string | null;
  seenMessageIds: string[];
  lastChatStatus: string;
  interrupted: boolean;
}

interface Fragment {
  role: "developer" | "user" | "assistant";
  text: string;
  at: number;
  sequence: number;
  factual: boolean;
}

function excerpt(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  return bytes.length <= maxBytes ? text : new TextDecoder().decode(bytes.slice(0, maxBytes)).replace(/\uFFFD$/u, "");
}

export class LiveVoiceConversation {
  private readonly fragments: Fragment[] = [];
  private readonly eventIds = new Set<string>();
  private sequence = 0;
  private disposed = false;

  constructor(history: readonly LiveVoiceHistoryMessage[]) {
    for (const message of history) {
      this.fragments.push({
        role: message.role, text: message.content[0].text, at: -1,
        sequence: this.sequence++, factual: true,
      });
    }
  }

  transcript(event: { type: string } & Record<string, unknown>): void {
    if (this.disposed) return;
    const delta = event["delta"], start = event["start_ms"], end = event["end_ms"];
    if (typeof delta !== "string" || typeof start !== "number" || typeof end !== "number"
      || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
      log.warn("Live transcript fragment could not be retained", { type: event.type });
      return;
    }
    const eventId = event["event_id"];
    if (typeof eventId === "string") {
      if (eventId.length > 500) {
        log.warn("Live transcript event identifier exceeds the retention limit");
        return;
      }
      if (this.eventIds.has(eventId)) return;
      this.eventIds.add(eventId);
      if (this.eventIds.size > MAX_FRAGMENTS) this.eventIds.delete(this.eventIds.values().next().value!);
    }
    if (!delta) return;
    this.add({
      role: event.type === "session.input_transcript.delta" ? "user" : "assistant",
      text: excerpt(delta, MAX_TEXT_BYTES), at: start, sequence: this.sequence++, factual: false,
    });
  }

  private add(fragment: Fragment): void {
    if (this.disposed) return;
    this.fragments.push(fragment);
    this.fragments.sort((left, right) => left.at - right.at || left.sequence - right.sequence);
    let bytes = this.fragments.reduce((total, entry) => total + encoder.encode(entry.text).length, 0);
    while (this.fragments.length > MAX_FRAGMENTS || bytes > MAX_TEXT_BYTES) {
      bytes -= encoder.encode(this.fragments.shift()!.text).length;
    }
  }

  takeHistory(): LiveVoiceHistoryMessage[] {
    const messages: LiveVoiceHistoryMessage[] = [];
    let previous: Fragment | undefined;
    for (const fragment of this.fragments) {
      const last = messages.at(-1);
      if (last?.role === fragment.role && previous && !previous.factual && !fragment.factual) {
        last.content[0].text += fragment.text;
      } else if (fragment.role === "developer") {
        messages.push({ type: "message", role: "developer", content: [{ type: "input_text", text: fragment.text }] });
      } else {
        messages.push(fragment.role === "user"
          ? { type: "message", role: "user", content: [{ type: "input_text", text: fragment.text }] }
          : { type: "message", role: "assistant", content: [{ type: "output_text", text: fragment.text }] });
      }
      previous = fragment;
    }
    this.dispose();
    return messages.slice(-MAX_MESSAGES);
  }

  dispose(): void {
    this.disposed = true;
    this.fragments.length = 0;
    this.eventIds.clear();
  }
}

export function boundChatVoiceHistory(history: readonly LiveVoiceHistoryMessage[]): LiveVoiceHistoryMessage[] {
  const selected: LiveVoiceHistoryMessage[] = [];
  let totalBytes = 0;
  for (let index = history.length - 1; index >= 0 && selected.length < MAX_CHAT_VOICE_MESSAGES; index--) {
    const entry = history[index]!;
    if (entry.role !== "user" && entry.role !== "assistant") continue;
    const trimmed = entry.content[0].text.trim();
    if (!trimmed) continue;
    const bounded = excerpt(trimmed, 800);
    const bytes = encoder.encode(bounded).length;
    if (totalBytes + bytes > MAX_CHAT_VOICE_BYTES) {
      if (selected.length === 0) {
        const clipped = excerpt(bounded, MAX_CHAT_VOICE_BYTES);
        if (clipped) {
          selected.push(entry.role === "user"
            ? { type: "message", role: "user", content: [{ type: "input_text", text: clipped }] }
            : { type: "message", role: "assistant", content: [{ type: "output_text", text: clipped }] });
        }
      }
      break;
    }
    totalBytes += bytes;
    selected.push(entry.role === "user"
      ? { type: "message", role: "user", content: [{ type: "input_text", text: bounded }] }
      : { type: "message", role: "assistant", content: [{ type: "output_text", text: bounded }] });
  }
  return selected.reverse();
}

export class LiveVoiceMemory {
  private readonly chatContinuities = new Map<string, { continuity: ChatVoiceContinuity; expiresAt: number }>();

  get hasEntries(): boolean {
    return this.chatContinuities.size > 0;
  }

  private chatKey(userId: string, chatId: string): string {
    return `${userId}\0${chatId}`;
  }

  getChat(userId: string, chatId: string): ChatVoiceContinuity | undefined {
    this.prune();
    const entry = this.chatContinuities.get(this.chatKey(userId, chatId));
    return entry ? structuredClone(entry.continuity) : undefined;
  }

  retainChat(userId: string, chatId: string, continuity: ChatVoiceContinuity): void {
    this.prune();
    const key = this.chatKey(userId, chatId);
    this.chatContinuities.delete(key);
    const bounded: ChatVoiceContinuity = {
      voiceHistory: boundChatVoiceHistory(continuity.voiceHistory),
      closedAt: continuity.closedAt,
      sessionCount: Math.max(1, continuity.sessionCount),
      lastSeenMessageId: continuity.lastSeenMessageId,
      seenMessageIds: continuity.seenMessageIds.slice(-MAX_SEEN_MESSAGE_IDS),
      lastChatStatus: continuity.lastChatStatus,
      interrupted: continuity.interrupted,
    };
    this.chatContinuities.set(key, { continuity: bounded, expiresAt: Date.now() + CHAT_CONTINUITY_MS });
    while (this.chatContinuities.size > MAX_CHAT_CONTINUITIES) {
      this.chatContinuities.delete(this.chatContinuities.keys().next().value!);
      log.warn("Live chat continuity memory is full; the oldest inactive chat context was discarded");
    }
  }

  deleteChat(userId: string, chatId: string): void {
    this.chatContinuities.delete(this.chatKey(userId, chatId));
  }

  prune(): void {
    const now = Date.now();
    for (const [key, entry] of this.chatContinuities) {
      if (entry.expiresAt <= now) this.chatContinuities.delete(key);
    }
  }

  clear(): void {
    this.chatContinuities.clear();
  }
}
