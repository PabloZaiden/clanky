import { useRef, useState } from "react";
import { useToast } from "@pablozaiden/webapp/web";
import type { Chat } from "@/shared";
import type { HarnessInputAdmission, HarnessInputReceipt } from "@/shared/harness-control";
import { apiRequest } from "../lib/api-client";
import {
  formatReconciliationError,
  getEffectiveHarnessInputAdmission,
  RetryReconciliationButton,
  useHarnessInputReconciliation,
  useResetHarnessInputReconciliation,
} from "./harness-input-reconciliation";

export function HarnessInputActions({
  entityId,
  inputId,
  canSteer,
  receipt,
  onUpdated,
  onChatSnapshot,
}: {
  entityId: string;
  inputId: string;
  canSteer: boolean;
  receipt?: HarnessInputReceipt;
  onUpdated: () => Promise<void>;
  onChatSnapshot?: (chat: Chat) => void;
}) {
  const toast = useToast();
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const reconciliation = useHarnessInputReconciliation(inputId);
  const resetReconciliation = useResetHarnessInputReconciliation();
  const admission = getEffectiveHarnessInputAdmission(reconciliation?.admission, receipt?.admission);
  const recovering = admission?.status === "unknown" || admission?.status === "accepted";
  const delivered = admission?.status === "delivered";
  const rejected = admission?.status === "rejected";
  if ((delivered && !reconciliation?.error)
    || (!recovering && !canSteer && !rejected && !reconciliation?.error)) return null;

  async function submit(): Promise<void> {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    try {
      const response = await apiRequest<{ admission: HarnessInputAdmission; chat?: Chat }>(
        `/api/chats/${encodeURIComponent(entityId)}/queued-messages/${encodeURIComponent(inputId)}/steer`,
        { method: "POST", action: "Steer queued input" },
      );
      resetReconciliation(inputId);
      if (onChatSnapshot) {
        if (!response.chat) throw new Error("Chat steering response did not include an updated chat.");
        onChatSnapshot(response.chat);
      }
      await onUpdated();
    } catch (inputError) {
      toast.error(String(inputError));
      await onUpdated();
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {reconciliation?.error && (
        <span
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="text-amber-700 dark:text-amber-300"
        >
          {formatReconciliationError(reconciliation.error, delivered)}
        </span>
      )}
      {recovering && (
        <span role="status" aria-live="polite" aria-atomic="true" className="text-amber-700 dark:text-amber-300">
          Admitting
        </span>
      )}
      {delivered && (
        <span role="status" aria-live="polite" aria-atomic="true" className="text-amber-700 dark:text-amber-300">
          Steered
        </span>
      )}
      {rejected && !reconciliation?.error && (
        <span role="status" aria-live="polite" aria-atomic="true" className="text-amber-700 dark:text-amber-300">
          Steering was not admitted.
        </span>
      )}
      <RetryReconciliationButton inputId={inputId} error={reconciliation?.error} />
      {!recovering && !delivered && canSteer && (
        <button
          type="button"
          disabled={pending}
          onClick={() => void submit()}
          className="font-medium text-gray-500 underline decoration-dotted underline-offset-2 hover:text-gray-900 disabled:opacity-50 dark:text-gray-400 dark:hover:text-gray-100"
        >
          {pending ? "Admitting" : "Steer"}
        </button>
      )}
    </div>
  );
}
