/**
 * Converts Clanky `PromptInput` into Grok ACP `ContentBlock[]` and interjection payloads.
 */

import type { PromptInput } from "../types";
import type { GrokContentBlock } from "./protocol";

export function toGrokContentBlocks(prompt: PromptInput): GrokContentBlock[] {
  const blocks: GrokContentBlock[] = [];
  for (const part of prompt.parts) {
    if (part.type === "text") {
      if (part.text.length > 0) {
        blocks.push({ type: "text", text: part.text });
      }
    } else if (part.type === "image") {
      blocks.push({
        type: "image",
        data: part.data,
        mimeType: part.mimeType,
      });
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" });
  }
  return blocks;
}

export function toGrokInterjection(prompt: PromptInput): {
  text: string;
  content?: GrokContentBlock[];
} {
  const blocks = toGrokContentBlocks(prompt);
  const textParts = blocks
    .filter((block): block is GrokContentBlock & { text: string } => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text);
  const hasImages = blocks.some((block) => block.type === "image");
  return {
    text: textParts.join("\n").trim(),
    ...(hasImages ? { content: blocks } : {}),
  };
}
