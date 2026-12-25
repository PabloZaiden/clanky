import { useRef, type ComponentPropsWithoutRef } from "react";
import { useToast } from "@pablozaiden/webapp/web";
import { Button, CopyPathIcon } from "./common";
import { writeTextToClipboard } from "../utils";

function escapeMarkdownTableText(value: string): string {
  return value.replace(/([\\|`*_~[\]<>])/g, "\\$1");
}

function serializeInlineCode(value: string): string {
  const normalized = value.replace(/\r?\n+/g, " ").replace(/\|/g, "\\|");
  if (!normalized) {
    return "";
  }
  const longestBackticks = Math.max(
    0,
    ...Array.from(normalized.matchAll(/`+/g), (match) => match[0].length),
  );
  const fence = "`".repeat(longestBackticks + 1);
  const needsPadding =
    normalized.startsWith("`")
    || normalized.endsWith("`")
    || (normalized.startsWith(" ") && normalized.endsWith(" ") && /\S/.test(normalized));
  return needsPadding ? `${fence} ${normalized} ${fence}` : `${fence}${normalized}${fence}`;
}

function serializeCellNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return escapeMarkdownTableText((node.textContent ?? "").replace(/\r?\n+/g, " "));
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return "";
  }
  const element = node as HTMLElement;
  const tagName = element.tagName.toUpperCase();
  if (tagName === "BR") {
    return " ";
  }
  if (tagName === "CODE") {
    return serializeInlineCode(element.textContent ?? "");
  }
  return Array.from(element.childNodes).map(serializeCellNode).join("");
}

function formatMarkdownTableCell(cell: HTMLTableCellElement): string {
  const serialized = Array.from(cell.childNodes).map(serializeCellNode).join("");
  return serialized.replace(/\s+/g, " ").trim();
}

function getColumnAlignment(cell: HTMLTableCellElement | undefined): string {
  if (!cell) {
    return "---";
  }
  const align = (cell.style.textAlign || cell.getAttribute("align") || "").trim().toLowerCase();
  if (align === "center") {
    return ":---:";
  }
  if (align === "right") {
    return "---:";
  }
  if (align === "left") {
    return ":---";
  }
  return "---";
}

export function tableElementToMarkdown(table: HTMLTableElement): string {
  const headRows = Array.from(table.tHead?.rows ?? []);
  const bodyRows = Array.from(table.tBodies).flatMap((section) => Array.from(section.rows));
  const footRows = Array.from(table.tFoot?.rows ?? []);

  let headerRow = headRows[0];
  let dataRows: HTMLTableRowElement[] = [
    ...headRows.slice(1),
    ...bodyRows,
    ...footRows,
  ];

  if (!headerRow) {
    const allRows = Array.from(table.rows);
    headerRow = allRows[0];
    dataRows = allRows.slice(1);
  }

  if (!headerRow) {
    return "";
  }

  const headerCells = Array.from(headerRow.cells);
  const bodyMatrix = dataRows.map((row) => Array.from(row.cells).map(formatMarkdownTableCell));
  const columnCount = Math.max(
    headerCells.length,
    ...bodyMatrix.map((row) => row.length),
  );

  if (columnCount === 0) {
    return "";
  }

  const headers = Array.from({ length: columnCount }, (_, index) => {
    const cell = headerCells[index];
    return cell ? formatMarkdownTableCell(cell) : "";
  });

  const separator = Array.from({ length: columnCount }, (_, index) =>
    getColumnAlignment(headerCells[index]),
  );

  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${separator.join(" | ")} |`,
    ...bodyMatrix.map((row) => {
      const padded = Array.from({ length: columnCount }, (_, index) => row[index] ?? "");
      return `| ${padded.join(" | ")} |`;
    }),
  ];

  return lines.join("\n");
}

export function MarkdownTable({
  children,
  className,
  ...props
}: ComponentPropsWithoutRef<"table">) {
  const tableRef = useRef<HTMLTableElement>(null);
  const toast = useToast();

  async function handleCopyTable(): Promise<void> {
    const table = tableRef.current;
    if (!table) {
      return;
    }
    const markdown = tableElementToMarkdown(table);
    if (!markdown) {
      return;
    }
    try {
      await writeTextToClipboard(markdown);
    } catch (error) {
      toast.error(`Failed to copy table to the clipboard: ${String(error)}`);
      return;
    }
    toast.success("Copied table as Markdown");
  }

  return (
    <div className="markdown-table-block my-4 w-fit max-w-full">
      <div className="mb-1 flex items-center justify-end">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="!h-7 !w-7 !min-h-7 !min-w-7 !p-1"
          aria-label="Copy table as Markdown"
          title="Copy table as Markdown"
          onClick={() => void handleCopyTable()}
          icon={<CopyPathIcon />}
        />
      </div>
      <div className="min-w-0 max-w-full overflow-x-auto">
        <table
          ref={tableRef}
          {...props}
          className={`markdown-table min-w-full w-fit max-w-none table-auto ${className ?? ""}`.trim()}
        >
          {children}
        </table>
      </div>
    </div>
  );
}
