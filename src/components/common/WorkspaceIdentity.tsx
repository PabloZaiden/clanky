import type { Workspace } from "@/shared/workspace";
import { ResourceImage } from "@pablozaiden/webapp/web";
import { FolderTreeIcon } from "./Icons";
import { ProviderIcon } from "./ProviderIcon";

const MONOGRAM_COLORS = ["#9af37b", "#60c3ff", "#bd9cff", "#ffb96c", "#ed95ba", "#7cddc9", "#90a9ff", "#d6e898"];

export function WorkspaceIconMark({
  workspace,
  size = "h-4 w-4",
  className = "",
  monogram,
}: {
  workspace: Pick<Workspace, "id" | "workspaceIcon">;
  size?: string;
  className?: string;
  monogram?: string;
}) {
  if (!workspace.workspaceIcon) {
    const [initial] = monogram?.trim() ?? "";
    if (initial) {
      let color = 0;
      for (const char of workspace.id) color = (color * 31 + char.charCodeAt(0)) % MONOGRAM_COLORS.length;
      return (
        <svg
          aria-hidden="true"
          className={`${size} shrink-0 ${className}`.trim()}
          viewBox="0 0 20 20"
        >
          <rect width="20" height="20" rx="5" fill={MONOGRAM_COLORS[color]} />
          <text x="10" y="15.5" fontSize="16" fontWeight="700" textAnchor="middle" fill="#101318">
            {initial.toUpperCase()}
          </text>
        </svg>
      );
    }
    return <FolderTreeIcon size={size} className={`shrink-0 ${className}`.trim()} />;
  }

  const iconUrl =
    `/api/workspaces/${encodeURIComponent(workspace.id)}/icon?updatedAt=${
      encodeURIComponent(workspace.workspaceIcon.updatedAt)
    }`;
  return (
    <ResourceImage
      className={`${size} shrink-0 rounded-sm object-contain ${className}`.trim()}
      src={iconUrl}
      alt=""
      aria-hidden="true"
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
    />
  );
}

export function WorkspaceIdentity({
  workspace,
  className = "",
  iconSize = "h-4 w-4",
  showProviderIcon = true,
  useMonogram = false,
}: {
  workspace: Workspace;
  className?: string;
  iconSize?: string;
  showProviderIcon?: boolean;
  useMonogram?: boolean;
}) {
  return (
    <span
      className={`inline-flex min-w-0 max-w-full items-center gap-1.5 ${className}`.trim()}
      title={workspace.collaboration ? `${workspace.name} (${workspace.collaboration.controllerName})` : workspace.name}
    >
      <WorkspaceIconMark workspace={workspace} size={iconSize} monogram={useMonogram ? workspace.name : undefined} />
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
