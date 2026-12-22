/**
 * On-demand modal for revealing and copying a workspace secret value.
 */

import { useEffect, useState } from "react";
import {
  ErrorState,
  FormActions,
  LoadingState,
  Modal,
  useToast,
} from "@pablozaiden/webapp/web";
import type { WorkspaceSecretMetadata } from "@/shared/workspace-secrets";
import { getWorkspaceSecretValue } from "../../lib/workspace-secrets-api";
import { Button } from "../common";

export interface WorkspaceSecretRevealModalProps {
  workspaceId: string;
  secret: WorkspaceSecretMetadata | null;
  onClose: () => void;
}

export function WorkspaceSecretRevealModal({
  workspaceId,
  secret,
  onClose,
}: WorkspaceSecretRevealModalProps) {
  const toast = useToast();
  const [value, setValue] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!secret) {
      setValue(null);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setValue(null);
    setError(null);
    setLoading(true);

    void getWorkspaceSecretValue(workspaceId, secret.id, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setValue(result.value);
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
      setValue(null);
    };
  }, [secret, workspaceId]);

  async function handleCopy(): Promise<void> {
    if (value === null) return;
    try {
      await navigator.clipboard.writeText(value);
      toast.success("Secret copied.");
    } catch {
      toast.error("Could not copy secret.");
    }
  }

  return (
    <Modal
      isOpen={secret !== null}
      onClose={onClose}
      title={secret ? secret.name : "Secret"}
      footer={
        <FormActions>
          <Button type="button" variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button
            type="button"
            disabled={value === null || loading}
            onClick={() => void handleCopy()}
          >
            Copy
          </Button>
        </FormActions>
      }
    >
      <div className="space-y-3">
        {loading ? <LoadingState title="Loading secret" /> : null}
        {error ? <ErrorState title="Secret unavailable" description={error} /> : null}
        {value !== null ? (
          <pre className="max-h-72 overflow-auto rounded-md border border-gray-200 bg-gray-50 p-3 font-mono text-xs whitespace-pre-wrap break-all select-all dark:border-gray-800 dark:bg-gray-900">
            {value}
          </pre>
        ) : null}
      </div>
    </Modal>
  );
}
