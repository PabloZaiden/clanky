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
