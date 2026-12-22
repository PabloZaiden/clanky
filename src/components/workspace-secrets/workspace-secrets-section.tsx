/**
 * Workspace Settings section for managing workspace-scoped saved secrets.
 */

import { useState } from "react";
import {
  ConfirmModal,
  DataList,
  DataListRow,
  EmptyState,
  ErrorState,
  FormSection,
  LoadingState,
  useLiveQuery,
  useToast,
} from "@pablozaiden/webapp/web";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";
import type { WorkspaceSecretMetadata } from "@/shared/workspace-secrets";
import {
  deleteWorkspaceSecret,
  listWorkspaceSecrets,
  type WorkspaceSecretListResponse,
} from "../../lib/workspace-secrets-api";
import { Button } from "../common";
import { WorkspaceSecretEditorModal } from "./workspace-secret-editor-modal";
import { WorkspaceSecretRevealModal } from "./workspace-secret-reveal-modal";

export interface WorkspaceSecretsSectionProps {
  workspaceId: string;
}

export function WorkspaceSecretsSection({ workspaceId }: WorkspaceSecretsSectionProps) {
  const toast = useToast();
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSecret, setEditingSecret] = useState<WorkspaceSecretMetadata | null>(null);
  const [revealSecret, setRevealSecret] = useState<WorkspaceSecretMetadata | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WorkspaceSecretMetadata | null>(null);
  const [deleting, setDeleting] = useState(false);

  const query = useLiveQuery<WorkspaceSecretListResponse>({
    load: async (signal) => await listWorkspaceSecrets(workspaceId, signal),
    realtime: {
      resources: [CLANKY_REALTIME_RESOURCES.workspaces],
    },
    deps: [workspaceId],
  });

  const secrets = query.data?.secrets ?? [];

  async function handleConfirmDelete(): Promise<void> {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await deleteWorkspaceSecret(workspaceId, deleteTarget.id);
      toast.success(`${deleteTarget.name} deleted.`);
      setDeleteTarget(null);
      await query.refresh();
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <FormSection title="Secrets" settingId="ws-secrets">
      <div className="space-y-4">
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            onClick={() => {
              setEditingSecret(null);
              setEditorOpen(true);
            }}
          >
            Add Secret
          </Button>
        </div>

        {!query.data && !query.error ? <LoadingState title="Loading secrets" /> : null}
        {query.error ? <ErrorState title="Secrets unavailable" description={String(query.error)} /> : null}

        {query.data ? (
          <DataList>
            {secrets.length > 0 ? secrets.map((secret) => (
              <DataListRow
                key={secret.id}
                title={secret.name}
                actions={
                  <div className="flex flex-wrap items-center justify-end gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setRevealSecret(secret)}
                    >
                      Reveal
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setEditingSecret(secret);
                        setEditorOpen(true);
                      }}
                    >
                      Edit
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setDeleteTarget(secret)}
                    >
                      Delete
                    </Button>
                  </div>
                }
              />
            )) : (
              <EmptyState title="No secrets" />
            )}
          </DataList>
        ) : null}
      </div>

      <WorkspaceSecretEditorModal
        workspaceId={workspaceId}
        isOpen={editorOpen}
        secret={editingSecret}
        onClose={() => {
          setEditorOpen(false);
          setEditingSecret(null);
        }}
        onSaved={() => {
          setEditorOpen(false);
          setEditingSecret(null);
          void query.refresh();
        }}
      />

      <WorkspaceSecretRevealModal
        workspaceId={workspaceId}
        secret={revealSecret}
        onClose={() => setRevealSecret(null)}
      />

      <ConfirmModal
        isOpen={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        title={deleteTarget ? `Delete ${deleteTarget.name}?` : "Delete secret?"}
        message={deleteTarget ? `Remove "${deleteTarget.name}" from this workspace.` : "Remove this secret from this workspace."}
        confirmLabel="Delete"
        variant="danger"
        loading={deleting}
      />
    </FormSection>
  );
}
