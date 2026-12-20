import { useEffect, useState, type FormEvent } from "react";
import { ErrorState, Modal, SettingsFieldRow } from "@pablozaiden/webapp/web";
import type { WorkerUpdateMode } from "@/shared/worker-update";
import { Button } from "./common";
import { WorkerChannelSelect } from "./worker-channel-select";

export interface UpdateWorkerTarget {
  workerNodeId: string;
  name: string;
  returnParams?: Record<string, string>;
}

export interface UpdateWorkerModalProps {
  target: UpdateWorkerTarget | null;
  onClose: () => void;
  onConfirm: (target: UpdateWorkerTarget, channel: WorkerUpdateMode) => Promise<void>;
}

export function UpdateWorkerModal({
  target,
  onClose,
  onConfirm,
}: UpdateWorkerModalProps) {
  const [channel, setChannel] = useState<WorkerUpdateMode>("default");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (target) {
      setChannel("default");
      setLoading(false);
      setError(null);
    }
  }, [target]);

  function handleCancel() {
    if (!loading) {
      onClose();
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!target || loading) return;

    setLoading(true);
    setError(null);
    try {
      await onConfirm(target, channel);
    } catch (submissionError) {
      setError(submissionError instanceof Error ? submissionError.message : String(submissionError));
    } finally {
      setLoading(false);
    }
  }

  const formId = "update-worker-form";

  return (
    <Modal
      isOpen={Boolean(target)}
      onClose={handleCancel}
      title={target ? `Update ${target.name}?` : "Update worker?"}
      size="sm"
      closeOnOverlayClick={!loading}
      footer={(
        <>
          <Button type="button" variant="ghost" onClick={handleCancel} disabled={loading}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={loading}
            disabled={loading}
          >
            Update
          </Button>
        </>
      )}
    >
      <form id={formId} className="space-y-4" onSubmit={(event) => void handleSubmit(event)}>
        <SettingsFieldRow
          title="Update channel"
          content={(
            <WorkerChannelSelect
              id="single-worker-update-channel"
              value={channel}
              onChange={(next) => {
                setChannel(next);
                setError(null);
              }}
              disabled={loading}
            />
          )}
        />
        {channel !== "default" ? (
          <p className="text-sm text-gray-600 dark:text-gray-400">
            {channel === "stable"
              ? "Switches this worker to Stable and may downgrade Latest builds."
              : "Switches this worker to Latest."}
          </p>
        ) : null}
        {error ? <ErrorState description={error} /> : null}
      </form>
    </Modal>
  );
}
