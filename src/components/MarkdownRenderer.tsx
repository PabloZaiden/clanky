import Markdown, { type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { createContext, memo, useContext, useMemo, type ComponentPropsWithoutRef, type ReactNode } from "react";
import type { Components } from "react-markdown";
import { MermaidDiagram } from "./MermaidDiagram";
import { MarkdownCodeBlock } from "./markdown-code-block";
import { extractCodeLanguage } from "./markdown-code-highlight";
import { MarkdownExternalLink } from "./markdown-links";
import { MarkdownTable } from "./markdown-table";
import type { TranscriptFileLinkContext } from "./log-viewer/types";
import {
  renderTranscriptTextNodes,
  resolveMarkdownFileLinkTarget,
  TranscriptInlineCode,
  TranscriptPathLink,
} from "./log-viewer/transcript-file-links";
import { endsWithTrailingGitHubReferenceDigits } from "./log-viewer/github-reference-parser";
import { rehypeStreamingText } from "./log-viewer/streaming-text";

// react-markdown 10 no longer passes the legacy `inline` renderer prop, so
// block code is marked at its <pre> boundary instead.
const MarkdownCodeBlockContext = createContext(false);
const TruncatedMarkdownContext = createContext<string | null>(null);

function isTruncatedCodeBlock(node: ExtraProps["node"], content: string | null): boolean {
  const start = node?.position?.start.offset;
  if (content === null || start === undefined || node?.position?.end.offset !== content.length) {
    return false;
  }
  const opening = content.slice(start).match(/^(`{3,}|~{3,})/)?.[0];
  const lastLine = content.slice(content.lastIndexOf("\n") + 1).trim().replace(/^(?:>\s*)+/, "");
  return !opening || !new RegExp(`^${opening[0]}{${opening.length},}\\s*$`).test(lastLine);
}

function MarkdownPre({
  children,
  node,
  fileLinkContext,
}: ComponentPropsWithoutRef<"pre"> & ExtraProps & { fileLinkContext?: TranscriptFileLinkContext }) {
  const truncatedContent = useContext(TruncatedMarkdownContext);
  const truncated = isTruncatedCodeBlock(node, truncatedContent);
  const code = node?.children.find((child) => child.type === "element" && child.tagName === "code");
  const language = code?.type === "element"
    ? extractCodeLanguage(code.properties["className"])
    : null;
  if (language === "mermaid" && !truncated && code?.type === "element") {
    const source = code.children.map((child) => child.type === "text" ? child.value : "").join("");
    return <MermaidDiagram source={source} />;
  }
  const codeText = code?.type === "element"
    ? code.children.map((child) => child.type === "text" ? child.value : "").join("")
    : null;
  return (
    <MarkdownCodeBlockContext.Provider value={true}>
      <MarkdownCodeBlock
        codeText={codeText}
        language={language}
        truncated={truncated}
        fileLinkContext={fileLinkContext}
      >
        {children}
      </MarkdownCodeBlock>
    </MarkdownCodeBlockContext.Provider>
  );
}

function MarkdownCode({
  children,
  className,
  fileLinkContext,
}: {
  children: ReactNode;
  className?: string;
  fileLinkContext?: TranscriptFileLinkContext;
}) {
  const isCodeBlock = useContext(MarkdownCodeBlockContext);

  if (!isCodeBlock) {
    return (
      <TranscriptInlineCode className={className} fileLinkContext={fileLinkContext}>
        {children}
      </TranscriptInlineCode>
    );
  }

  return (
    <code className={`text-base ${className ?? ""}`.trim()}>
      {renderTranscriptTextNodes(children, fileLinkContext, { enableGitHubReferences: false })}
    </code>
  );
}

export interface MarkdownRendererProps {
  content: string;
  className?: string;
  /** Body typography; code blocks retain their technical output size. */
  textSize?: "technical" | "body";
  /** Whether to apply reduced opacity (for in-progress content) */
  dimmed?: boolean;
  /** Whether to display raw markdown text instead of rendered content */
  rawMode?: boolean;
  /** Optional conversation-aware context for linking inline file paths. */
  fileLinkContext?: TranscriptFileLinkContext;
  revealFrom?: number;
  /** The displayed source ends at a message preview boundary. */
  isTruncated?: boolean;
  /** True while this message is actively receiving streaming chunks. */
  isStreaming?: boolean;
}

/**
 * Renders markdown content as React elements using react-markdown.
 * Supports GitHub Flavored Markdown features including tables, strikethrough,
 * task lists, autolinks, and Mermaid fenced code blocks.
 */
export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  className = "",
  textSize = "technical",
  dimmed = false,
  rawMode = false,
  fileLinkContext,
  revealFrom,
  isTruncated = false,
  isStreaming = false,
}: MarkdownRendererProps) {
  const deferTrailingGitHubReference = isStreaming && endsWithTrailingGitHubReferenceDigits(content);
  const components = useMemo<Components>(() => {
    const proseOptions = {
      enableGitHubReferences: true,
      deferTrailingGitHubReference,
    };
    return {
      a: ({ href, children }) => {
        const target = href && fileLinkContext
          ? resolveMarkdownFileLinkTarget(href, fileLinkContext)
          : null;
        if (target && fileLinkContext) {
          return (
            <TranscriptPathLink
              target={target}
              fileLinkContext={fileLinkContext}
              href={fileLinkContext.getFileHref(target)}
            >
              {children}
            </TranscriptPathLink>
          );
        }
        return (
          <MarkdownExternalLink href={href} deferGitHubReference={deferTrailingGitHubReference}>
            {children}
          </MarkdownExternalLink>
        );
      },
      p: ({ children, className, ...props }) => (
        <p {...props} className={className}>{renderTranscriptTextNodes(children, fileLinkContext, proseOptions)}</p>
      ),
      li: ({ children, className, ...props }) => (
        <li {...props} className={className}>{renderTranscriptTextNodes(children, fileLinkContext, proseOptions)}</li>
      ),
      code: ({ children, className }) => (
        <MarkdownCode className={className} fileLinkContext={fileLinkContext}>{children}</MarkdownCode>
      ),
      pre: (props) => <MarkdownPre {...props} fileLinkContext={fileLinkContext} />,
      table: MarkdownTable,
      th: ({ children, className, ...props }) => (
        <th {...props} className={`markdown-table-cell whitespace-normal break-words ${className ?? ""}`.trim()}>
          {renderTranscriptTextNodes(children, fileLinkContext, proseOptions)}
        </th>
      ),
      td: ({ children, className, ...props }) => (
        <td {...props} className={`markdown-table-cell whitespace-normal break-words ${className ?? ""}`.trim()}>
          {renderTranscriptTextNodes(children, fileLinkContext, proseOptions)}
        </td>
      ),
    };
  }, [fileLinkContext, deferTrailingGitHubReference]);
  if (!content) {
    return null;
  }

  if (rawMode) {
      return (
        <div
          data-dimmed={dimmed ? "true" : "false"}
          className={`markdown-renderer min-w-0 ${dimmed ? "opacity-60" : ""} ${className}`.trim()}
        >
        <pre className={`max-w-full whitespace-pre-wrap break-words font-mono ${textSize === "body" ? "text-lg" : "text-base"} text-gray-900 dark:text-gray-100 [overflow-wrap:anywhere]`}>
          {content}
        </pre>
      </div>
    );
  }

  return (
    <div
      data-dimmed={dimmed ? "true" : "false"}
      className={`markdown-renderer prose ${textSize === "body" ? "prose-lg" : "prose-base"} dark:prose-invert min-w-0 max-w-full break-words [overflow-wrap:anywhere] [&_li]:break-words [&_p]:break-words [&_td]:break-words [&_th]:break-words ${dimmed ? "opacity-60" : ""} ${className}`.trim()}
    >
      <TruncatedMarkdownContext.Provider value={isTruncated ? content : null}>
        <Markdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={revealFrom === undefined ? [] : [[rehypeStreamingText, { content, from: revealFrom }]]}
          components={components}
        >
          {content}
        </Markdown>
      </TruncatedMarkdownContext.Provider>
    </div>
  );
});
