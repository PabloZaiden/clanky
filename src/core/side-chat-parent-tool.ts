/**
 * Execution-owned Side chat tool (`clanky_send_to_parent`) and system instructions.
 *
 * Strictly explicit-only: the agent must ONLY invoke `clanky_send_to_parent` when the
 * user explicitly instructs it to send a message or update to the parent chat, and
 * NEVER automatically to report answers, search results, or findings.
 * Messages are always queued into the parent chat (never steered).
 */

import { z } from "zod";
import type { Chat } from "@/shared";
import type { ControlToolDefinition } from "@/contracts/schemas/control";
import type { ControlToolConnection } from "./control-tool-transport";
import { DomainError, isDomainError } from "../domain/domain-error";
import { loadChatMetadata } from "../persistence/chats";
import { formatToolValidationError } from "./control-tool-contracts";

export const SIDE_CHAT_PARENT_TOOL_NAME = "clanky_send_to_parent";

export const SIDE_CHAT_INSTRUCTIONS = [
  "## Side chat",
  "You are in a Side chat forked from a parent conversation. You share the parent chat's working directory, tools, and normal permissions.",
  `You also have the \`${SIDE_CHAT_PARENT_TOOL_NAME}\` tool to queue a message into the parent chat.`,
  `ONLY call \`${SIDE_CHAT_PARENT_TOOL_NAME}\` when the user explicitly asks you to send a message, note, or update to the parent chat.`,
  "NEVER call it automatically to send search results, answers, summaries, or findings.",
  "Messages sent to the parent chat are always queued (even while the parent is streaming) and never steer an active turn.",
].join("\n");

export const SideChatSendToParentInputSchema = z.object({
  message: z.string().trim().min(1).max(30_000).describe(
    "Plain-text or Markdown message to queue into the parent chat. ONLY call this tool when the user explicitly instructs you to send a message to the parent chat; never call it automatically.",
  ),
}).strict();

const { $schema: _schema, ...sendToParentInputJsonSchema } = z.toJSONSchema(
  SideChatSendToParentInputSchema,
  { io: "input" },
);

export const SIDE_CHAT_PARENT_TOOL_DEFINITION: ControlToolDefinition = {
  name: SIDE_CHAT_PARENT_TOOL_NAME,
  description:
    "Queue a message into the parent chat from this Side chat. "
    + "ONLY call this tool when the user explicitly instructs you to send a message or update to the parent chat. "
    + "NEVER call it automatically to report search results, answers, summaries, or findings. "
    + "The message is always queued into the parent chat (even while the parent is streaming) and never steers an active turn.",
  inputSchema: sendToParentInputJsonSchema,
};

export type SideChatParentMessageSender = (
  parentChatId: string,
  message: string,
) => Promise<{ parentChatId: string; parentStatus: string }>;

let registeredSender: SideChatParentMessageSender | null = null;

export function registerSideChatParentMessageSender(sender: SideChatParentMessageSender): void {
  registeredSender = sender;
}

export async function isSideChatId(chatId: string | undefined): Promise<boolean> {
  if (!chatId) return false;
  const chat = await loadChatMetadata(chatId);
  return chat?.config.scope === "side_chat" && Boolean(chat.config.parentChatId);
}

export async function executeSideChatSendToParent(
  sideChatId: string | undefined,
  rawInput: unknown,
): Promise<unknown> {
  if (!sideChatId) {
    throw new DomainError("control_tool_unavailable", "Side chat context is unavailable.");
  }
  const sideChat = await loadChatMetadata(sideChatId);
  if (!sideChat || sideChat.config.scope !== "side_chat" || !sideChat.config.parentChatId) {
    throw new DomainError("control_tool_unavailable", "clanky_send_to_parent is only available inside a Side chat.");
  }
  let parsed: z.infer<typeof SideChatSendToParentInputSchema>;
  try {
    parsed = SideChatSendToParentInputSchema.parse(rawInput);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return {
        ok: false,
        code: "invalid_arguments",
        message: formatToolValidationError(error, SideChatSendToParentInputSchema),
        completion: "not_executed",
      };
    }
    throw error;
  }

  try {
    const sender = registeredSender ?? (async (parentChatId: string, message: string) => {
      const { chatManager } = await import("./chat-manager");
      const updated = await chatManager.enqueueMessageOnly(parentChatId, { message });
      if (!updated) {
        throw new DomainError("chat_not_found", "The parent chat is no longer available.");
      }
      return { parentChatId, parentStatus: updated.state.status };
    });
    const result = await sender(sideChat.config.parentChatId, parsed.message);
    return {
      ok: true,
      queued: true,
      parentChatId: result.parentChatId,
      parentStatus: result.parentStatus,
    };
  } catch (error) {
    if (isDomainError(error)) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        completion: "not_executed",
      };
    }
    throw error;
  }
}

/**
 * Create (or augment) a direct execution-host `ControlToolConnection` so direct-host
 * Side chats also expose `clanky_send_to_parent`.
 */
export function createDirectHostSideChatControlConnection(
  chat: Chat,
  base?: ControlToolConnection,
): ControlToolConnection {
  const sideChatId = chat.config.id;
  return {
    request: async (request, signal) => {
      if (request.operation === "list") {
        const baseList = base ? await base.request(request, signal) : { tools: [] };
        const baseTools = Array.isArray((baseList as { tools?: unknown[] }).tools)
          ? (baseList as { tools: ControlToolDefinition[] }).tools
          : [];
        return {
          ...(baseList as Record<string, unknown>),
          tools: [...baseTools, SIDE_CHAT_PARENT_TOOL_DEFINITION],
        };
      }
      if (request.operation === "call" && request.name === SIDE_CHAT_PARENT_TOOL_NAME) {
        return await executeSideChatSendToParent(sideChatId, request.input);
      }
      if (base) {
        return await base.request(request, signal);
      }
      throw new DomainError("control_tool_unavailable", "This tool is outside the authorized catalog.");
    },
  };
}
