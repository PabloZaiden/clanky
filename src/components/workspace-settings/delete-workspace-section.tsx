/**
 * Delete workspace danger panel within workspace settings.
 */

import { useState } from "react";
import { Button, CheckboxField, ConfirmModal, SettingsFieldRow, useToast } from "@pablozaiden/webapp/web";
import type { Workspace } from "@/shared/workspace";
import type { DeleteWorkspaceRequest } from "@/contracts/schemas/workspace";
import { isAutoProvisionedWorkspace } from "../../lib/workspace-deletion-safety";

interface DeleteWorkspaceSectionProps {
  workspace: Workspace;
  onDeleteWorkspace: (options?: DeleteWorkspaceRequest) => Promise<{ success: boolean; error?: string }>;
  saving: boolean;
  onDeleted?: () => void;
}

export function DeleteWorkspaceSection({
  workspace,
  onDeleteWorkspace,
  saving,
  onDeleted,
}: DeleteWorkspaceSectionProps) {
  const toast = useToast();
  const [showConfirm, setShowConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteServerDirectory, setDeleteServerDirectory] = useState(true);
  const canDeleteServerDirectory = isAutoProvisionedWorkspace(workspace);

  const disabled = saving || deleting;

  async function handleDelete() {
    setDeleting(true);
    try {
      const options: DeleteWorkspaceRequest = {};
      if (deleteServerDirectory && canDeleteServerDirectory) {
        options.deleteServerDirectory = true;
      }
      const result = await onDeleteWorkspace(options);
      setShowConfirm(false);
      if (!result.success) {
        toast.error(result.error || "Failed to delete workspace");
        return;
      }

      onDeleted?.();
    } catch (error) {
      setShowConfirm(false);
      toast.error(String(error));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <SettingsFieldRow settingId="ws-delete-workspace" title="Delete workspace" danger
        actions={<Button
            type="button"
            tone="danger"
            disabled={disabled}
            onClick={() => {
              setDeleteServerDirectory(true);
              setShowConfirm(true);
            }}
          >
            Delete
          </Button>} />

      <ConfirmModal
        isOpen={showConfirm}
        onClose={() => setShowConfirm(false)}
        onConfirm={handleDelete}
        title="Delete Workspace"
        message={`Delete workspace "${workspace.name}" and its chats in Trash?`}
        confirmLabel="Delete"
        loading={deleting}
        variant="danger"
      >
        {canDeleteServerDirectory && workspace.sourceDirectory && (
          <CheckboxField label="Also delete the server directory" hint={workspace.sourceDirectory}
            checked={deleteServerDirectory} onChange={(event) => setDeleteServerDirectory(event.currentTarget.checked)} />
        )}
      </ConfirmModal>
    </>
  );
}
