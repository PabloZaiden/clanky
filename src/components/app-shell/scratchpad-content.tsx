import { MarkdownRenderer } from "../MarkdownRenderer";
import "./scratchpad-content.css";

export function ScratchpadContent({ content }: { content: string }) {
  return <MarkdownRenderer content={content} className="clanky-scratchpad" />;
}
