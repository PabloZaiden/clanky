import type { ReactNode } from "react";

export interface IconProps {
  className?: string;
  /** Icon size in Tailwind format (e.g., "h-4 w-4") */
  size?: string;
}

export function OutlineIcon({ className, children }: { className: string; children: ReactNode }) {
  return (
    <svg aria-hidden="true" className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
}

const actionPaths = {
  stats: "M3 20H21M5 16V10M12 16V4M19 16V7",
  alert: "M12 3L22 20H2ZM12 9V13M12 17H12.1",
  history: "M4 6A10 10 0 1 1 2 13M4 2V7H9M12 7V12L16 15",
  folder: "M2 6Q2 4 4 4H9L12 7H20Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18Z",
  branch: "M6 2V16M6 16A3 3 0 1 1 5.9 16M18 8A3 3 0 1 1 18.1 8M18 8Q18 16 6 16",
  document: "M6 3H15L20 8V21H6ZM15 3V8H20M10 12H16M10 16H14",
  lock: "M5 10H19V21H5ZM8 10V6A4 4 0 1 1 16 6V10",
  check: "M4 12L9 17L20 6",
  open: "M5 19L19 5M6 5H19V18",
  plus: "M4 12H20M12 4V20",
  down: "M6 9L12 15L18 9",
  next: "M9 5L16 12L9 19",
  back: "M15 5L8 12L15 19",
  expand: "m13 11 6-6m-6 0h6v6M11 13l-6 6m0-6v6h6",
  collapse: "m19 5-6 6m0-6v6h6M5 19l6-6m-6 0h6v6",
  enter: "M20 5v8H4m5-5-5 5 5 5",
  backspace: "M9 5h11q2 0 2 2v10q0 2-2 2H9l-7-7zM12 9l6 6m0-6-6 6",
  space: "M3 11v5h18v-5",
};

export function ActionIcon({ name, size = "size-[18px]", className = "" }: IconProps & { name: keyof typeof actionPaths }) {
  return (
    <OutlineIcon className={`${size} shrink-0 text-(--wapp-primary) ${className}`.trim()}>
      <path d={actionPaths[name]} />
    </OutlineIcon>
  );
}

export const PULL_REQUEST_STATE_COLORS = {
  open: "text-green-600 dark:text-green-400",
  draft: "text-gray-500 dark:text-gray-400",
  closed: "text-red-600 dark:text-red-400",
  merged: "text-purple-600 dark:text-purple-400",
};

export const ISSUE_STATE_COLORS = {
  open: "text-green-600 dark:text-green-400",
  completed: "text-purple-600 dark:text-purple-400",
  closed: "text-purple-600 dark:text-purple-400",
  not_planned: "text-gray-500 dark:text-gray-400",
};

export const WORKFLOW_RUN_STATE_COLORS = {
  queued: "text-amber-600 dark:text-amber-400",
  in_progress: "text-amber-600 dark:text-amber-400",
  success: "text-green-600 dark:text-green-400",
  failure: "text-red-600 dark:text-red-400",
  cancelled: "text-gray-500 dark:text-gray-400",
  skipped: "text-gray-500 dark:text-gray-400",
};

export function PullRequestIcon({
  className = "",
  size = "h-4 w-4",
  state,
}: IconProps & { state: "open" | "draft" | "closed" | "merged" }) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <path d="M6 7v10" />
      {state === "merged" ? (
        <>
          <circle cx="18" cy="5" r="2" />
          <path d="M18 7v2a7 7 0 0 1-7 7H6" />
        </>
      ) : (
        <>
          <circle cx="18" cy="19" r="2" />
          {state === "closed" ? <path d="m15 3 6 6m0-6-6 6M18 11v6" /> : <path d="M18 17V9a4 4 0 0 0-4-4h-2m3-3-3 3 3 3" />}
        </>
      )}
    </svg>
  );
}

export function IssueIcon({
  className = "",
  size = "h-4 w-4",
  state,
}: IconProps & { state: "open" | "completed" | "closed" | "not_planned" }) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      {state === "open" ? (
        <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
      ) : state === "not_planned" ? (
        <path d="m8.5 15.5 7-7" />
      ) : (
        <path d="m8.5 12.2 2.3 2.3 4.8-5" />
      )}
    </svg>
  );
}

export function WorkflowRunIcon({
  className = "",
  size = "h-4 w-4",
  state,
}: IconProps & { state: "queued" | "in_progress" | "success" | "failure" | "cancelled" | "skipped" }) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {state === "in_progress" ? (
        <>
          <circle cx="12" cy="12" r="9" opacity="0.28" />
          <path d="M12 3a9 9 0 0 1 9 9" className="clanky-gh-ref-spin" style={{ transformOrigin: "12px 12px" }} />
          <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
        </>
      ) : state === "queued" ? (
        <>
          <circle cx="12" cy="12" r="9" strokeDasharray="3 3" />
          <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
        </>
      ) : state === "success" ? (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="m8.5 12.2 2.3 2.3 4.8-5" />
        </>
      ) : state === "failure" ? (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="m9 9 6 6m0-6-6 6" />
        </>
      ) : state === "cancelled" ? (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="m8.5 15.5 7-7" />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M8.5 12h7" />
        </>
      )}
    </svg>
  );
}

export function CodeIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M8 8l-4 4 4 4M16 8l4 4-4 4M14 4l-4 16" />
    </OutlineIcon>
  );
}

/**
 * Eye icon for toggling a Markdown preview.
 */
export function PreviewIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M2.25 12s3.5-7 9.75-7 9.75 7 9.75 7-3.5 7-9.75 7-9.75-7-9.75-7z" />
      <circle cx="12" cy="12" r="3" />
    </OutlineIcon>
  );
}

export function ChatIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4ZM8 9h8M8 13h5" />
    </OutlineIcon>
  );
}

export function QuickChatIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z" />
      <path d="M12.75 5.75 8.25 11.75h3.4l-.4 4.5 4.5-6h-3.4Z" fill="currentColor" stroke="none" />
    </OutlineIcon>
  );
}

export function MicrophoneIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0014 0M12 18v3M8 21h8" />
    </OutlineIcon>
  );
}

export function WaveformIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M2 10v4M7 5v14M12 2v20M17 7v10M22 10v4" />
    </OutlineIcon>
  );
}

export function BellIcon({ className = "", size = "h-4 w-4", disabled = false }: IconProps & { disabled?: boolean }) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path
        d={disabled
          ? "M9 5a6 6 0 019 5v3M6 6a6 6 0 00-1 4c0 5-2 7-2 7h14M10 21h4M3 3l18 18"
          : "M18 10a6 6 0 00-12 0c0 5-2 7-2 7h16s-2-2-2-7M10 21h4"}
      />
    </OutlineIcon>
  );
}

export function PaperclipIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M21 11.5l-9 9a6 6 0 01-8.5-8.5l9.5-9.5a4 4 0 015.7 5.7l-9.5 9.5a2 2 0 01-2.8-2.8l9-9" />
    </OutlineIcon>
  );
}

export function CloseIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M6 6l12 12M18 6L6 18" />
    </OutlineIcon>
  );
}

export function ArrowUpIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M12 19V5m-7 7 7-7 7 7" />
    </OutlineIcon>
  );
}

export function ArrowDownIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M12 5v14m-7-7 7 7 7-7" />
    </OutlineIcon>
  );
}

/**
 * Activity/pulse icon for active work navigation.
 */
export function ActivityIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M3 12h4l3-8 4 16 3-8h4" />
    </OutlineIcon>
  );
}

export function InfoIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16v-4M12 8h.01" />
    </OutlineIcon>
  );
}

export function AutomationIcon() {
  return (
    <OutlineIcon className="h-4 w-4">
      <path d="M13 2 4 14h7l-1 8 10-12h-8z" />
    </OutlineIcon>
  );
}

export function InboxClearIcon() {
  return (
    <OutlineIcon className="h-7 w-7">
      <path d={actionPaths.check} />
    </OutlineIcon>
  );
}

export function FolderTreeIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d={actionPaths.folder} />
    </OutlineIcon>
  );
}

/**
 * Server-rack icon for server navigation.
 */
export function ServerIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <rect x="3" y="4" width="18" height="6" rx="1.5" />
      <rect x="3" y="14" width="18" height="6" rx="1.5" />
      <path d="M7 7h.01M7 17h.01" />
    </OutlineIcon>
  );
}

/**
 * Connected-node icon for Mesh execution servers.
 */
export function MeshIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M12 5 5.5 17h13L12 5Z" />
      <circle cx="12" cy="5" r="2.25" fill="currentColor" stroke="none" />
      <circle cx="5.5" cy="17" r="2.25" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="17" r="2.25" fill="currentColor" stroke="none" />
    </OutlineIcon>
  );
}

/**
 * Cloud icon for remote execution servers.
 */
export function CloudIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M7.5 18.5h9.75a4.25 4.25 0 0 0 .57-8.46A6 6 0 0 0 6.34 8.7 4.75 4.75 0 0 0 7.5 18.5Z" />
    </OutlineIcon>
  );
}

/**
 * Edit/Pencil icon for rename and edit actions.
 */
export function EditIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
    </OutlineIcon>
  );
}

export function GridIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M4 5a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1H5a1 1 0 01-1-1V5zM14 5a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1V5zM4 15a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1H5a1 1 0 01-1-1v-4zM14 15a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4z" />
    </OutlineIcon>
  );
}

export function ListIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M4 6h16M4 12h16M4 18h16" />
    </OutlineIcon>
  );
}

export function QueuedMessagesIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M4 6h16M4 12h10M4 18h8M18 13v7M14.5 16.5h7" />
    </OutlineIcon>
  );
}

export function GearIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
      <path d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
    </OutlineIcon>
  );
}

export function RefreshIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M21 12a9 9 0 0 1-15.5 6.3L3 16M3 21v-5h5M3 12A9 9 0 0 1 18.5 5.7L21 8M21 3v5h-5" />
    </OutlineIcon>
  );
}

/**
 * Save/floppy-disk icon for persisting edits.
 */
export function SaveIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M5 3h12l4 4v12a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2z" />
      <path d="M7 3v6h10V3" />
      <path d="M7 21v-8h10v8" />
    </OutlineIcon>
  );
}

export function CopyPathIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <rect x="8" y="8" width="13" height="13" rx="3" />
      <path d="M16 5a2 2 0 0 0-2-2H6a3 3 0 0 0-3 3v8a2 2 0 0 0 2 2" />
    </OutlineIcon>
  );
}

export function ClipboardPasteIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M9 5h6a2 2 0 012 2v12H7a2 2 0 01-2-2V7a2 2 0 012-2h2" />
      <path d="M9 3h6v4H9V3zM11 12h4M11 15h4" />
    </OutlineIcon>
  );
}

export function WrapTextIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M4 7h11a3 3 0 010 6H9" />
      <path d="M4 12h5m-2-3 3 3-3 3" />
      <path d="M4 17h7" />
    </OutlineIcon>
  );
}

export function SidebarIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M9 4v16" />
    </OutlineIcon>
  );
}

export function SlidersIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M3 6h5m4 0h9M3 12h9m4 0h5M3 18h3m4 0h11" />
      <circle cx="10" cy="6" r="2" />
      <circle cx="14" cy="12" r="2" />
      <circle cx="8" cy="18" r="2" />
    </OutlineIcon>
  );
}

export function TrashIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2m2 0v13a2 2 0 01-2 2H8a2 2 0 01-2-2V6m4 5v6m4-6v6" />
    </OutlineIcon>
  );
}

export function TerminalIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 9l3 3-3 3m5 0h5" />
    </OutlineIcon>
  );
}

export function PlayIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M6 4l14 8-14 8V4z" />
    </OutlineIcon>
  );
}

export function PauseIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M8 5v14M16 5v14" />
    </OutlineIcon>
  );
}

export function StopCircleIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <circle cx="12" cy="12" r="9" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </OutlineIcon>
  );
}

export function UploadIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M12 16V4m0 0l-4 4m4-4l4 4M4 17v2a1 1 0 001 1h14a1 1 0 001-1v-2" />
    </OutlineIcon>
  );
}

export function DownloadIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M12 4v12m0 0l-4-4m4 4l4-4M4 17v2a1 1 0 001 1h14a1 1 0 001-1v-2" />
    </OutlineIcon>
  );
}

export function VideoCameraIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <rect x="3" y="6" width="13" height="12" rx="2" />
      <path d="m16 10 5-3v10l-5-3" />
    </OutlineIcon>
  );
}

export function SwitchCameraIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <OutlineIcon className={`${size} ${className}`.trim()}>
      <path d="M11 19H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h2l1.5-2h7L17 7h2a2 2 0 0 1 2 2v2.5" />
      <path d="M15.5 14a3.5 3.5 0 0 0-6.2 1.2M14.7 19.2A3.5 3.5 0 0 0 19 16" />
      <path d="M19 13v3h-3m-7 3v-3h3" />
    </OutlineIcon>
  );
}
