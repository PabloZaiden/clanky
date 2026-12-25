import { useMemo, useState, type ReactNode } from "react";
import { useToast } from "@pablozaiden/webapp/web";
import { Button, CopyPathIcon, WrapTextIcon } from "./common";
import { writeTextToClipboard } from "../utils";
import { highlightMarkdownCode } from "./markdown-code-highlight";

export function MarkdownCodeBlock({
  codeText,
  language,
  truncated,
  children,
}: {
  codeText: string | null;
  language: string | null;
  truncated: boolean;
  children: ReactNode;
}) {
  const toast = useToast();
  const [wrapped, setWrapped] = useState(false);

  const highlighted = useMemo(() => {
    if (codeText === null || truncated) {
      return null;
    }
    return highlightMarkdownCode(codeText, language);
  }, [codeText, language, truncated]);

  const showActions = codeText !== null && !truncated;
  const showHeader = Boolean(language) || showActions;

  async function handleCopyCode(): Promise<void> {
    if (codeText === null) {
      return;
    }
    try {
      await writeTextToClipboard(codeText.trimEnd());
    } catch (error) {
      toast.error(`Failed to copy code to the clipboard: ${String(error)}`);
      return;
    }
    toast.success("Copied code to the clipboard");
  }

  return (
    <div
      className="markdown-code-block my-5 min-w-0 max-w-full overflow-hidden rounded-lg border border-black/[0.08] bg-gray-100/90 dark:border-white/[0.08] dark:bg-neutral-800/95"
      data-code-wrapped={wrapped ? "true" : "false"}
      data-code-language={language ?? undefined}
    >
      {showHeader && (
        <div className="flex items-center justify-between gap-2 border-b border-black/[0.06] bg-black/[0.025] px-3 py-1 dark:border-white/[0.06] dark:bg-white/[0.03]">
          <span className="truncate font-mono text-xs text-[var(--wapp-muted)]">
            {language ?? ""}
          </span>
          {showActions && (
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className={`!h-7 !w-7 !min-h-7 !min-w-7 !p-1 ${wrapped ? "!text-[var(--wapp-primary)] bg-black/[0.06] dark:bg-white/[0.08]" : ""}`}
                aria-label={wrapped ? "Disable line wrapping" : "Wrap long lines"}
                aria-pressed={wrapped}
                title={wrapped ? "Disable line wrapping" : "Wrap long lines"}
                onClick={() => setWrapped((current) => !current)}
                icon={<WrapTextIcon />}
              />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="!h-7 !w-7 !min-h-7 !min-w-7 !p-1"
                aria-label="Copy code block"
                title="Copy code"
                onClick={() => void handleCopyCode()}
                icon={<CopyPathIcon />}
              />
            </div>
          )}
        </div>
      )}
      <pre
        className={`markdown-code-highlight !m-0 !rounded-none !bg-transparent max-w-full px-4 py-3.5 text-base leading-relaxed text-gray-900 dark:text-gray-100 ${
          wrapped
            ? "overflow-x-hidden whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
            : "overflow-x-auto whitespace-pre"
        }`}
      >
        {highlighted ? (
          <code
            className={`hljs language-${highlighted.language} block !bg-transparent !p-0 text-base ${
              wrapped ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere]" : "whitespace-pre"
            }`}
            data-code-highlighted="true"
            dangerouslySetInnerHTML={{ __html: highlighted.html }}
          />
        ) : (
          children
        )}
      </pre>
    </div>
  );
}
