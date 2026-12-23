import { memo } from "react";
import type { DragEvent } from "react";
import type { ContextMenuPosition } from "@pablozaiden/webapp/web";
import type { WorkspaceFileNode } from "@/shared";

interface WorkspaceFileTreeNodesProps {
  path: string;
  depth?: number;
  entriesByDirectory: Record<string, WorkspaceFileNode[]>;
  expandedDirectories: string[];
  currentFilePath?: string;
  selectedNodePath?: string;
  showHiddenFiles: boolean;
  dropTargetDirectory: string | null;
  onDirectoryDragEnter: (event: DragEvent<HTMLDivElement>, path: string) => void;
  onDirectoryDragOver: (event: DragEvent<HTMLDivElement>, path: string) => void;
  onDirectoryDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  onDirectoryDrop: (event: DragEvent<HTMLDivElement>, path: string) => void;
  onToggleDirectory: (path: string) => Promise<void>;
  onOpenFile: (path: string) => Promise<void>;
  onContextMenu: (node: WorkspaceFileNode, position: ContextMenuPosition) => void;
}

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg className={`h-4 w-4 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
    </svg>
  );
}

function EntryIcon({ directory }: { directory: boolean }) {
  return (
    <svg className={`h-4 w-4 shrink-0 ${directory ? "text-(--wapp-primary)" : "text-(--wapp-muted)"}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d={directory
        ? "M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"
        : "M7 3h7l5 5v13a1 1 0 01-1 1H7a1 1 0 01-1-1V4a1 1 0 011-1z"} />
    </svg>
  );
}

function WorkspaceFileTreeNodesComponent(props: WorkspaceFileTreeNodesProps) {
  const {
    path,
    depth = 0,
    entriesByDirectory,
    expandedDirectories,
    currentFilePath,
    selectedNodePath,
    showHiddenFiles,
    dropTargetDirectory,
    onDirectoryDragEnter,
    onDirectoryDragOver,
    onDirectoryDragLeave,
    onDirectoryDrop,
    onToggleDirectory,
    onOpenFile,
    onContextMenu,
  } = props;
  const entries = (entriesByDirectory[path] ?? []).filter((entry) => showHiddenFiles || !entry.name.startsWith("."));

  return entries.map((entry) => {
    const isDirectory = entry.kind === "directory";
    const isExpanded = expandedDirectories.includes(entry.path);
    const isSelected = selectedNodePath === entry.path || (!selectedNodePath && currentFilePath === entry.path);
    const isDropTarget = isDirectory && dropTargetDirectory === entry.path;

    return (
      <div key={entry.path}>
        <div
          className={[
            "flex min-w-full items-center rounded-lg transition",
            isSelected
              ? "bg-(--wapp-action-bg) text-(--wapp-action-text)"
              : "text-(--wapp-text) hover:bg-(--wapp-surface)",
            isDropTarget
              ? "ring-2 ring-inset ring-blue-500 bg-blue-50/80 dark:ring-blue-400 dark:bg-blue-950/50"
              : "",
          ].join(" ")}
          onDragEnter={isDirectory ? (event) => onDirectoryDragEnter(event, entry.path) : undefined}
          onDragOver={isDirectory ? (event) => onDirectoryDragOver(event, entry.path) : undefined}
          onDragLeave={isDirectory ? onDirectoryDragLeave : undefined}
          onDrop={isDirectory ? (event) => onDirectoryDrop(event, entry.path) : undefined}
          onContextMenu={(event) => {
            event.preventDefault();
            onContextMenu(entry, { x: event.clientX, y: event.clientY });
          }}
        >
          <button
            type="button"
            aria-expanded={isDirectory ? isExpanded : undefined}
            aria-current={isSelected ? "true" : undefined}
            onClick={() => {
              if (isDirectory) {
                void onToggleDirectory(entry.path);
              } else {
                void onOpenFile(entry.path);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                event.preventDefault();
                const bounds = event.currentTarget.getBoundingClientRect();
                onContextMenu(entry, { x: bounds.left, y: bounds.bottom });
              }
            }}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm whitespace-nowrap md:min-h-9"
            style={{ paddingLeft: `${depth * 14 + 8}px` }}
          >
            {isDirectory ? <Chevron expanded={isExpanded} /> : <span className="w-4 shrink-0" />}
            <EntryIcon directory={isDirectory} />
            <span>{entry.name}</span>
          </button>
        </div>
        {isDirectory && isExpanded && (
          <WorkspaceFileTreeNodes {...props} path={entry.path} depth={depth + 1} />
        )}
      </div>
    );
  });
}

export const WorkspaceFileTreeNodes = memo(WorkspaceFileTreeNodesComponent);
