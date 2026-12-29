import { ConfirmModal } from "@pablozaiden/webapp/web";
import type { WorkspaceEnvironmentConfirmAction } from "./use-workspace-environment";

interface WorkspaceEnvironmentConfirmModalProps {
  workspaceName: string;
  action: WorkspaceEnvironmentConfirmAction | null;
  loading: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function WorkspaceEnvironmentConfirmModal({
  workspaceName,
  action,
  loading,
  onCancel,
  onConfirm,
}: WorkspaceEnvironmentConfirmModalProps) {
  const title = action === "remove"
    ? `Remove ${workspaceName}'s container?`
    : action === "restart"
      ? `Restart ${workspaceName}'s environment?`
      : `Stop ${workspaceName}'s environment?`;

  const message = action === "remove"
    ? "Active agents and terminals will stop. Source and private credentials are preserved; recreate or rebuild the environment when needed."
    : action === "restart"
      ? "The environment will restart. Active agents and terminals in this environment will stop and will not resume automatically."
      : "Active agents and terminals in this environment will stop.";

  const confirmLabel = action === "remove"
    ? "Remove container"
    : action === "restart"
      ? "Restart"
      : "Stop";

  return (
    <ConfirmModal
      isOpen={action !== null}
      loading={loading}
      title={title}
      message={message}
      confirmLabel={confirmLabel}
      variant={action === "remove" ? "danger" : "primary"}
      onClose={onCancel}
      onConfirm={onConfirm}
    />
  );
}
