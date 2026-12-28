import { useId, useState } from "react";
import type { TranscriptMessage } from "@/shared";
import { Button } from "../common";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { useStreamingTextReveal } from "./streaming-text";
import { TranscriptTextContent } from "./transcript-file-links";
import type { TranscriptFileLinkContext } from "./types";

const INITIAL_MESSAGE_CHARACTER_LIMIT = 100_000;

function previewMessage(content: string): string {
  let end = INITIAL_MESSAGE_CHARACTER_LIMIT;
  const last = content.charCodeAt(end - 1);
  const next = content.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end--;
  }
  return content.slice(0, end);
}

export function MessageBody({
  message,
  content,
  markdownEnabled,
  revealEnabled,
  isStreaming = false,
  fileLinkContext,
  onBeforeExpand,
}: {
  message: TranscriptMessage;
  content: string;
  markdownEnabled: boolean;
  revealEnabled: boolean;
  isStreaming?: boolean;
  fileLinkContext?: TranscriptFileLinkContext;
  onBeforeExpand: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const isUser = message.role === "user";
  const truncated = !expanded && content.length > INITIAL_MESSAGE_CHARACTER_LIMIT;
  const visibleContent = truncated ? previewMessage(content) : content;
  const reveal = useStreamingTextReveal({
    message,
    content: visibleContent,
    markdown: markdownEnabled,
    enabled: revealEnabled,
  });

  return (
    <div
      ref={reveal.ref}
      className="clanky-message-body"
      data-message-bubble={isUser ? "user" : undefined}
    >
      <div id={contentId}>
        {markdownEnabled ? (
          <MarkdownRenderer
            content={visibleContent}
            textSize="body"
            fileLinkContext={fileLinkContext}
            revealFrom={reveal.from}
            isTruncated={truncated}
            isStreaming={isStreaming}
          />
        ) : (
          <TranscriptTextContent
            content={visibleContent}
            className="whitespace-pre-wrap break-words"
            fileLinkContext={fileLinkContext}
            revealFrom={reveal.from}
            isStreaming={isStreaming}
          />
        )}
      </div>
      {truncated && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--wapp-muted)]">
          <span>{visibleContent.length.toLocaleString()} / {content.length.toLocaleString()} characters</span>
          <Button
            type="button"
            variant="link"
            size="xs"
            aria-controls={contentId}
            aria-expanded={expanded}
            onClick={() => {
              onBeforeExpand();
              setExpanded(true);
            }}
          >
            Show full message
          </Button>
        </div>
      )}
    </div>
  );
}
