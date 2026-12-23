/**
 * Reusable SVG icon components.
 */

export interface IconProps {
  /** CSS class name */
  className?: string;
  /** Icon size in Tailwind format (e.g., "h-4 w-4") */
  size?: string;
}

export const PULL_REQUEST_STATE_COLORS = {
  open: "text-green-600 dark:text-green-400",
  closed: "text-red-600 dark:text-red-400",
  merged: "text-purple-600 dark:text-purple-400",
};

export function PullRequestIcon({
  className = "",
  size = "h-4 w-4",
  state,
}: IconProps & { state: "open" | "closed" | "merged" }) {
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

/**
 * Code/code-explorer icon for source browsing actions.
 */
export function CodeIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M8 8l-4 4 4 4M16 8l4 4-4 4M14 4l-4 16"
      />
    </svg>
  );
}

/**
 * Eye icon for toggling a Markdown preview.
 */
export function PreviewIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M2.25 12s3.5-7 9.75-7 9.75 7 9.75 7-3.5 7-9.75 7-9.75-7-9.75-7z"
      />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export function ChatIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M7 8h10M7 12h6m-8 8 3.5-3.5H18a3 3 0 003-3V7a3 3 0 00-3-3H6a3 3 0 00-3 3v6.5a3 3 0 003 3h.5L5 20z"
      />
    </svg>
  );
}

/**
 * Microphone icon for voice input actions.
 */
export function MicrophoneIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M5 11a7 7 0 0014 0M12 18v3M8 21h8"
      />
    </svg>
  );
}

export function WaveformIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg aria-hidden="true" className={`${size} ${className}`.trim()} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="2">
      <path d="M2 10v4M7 5v14M12 2v20M17 7v10M22 10v4" />
    </svg>
  );
}

export function BellIcon({ className = "", size = "h-4 w-4", disabled = false }: IconProps & { disabled?: boolean }) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d={disabled
          ? "M9 5a6 6 0 019 5v3M6 6a6 6 0 00-1 4c0 5-2 7-2 7h14M10 21h4M3 3l18 18"
          : "M18 10a6 6 0 00-12 0c0 5-2 7-2 7h16s-2-2-2-7M10 21h4"}
      />
    </svg>
  );
}

export function PaperclipIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M21 11.5l-9 9a6 6 0 01-8.5-8.5l9.5-9.5a4 4 0 015.7 5.7l-9.5 9.5a2 2 0 01-2.8-2.8l9-9"
      />
    </svg>
  );
}

/**
 * Close/cancel icon for compact action buttons.
 */
export function CloseIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M6 6l12 12M18 6L6 18"
      />
    </svg>
  );
}

export function ArrowUpIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 19V5m-7 7 7-7 7 7"
      />
    </svg>
  );
}

export function ArrowDownIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 5v14m-7-7 7 7 7-7"
      />
    </svg>
  );
}

/**
 * Activity/pulse icon for active work navigation.
 */
export function ActivityIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3 12h4l3-8 4 16 3-8h4"
      />
    </svg>
  );
}

export function AutomationIcon() {
  return (
    <svg aria-hidden="true" className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M13 2 4 14h7l-1 8 10-12h-8z" />
    </svg>
  );
}

export function InboxClearIcon() {
  return (
    <svg aria-hidden="true" className="h-7 w-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="m4 12 5 5L20 6" />
    </svg>
  );
}

/**
 * Folder-tree icon for workspace navigation.
 */
export function FolderTreeIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"
      />
    </svg>
  );
}

/**
 * Server-rack icon for server navigation.
 */
export function ServerIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <rect x="3" y="4" width="18" height="6" rx="1.5" />
      <rect x="3" y="14" width="18" height="6" rx="1.5" />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M7 7h.01M7 17h.01"
      />
    </svg>
  );
}

/**
 * Connected-node icon for Mesh execution servers.
 */
export function MeshIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.8}
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 5 5.5 17h13L12 5Z" />
      <circle cx="12" cy="5" r="2.25" fill="currentColor" stroke="none" />
      <circle cx="5.5" cy="17" r="2.25" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="17" r="2.25" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Cloud icon for remote execution servers.
 */
export function CloudIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.8}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M7.5 18.5h9.75a4.25 4.25 0 0 0 .57-8.46A6 6 0 0 0 6.34 8.7 4.75 4.75 0 0 0 7.5 18.5Z"
      />
    </svg>
  );
}

/**
 * Edit/Pencil icon for rename and edit actions.
 */
export function EditIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"
      />
    </svg>
  );
}

/**
 * Grid icon for card view mode toggle.
 */
export function GridIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 5a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1H5a1 1 0 01-1-1V5zM14 5a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1V5zM4 15a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1H5a1 1 0 01-1-1v-4zM14 15a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4z"
      />
    </svg>
  );
}

/**
 * List icon for row view mode toggle.
 */
export function ListIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 6h16M4 12h16M4 18h16"
      />
    </svg>
  );
}

/**
 * Gear/settings icon for app settings.
 */
export function GearIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
      />
    </svg>
  );
}

/**
 * Refresh icon for reloading the page.
 */
export function RefreshIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 4v5h5"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M20 20v-5h-5"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 9a8 8 0 0113.292-4.293L20 9M20 15a8 8 0 01-13.292 4.293L4 15"
      />
    </svg>
  );
}

/**
 * Save/floppy-disk icon for persisting edits.
 */
export function SaveIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M5 3h12l4 4v12a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2z"
      />
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 3v6h10V3" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 21v-8h10v8" />
    </svg>
  );
}

/**
 * Copy/path icon for copying file or directory paths.
 */
export function CopyPathIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M8 7h8M8 11h8M8 15h5"
      />
      <rect
        x="6"
        y="3"
        width="12"
        height="16"
        rx="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9 21h7a2 2 0 002-2V7"
      />
    </svg>
  );
}

/**
 * Clipboard paste icon for inserting clipboard content.
 */
export function ClipboardPasteIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9 5h6a2 2 0 012 2v12H7a2 2 0 01-2-2V7a2 2 0 012-2h2"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9 3h6v4H9V3zM11 12h4M11 15h4"
      />
    </svg>
  );
}

/**
 * Text wrap icon for editor wrap controls.
 */
export function WrapTextIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 7h11a3 3 0 010 6H9"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 12h5m-2-3 3 3-3 3"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 17h7"
      />
    </svg>
  );
}

/**
 * Sidebar/panel icon for opening and closing the navigation rail.
 */
export function SidebarIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <rect
        x="3"
        y="4"
        width="18"
        height="16"
        rx="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9 4v16"
      />
    </svg>
  );
}

export function SlidersIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg
      className={`${size} ${className}`.trim()}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3 6h5m4 0h9M3 12h9m4 0h5M3 18h3m4 0h11"
      />
      <circle cx="10" cy="6" r="2" />
      <circle cx="14" cy="12" r="2" />
      <circle cx="8" cy="18" r="2" />
    </svg>
  );
}

export function TrashIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2m2 0v13a2 2 0 01-2 2H8a2 2 0 01-2-2V6m4 5v6m4-6v6" />
    </svg>
  );
}

export function TerminalIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" strokeLinecap="round" strokeLinejoin="round" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 9l3 3-3 3m5 0h5" />
    </svg>
  );
}

export function PlayIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 4l14 8-14 8V4z" />
    </svg>
  );
}

export function PauseIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M8 5v14M16 5v14" />
    </svg>
  );
}

export function StopCircleIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </svg>
  );
}

export function UploadIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 16V4m0 0l-4 4m4-4l4 4M4 17v2a1 1 0 001 1h14a1 1 0 001-1v-2" />
    </svg>
  );
}

export function DownloadIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v12m0 0l-4-4m4 4l4-4M4 17v2a1 1 0 001 1h14a1 1 0 001-1v-2" />
    </svg>
  );
}

export function VideoCameraIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <rect x="3" y="6" width="13" height="12" rx="2" strokeLinecap="round" strokeLinejoin="round" />
      <path strokeLinecap="round" strokeLinejoin="round" d="m16 10 5-3v10l-5-3" />
    </svg>
  );
}

export function SwitchCameraIcon({ className = "", size = "h-4 w-4" }: IconProps) {
  return (
    <svg className={`${size} ${className}`.trim()} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M11 19H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h2l1.5-2h7L17 7h2a2 2 0 0 1 2 2v2.5" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M15.5 14a3.5 3.5 0 0 0-6.2 1.2M14.7 19.2A3.5 3.5 0 0 0 19 16" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M19 13v3h-3m-7 3v-3h3" />
    </svg>
  );
}
