/**
 * Modal form for adding or editing a workspace-scoped saved secret.
 */

import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from "react";
import {
  CheckboxField,
  ErrorState,
  FormActions,
  Modal,
  TextAreaField,
  TextField,
  useToast,
} from "@pablozaiden/webapp/web";
import type {
  CreateWorkspaceSecretRequest,
  UpdateWorkspaceSecretRequest,
} from "@/contracts/schemas/workspace-secrets";
import {
  WORKSPACE_SECRET_NAME_MAX_LENGTH,
  WORKSPACE_SECRET_VALUE_MAX_LENGTH,
  type WorkspaceSecretMetadata,
} from "@/shared/workspace-secrets";
import {
  createWorkspaceSecret,
  getWorkspaceSecretValue,
  updateWorkspaceSecret,
} from "../../lib/workspace-secrets-api";
import { Button, PASSWORD_INPUT_PROPS } from "../common";

export interface WorkspaceSecretEditorModalProps {
  workspaceId: string;
  isOpen: boolean;
  secret: WorkspaceSecretMetadata | null;
  onClose: () => void;
  onSaved: (secret: WorkspaceSecretMetadata) => void;
}

function hasLineBreak(text: string): boolean {
  return text.includes("\n") || text.includes("\r");
}

export function WorkspaceSecretEditorModal({
  workspaceId,
  isOpen,
  secret,
  onClose,
  onSaved,
}: WorkspaceSecretEditorModalProps) {
  const toast = useToast();
  const isEditing = secret !== null;
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [multiline, setMultiline] = useState(false);
  const [showValue, setShowValue] = useState(false);
  const [loadedCurrentValue, setLoadedCurrentValue] = useState<string | null>(null);
  const [loadingValue, setLoadingValue] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const contextGenerationRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    contextGenerationRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    if (isOpen) {
      setName(secret?.name ?? "");
      setValue("");
      setMultiline(false);
      setShowValue(false);
      setLoadedCurrentValue(null);
      setLoadingValue(false);
      setSaving(false);
      setError(null);
    }
    return () => {
      contextGenerationRef.current += 1;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [isOpen, workspaceId, secret?.id, secret?.name]);

  const busy = saving || loadingValue;
  const valueHasLineBreak = hasLineBreak(value);

  async function handleLoadCurrentValue(): Promise<void> {
    if (!secret || busy) return;
    const generation = contextGenerationRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoadingValue(true);
    setError(null);
    try {
      const current = await getWorkspaceSecretValue(workspaceId, secret.id, controller.signal);
      if (contextGenerationRef.current !== generation || controller.signal.aborted) return;
      setLoadedCurrentValue(current.value);
      setValue(current.value);
      if (hasLineBreak(current.value)) {
        setMultiline(true);
      }
    } catch (failure) {
      if (contextGenerationRef.current !== generation || controller.signal.aborted) return;
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
      if (contextGenerationRef.current === generation && !controller.signal.aborted) {
        setLoadingValue(false);
      }
    }
  }

  function handleSingleLinePaste(event: ClipboardEvent<HTMLInputElement>): void {
    const pasted = event.clipboardData.getData("text");
    if (!hasLineBreak(pasted)) return;
    event.preventDefault();
    const target = event.currentTarget;
    const start = target.selectionStart ?? value.length;
    const end = target.selectionEnd ?? value.length;
    const nextValue = `${value.slice(0, start)}${pasted}${value.slice(end)}`;
    setValue(nextValue);
    setMultiline(true);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Enter a secret name.");
      return;
    }

    if (!isEditing && value.length === 0) {
      setError("Enter a secret value.");
      return;
    }

    if (isEditing) {
      const nameChanged = trimmedName !== secret.name;
      const valueChanged = loadedCurrentValue !== null
        ? value !== loadedCurrentValue
        : value.length > 0;

      if (loadedCurrentValue !== null && value.length === 0) {
        setError("Enter a secret value.");
        return;
      }

      if (!nameChanged && !valueChanged) {
        onClose();
        return;
      }

      const payload: UpdateWorkspaceSecretRequest = {};
      if (nameChanged) payload.name = trimmedName;
      if (valueChanged) payload.value = value;

      setSaving(true);
      setError(null);
      try {
        const saved = await updateWorkspaceSecret(workspaceId, secret.id, payload);
        toast.success("Secret updated.");
        onSaved(saved);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        setSaving(false);
      }
      return;
    }

    const payload: CreateWorkspaceSecretRequest = {
      name: trimmedName,
      value,
    };

    setSaving(true);
    setError(null);
    try {
      const saved = await createWorkspaceSecret(workspaceId, payload);
      toast.success("Secret added.");
      onSaved(saved);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  const formId = "workspace-secret-editor-form";

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={isEditing ? `Edit ${secret.name}` : "Add secret"}
      footer={
        <FormActions>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={formId} loading={saving} disabled={busy}>
            {isEditing ? "Save" : "Add"}
          </Button>
        </FormActions>
      }
    >
      <form id={formId} onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
        {error ? <ErrorState title="Secret error" description={error} /> : null}

        <TextField
          id="workspace-secret-name"
          label="Name"
          className="w-full font-mono"
          required
          autoFocus={!isEditing}
          maxLength={WORKSPACE_SECRET_NAME_MAX_LENGTH}
          placeholder="github-token"
          value={name}
          disabled={busy}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setName(event.currentTarget.value)}
        />

        <div className="space-y-2">
          {multiline ? (
            <TextAreaField
              id="workspace-secret-value"
              label="Value"
              className="w-full font-mono"
              rows={6}
              required={!isEditing}
              maxLength={WORKSPACE_SECRET_VALUE_MAX_LENGTH}
              placeholder={isEditing ? "Unchanged" : undefined}
              value={value}
              disabled={busy}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setValue(event.currentTarget.value)}
            />
          ) : (
            <TextField
              id="workspace-secret-value"
              label="Value"
              type={showValue ? "text" : "password"}
              className="w-full font-mono"
              required={!isEditing}
              maxLength={WORKSPACE_SECRET_VALUE_MAX_LENGTH}
              placeholder={isEditing ? "Unchanged" : undefined}
              value={value}
              disabled={busy}
              onPaste={handleSingleLinePaste}
              onChange={(event) => setValue(event.currentTarget.value)}
              {...PASSWORD_INPUT_PROPS}
            />
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <CheckboxField
              id="workspace-secret-multiline"
              label="Multiline"
              checked={multiline}
              disabled={busy || (multiline && valueHasLineBreak)}
              onChange={(event) => setMultiline(event.currentTarget.checked)}
            />

            <div className="flex items-center gap-1">
              {!multiline ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setShowValue((prev) => !prev)}
                >
                  {showValue ? "Hide" : "Show"}
                </Button>
              ) : null}
              {isEditing && loadedCurrentValue === null ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  loading={loadingValue}
                  disabled={busy}
                  onClick={() => void handleLoadCurrentValue()}
                >
                  Load value
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      </form>
    </Modal>
  );
}
