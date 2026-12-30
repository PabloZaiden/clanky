import type { Workspace } from "@/shared/workspace";
import { useWorkspaceIcon } from "../../lib/workspace-icon-cache";
import { ProviderIcon } from "./ProviderIcon";

const MONOGRAM_COLORS = ["#9af37b", "#60c3ff", "#bd9cff", "#ffb96c", "#ed95ba", "#7cddc9", "#90a9ff", "#d6e898"];
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function NameMark({ name, size = "h-5 w-5", className = "" }: {
  name: string;
  size?: string;
  className?: string;
}) {
  const normalized = name.normalize("NFC").trim().toLowerCase();
  const initial = graphemes.segment(normalized.toUpperCase()).containing(0)?.segment;
  let hash = 0;
  for (const char of normalized) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  const color = MONOGRAM_COLORS[((hash ^ (hash >>> 16)) >>> 0) % MONOGRAM_COLORS.length];
  return (
    <svg aria-hidden="true" className={`${size} shrink-0 ${className}`.trim()} viewBox="0 0 20 20">
      <rect width="20" height="20" rx="5" fill={color} />
      <text x="10" y="15.5" fontSize="16" fontWeight="700" textAnchor="middle" fill="#101318">
        {initial}
      </text>
    </svg>
  );
}

export function WorkspaceIconMark({
  workspace,
  size = "h-4 w-4",
  className = "",
}: {
  workspace: Pick<Workspace, "id" | "name" | "workspaceIcon">;
  size?: string;
  className?: string;
}) {
  const { snapshot, onImageLoad, onImageError } = useWorkspaceIcon(workspace.id, workspace.workspaceIcon);
  if (!workspace.workspaceIcon) {
    return <NameMark name={workspace.name} size={size} className={className} />;
  }

  const imageClassName = `${size} shrink-0 rounded-sm object-contain ${className}`.trim();
  if (snapshot.status === "error") {
    return (
      <span
        className={imageClassName}
        role="img"
        title={snapshot.error.message}
        aria-label={snapshot.error.message}
      >
        !
      </span>
    );
  }
  if (snapshot.status === "loading") {
    return <span className={imageClassName} aria-hidden="true" />;
  }
  return (
    <img
      className={imageClassName}
      src={snapshot.url}
      alt=""
      aria-hidden="true"
      decoding="async"
      referrerPolicy="no-referrer"
      onLoad={() => onImageLoad(snapshot.url)}
      onError={() => onImageError(snapshot.url)}
    />
  );
}

export function WorkspaceIdentity({
  workspace,
  className = "",
  iconSize = "h-4 w-4",
  showProviderIcon = true,
}: {
  workspace: Workspace;
  className?: string;
  iconSize?: string;
  showProviderIcon?: boolean;
}) {
  return (
    <span
      className={`inline-flex min-w-0 max-w-full items-center gap-1.5 ${className}`.trim()}
      title={workspace.collaboration ? `${workspace.name} (${workspace.collaboration.controllerName})` : workspace.name}
    >
      <WorkspaceIconMark workspace={workspace} size={iconSize} />
      {showProviderIcon ? (
        <ProviderIcon
          provider={workspace.serverSettings.agent.provider}
          size="h-3 w-4"
          className="opacity-80"
        />
      ) : null}
      <span className="min-w-0 truncate font-medium">{workspace.name}</span>
      {workspace.collaboration ? <span className="truncate text-xs opacity-70">{workspace.collaboration.controllerName}{workspace.access === "read" ? " · Read only" : ""}</span> : null}
    </span>
  );
}
