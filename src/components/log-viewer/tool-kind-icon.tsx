import { OutlineIcon } from "../common/Icons";
import type { ToolCallKind } from "@/shared/tool-call-presentation";

export type WorkRowIconKind = ToolCallKind | "reasoning";

interface ToolKindIconProps {
  kind: WorkRowIconKind;
  failed?: boolean;
  className?: string;
}

export function ToolKindIcon({ kind, failed = false, className = "" }: ToolKindIconProps) {
  const iconClassName = `size-[14px] shrink-0 ${className}`.trim();

  if (failed) {
    return (
      <OutlineIcon className={iconClassName}>
        <circle cx="12" cy="12" r="9" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </OutlineIcon>
    );
  }

  switch (kind) {
    case "view":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M2.25 12s3.5-7 9.75-7 9.75 7 9.75 7-3.5 7-9.75 7-9.75-7-9.75-7Z" />
          <circle cx="12" cy="12" r="3" />
        </OutlineIcon>
      );
    case "view_image":
      return (
        <OutlineIcon className={iconClassName}>
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
          <circle cx="9" cy="9" r="2" />
          <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
        </OutlineIcon>
      );
    case "edit":
    case "apply_patch":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
          <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
        </OutlineIcon>
      );
    case "bash":
    case "read_bash":
    case "write_bash":
      return (
        <OutlineIcon className={iconClassName}>
          <polyline points="4 17 10 11 4 5" />
          <line x1="12" y1="19" x2="20" y2="19" />
        </OutlineIcon>
      );
    case "rg":
    case "glob":
      return (
        <OutlineIcon className={iconClassName}>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </OutlineIcon>
      );
    case "web_search":
    case "web_fetch":
      return (
        <OutlineIcon className={iconClassName}>
          <circle cx="12" cy="12" r="9" />
          <path d="M3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 0 0 18M12 3a13 13 0 0 1 0 18" />
        </OutlineIcon>
      );
    case "sql":
      return (
        <OutlineIcon className={iconClassName}>
          <ellipse cx="12" cy="5" rx="8" ry="3" />
          <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
          <path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
        </OutlineIcon>
      );
    case "github_mcp":
      return (
        <OutlineIcon className={iconClassName}>
          <circle cx="6" cy="6" r="2.5" />
          <circle cx="6" cy="18" r="2.5" />
          <circle cx="18" cy="18" r="2.5" />
          <path d="M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-2" />
          <path d="m15 3-3 3 3 3" />
        </OutlineIcon>
      );
    case "todo":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M9 6h11M9 12h11M9 18h11" />
          <path d="m3.5 6 1.5 1.5 2.5-2.5" />
          <path d="m3.5 12 1.5 1.5 2.5-2.5" />
          <circle cx="5" cy="18" r="1" />
        </OutlineIcon>
      );
    case "skill":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
        </OutlineIcon>
      );
    case "background_task":
      return (
        <OutlineIcon className={iconClassName}>
          <circle cx="12" cy="12" r="9" />
          <polyline points="12 7 12 12 15 14" />
        </OutlineIcon>
      );
    case "subagent":
      return (
        <OutlineIcon className={iconClassName}>
          <rect x="4" y="8" width="16" height="12" rx="3" />
          <path d="M12 8V4H9" />
          <circle cx="9.5" cy="14" r="1" fill="currentColor" stroke="none" />
          <circle cx="14.5" cy="14" r="1" fill="currentColor" stroke="none" />
        </OutlineIcon>
      );
    case "ask_user":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
          <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
          <path d="M12 17h.01" />
        </OutlineIcon>
      );
    case "clanky_chat":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z" />
          <path d="M8 9h8M8 13h5" />
        </OutlineIcon>
      );
    case "clanky_workspace":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z" />
        </OutlineIcon>
      );
    case "clanky_server":
      return (
        <OutlineIcon className={iconClassName}>
          <rect x="3" y="4" width="18" height="6" rx="2" />
          <rect x="3" y="14" width="18" height="6" rx="2" />
          <line x1="7" y1="7" x2="7.01" y2="7" />
          <line x1="7" y1="17" x2="7.01" y2="17" />
        </OutlineIcon>
      );
    case "clanky_notification":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M18 10a6 6 0 0 0-12 0c0 5-2 7-2 7h16s-2-2-2-7" />
          <path d="M10 21h4" />
        </OutlineIcon>
      );
    case "clanky_html":
      return (
        <OutlineIcon className={iconClassName}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 9h18" />
          <path d="m8 16 2.5-2.5L13 16l3.5-4" />
        </OutlineIcon>
      );
    case "clanky_operation":
      return (
        <OutlineIcon className={iconClassName}>
          <line x1="4" y1="6" x2="10" y2="6" />
          <line x1="14" y1="6" x2="20" y2="6" />
          <circle cx="12" cy="6" r="2" />
          <line x1="4" y1="12" x2="6" y2="12" />
          <line x1="10" y1="12" x2="20" y2="12" />
          <circle cx="8" cy="12" r="2" />
          <line x1="4" y1="18" x2="14" y2="18" />
          <line x1="18" y1="18" x2="20" y2="18" />
          <circle cx="16" cy="18" r="2" />
        </OutlineIcon>
      );
    case "clanky_result":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M6 3h9l5 5v13H6Z" />
          <path d="M15 3v5h5" />
          <path d="M10 12h6M10 16h4" />
        </OutlineIcon>
      );
    case "clanky_ui":
      return (
        <OutlineIcon className={iconClassName}>
          <rect x="2.5" y="4" width="19" height="13" rx="2" />
          <path d="M8 21h8M12 17v4" />
        </OutlineIcon>
      );
    case "clanky_secret":
      return (
        <OutlineIcon className={iconClassName}>
          <circle cx="8" cy="15" r="4" />
          <path d="m10.85 12.15 7.65-7.65M16 7l2 2M13.5 9.5l2 2" />
        </OutlineIcon>
      );
    case "automation_result":
      return (
        <OutlineIcon className={iconClassName}>
          <circle cx="12" cy="12" r="9" />
          <path d="m8.5 12.5 2.5 2.5 4.5-5" />
        </OutlineIcon>
      );
    case "reasoning":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
          <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
        </OutlineIcon>
      );
    case "unknown":
      return (
        <OutlineIcon className={iconClassName}>
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </OutlineIcon>
      );
  }
}
