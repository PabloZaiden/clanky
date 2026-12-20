/**
 * Modal component for renaming a standalone Mesh worker on this controller.
 */

import { useEffect, useRef, useState } from "react";
import { Modal } from "@pablozaiden/webapp/web";
import { MESH_INSTANCE_NAME_MAX_LENGTH } from "@/shared/mesh";
import { Button } from "./common";

export interface RenameWorkerTarget {
  workerNodeId: string;
  currentName: string;
  displayName: string | null;
  reportedName: string | null;
}

export interface RenameWorkerModalProps {
  target: RenameWorkerTarget | null;
  onClose: () => void;
  onSave: (workerNodeId: string, displayName: string | null) => Promise<void>;
}

export function RenameWorkerModal({
  target,
  onClose,
  onSave,
}: RenameWorkerModalProps) {
  const [name, setName] = useState(target?.currentName ?? "");
  const [pendingAction, setPendingAction] = useState<"save" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const isOpen = target !== null;
  const loading = pendingAction !== null;
  const hasCustomName = Boolean(target?.displayName);

  useEffect(() => {
    if (target) {
      setName(target.currentName);
      setError(null);
      setPendingAction(null);
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [target]);

  function validateName(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed) {
      return "Name cannot be empty";
    }
    if (trimmed.length > MESH_INSTANCE_NAME_MAX_LENGTH) {
      return `Name cannot exceed ${MESH_INSTANCE_NAME_MAX_LENGTH} characters`;
    }
    if (/[\p{Cc}\p{Cf}]/u.test(trimmed)) {
      return "Name cannot contain control characters";
    }
    return null;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!target || loading) {
      return;
    }

    const trimmedName = name.trim();
    const validationError = validateName(trimmedName);
    if (validationError) {
      setError(validationError);
      return;
    }

    if (
      (target.displayName !== null && trimmedName === target.displayName)
      || (target.displayName === null && trimmedName === target.currentName)
    ) {
      onClose();
      return;
    }

    setPendingAction("save");
    setError(null);
    try {
      await onSave(target.workerNodeId, trimmedName);
      onClose();
    } catch (renameError) {
      setError(renameError instanceof Error ? renameError.message : String(renameError));
    } finally {
      setPendingAction(null);
    }
  }

  async function handleReset() {
    if (!target || !hasCustomName || loading) {
      return;
    }

    setPendingAction("reset");
    setError(null);
    try {
      await onSave(target.workerNodeId, null);
      onClose();
    } catch (resetError) {
      setError(resetError instanceof Error ? resetError.message : String(resetError));
    } finally {
      setPendingAction(null);
    }
  }

  function handleCancel() {
    if (!loading) {
      onClose();
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleCancel}
      title="Rename Worker"
      size="sm"
      closeOnOverlayClick={!loading}
      footer={(
        <>
          {hasCustomName ? (
            <Button
              variant="ghost"
              onClick={() => void handleReset()}
              loading={pendingAction === "reset"}
              disabled={loading}
            >
              Reset
            </Button>
          ) : null}
          <Button variant="ghost" onClick={handleCancel} disabled={loading}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={handleSubmit}
            loading={pendingAction === "save"}
            disabled={!name.trim() || loading}
          >
            Save
          </Button>
        </>
      )}
    >
      <form onSubmit={handleSubmit}>
        <div>
          <label
            htmlFor="worker-name"
            className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            Worker Name
          </label>
          <input
            ref={inputRef}
            id="worker-name"
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            disabled={loading}
            maxLength={MESH_INSTANCE_NAME_MAX_LENGTH}
            className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:bg-neutral-700 dark:border-gray-600 dark:text-gray-100 disabled:cursor-not-allowed disabled:opacity-50"
            placeholder={target?.reportedName || "Enter worker name"}
          />
          {error && (
            <p className="mt-1 text-sm text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {name.trim().length}/{MESH_INSTANCE_NAME_MAX_LENGTH} characters
          </p>
        </div>
      </form>
    </Modal>
  );
}
