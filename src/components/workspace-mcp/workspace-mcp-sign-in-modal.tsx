/**
 * Interactive OAuth Sign-In modal for a workspace MCP server.
 * Supports PKCE (same-session redirect, unauthenticated confirmation code,
 * and manual paste-back) as well as OAuth Device Code Flow (RFC 8628).
 */

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  CodeValue,
  ErrorState,
  FormActions,
  LoadingState,
  Modal,
  SettingsFieldRow,
  TextField,
  useToast,
} from "@pablozaiden/webapp/web";
import type {
  WorkspaceMcpOAuthMode,
  WorkspaceMcpOAuthStartResult,
  WorkspaceMcpOAuthTransactionStatus,
  WorkspaceMcpServer,
} from "@/shared/workspace-mcp";
import { ApiError } from "../../lib/api-error";
import {
  cancelWorkspaceMcpOAuthTransaction,
  completeWorkspaceMcpOAuth,
  getWorkspaceMcpOAuthTransaction,
  startWorkspaceMcpOAuth,
} from "../../lib/workspace-mcp-api";
import { Badge, Button } from "../common";

export interface WorkspaceMcpSignInModalProps {
  workspaceId: string;
  server: WorkspaceMcpServer | null;
  onClose: () => void;
  onConnected: (server?: WorkspaceMcpServer) => void;
}

const CONFIRMATION_CODE_PATTERN = /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/i;

function supportsDeviceCodeFlow(server: WorkspaceMcpServer): boolean {
  const oauth = server.oauth;
  if (!oauth) return false;
  return Boolean(
    oauth.supportsDeviceCode
    || oauth.deviceAuthorizationEndpoint
    || oauth.tenantId,
  );
}

function classifyManualInput(
  raw: string,
  txState: WorkspaceMcpOAuthTransactionStatus["state"] | undefined,
): { confirmationCode?: string; pastedCallbackUrl?: string; authorizationCode?: string } {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed) || (trimmed.includes("code=") && trimmed.includes("?"))) {
    return { pastedCallbackUrl: trimmed };
  }
  if (txState === "awaiting_confirmation" || CONFIRMATION_CODE_PATTERN.test(trimmed)) {
    return { confirmationCode: trimmed };
  }
  return { authorizationCode: trimmed };
}

export function WorkspaceMcpSignInModal({
  workspaceId,
  server,
  onClose,
  onConnected,
}: WorkspaceMcpSignInModalProps) {
  const toast = useToast();
  const [mode, setMode] = useState<WorkspaceMcpOAuthMode>("authorization_code");
  const [starting, setStarting] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<WorkspaceMcpOAuthStartResult | null>(null);
  const [status, setStatus] = useState<WorkspaceMcpOAuthTransactionStatus | null>(null);
  const [manualInput, setManualInput] = useState("");
  const activeTxRef = useRef<{ serverId: string; transactionId: string } | null>(null);
  const completedRef = useRef(false);
  const startSeqRef = useRef(0);

  const canUseDeviceCode = Boolean(
    session?.supportsDeviceCode
    || (server ? supportsDeviceCodeFlow(server) : false),
  );

  async function cancelActiveTransaction(): Promise<void> {
    const active = activeTxRef.current;
    activeTxRef.current = null;
    if (!active || completedRef.current) return;
    try {
      await cancelWorkspaceMcpOAuthTransaction(workspaceId, active.serverId, active.transactionId);
    } catch {
      // Best-effort cleanup when closing or switching sign-in mode.
    }
  }

  async function beginFlow(targetServer: WorkspaceMcpServer, nextMode: WorkspaceMcpOAuthMode): Promise<void> {
    const seq = ++startSeqRef.current;
    await cancelActiveTransaction();
    if (startSeqRef.current !== seq) return;
    completedRef.current = false;
    setMode(nextMode);
    setStarting(true);
    setError(null);
    setSession(null);
    setStatus(null);
    setManualInput("");
    try {
      const started = await startWorkspaceMcpOAuth(workspaceId, targetServer.id, { mode: nextMode });
      if (startSeqRef.current !== seq) {
        void cancelWorkspaceMcpOAuthTransaction(workspaceId, targetServer.id, started.transactionId).catch(() => {});
        return;
      }
      activeTxRef.current = { serverId: targetServer.id, transactionId: started.transactionId };
      setSession(started);
      setStatus({
        transactionId: started.transactionId,
        serverId: targetServer.id,
        workspaceId,
        mode: started.mode,
        state: "pending",
        expiresAt: started.expiresAt,
      });
    } catch (failure) {
      if (startSeqRef.current !== seq) return;
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (startSeqRef.current === seq) {
        setStarting(false);
      }
    }
  }

  useEffect(() => {
    if (!server) {
      startSeqRef.current += 1;
      void cancelActiveTransaction();
      setSession(null);
      setStatus(null);
      setError(null);
      setManualInput("");
      return;
    }
    void beginFlow(server, "authorization_code");
    return () => {
      startSeqRef.current += 1;
      void cancelActiveTransaction();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, server?.id]);

  useEffect(() => {
    if (!server || !session) return;
    if (status && (status.state === "completed" || status.state === "failed" || status.state === "expired" || status.state === "cancelled")) {
      return;
    }
    const intervalMs = Math.max(2000, Math.min((session.intervalSeconds ?? 2) * 1000, 5000));
    let cancelled = false;

    function failSignIn(message: string): void {
      activeTxRef.current = null;
      setSession(null);
      setError(message);
    }

    const timer = window.setInterval(async () => {
      try {
        const next = await getWorkspaceMcpOAuthTransaction(
          workspaceId,
          server.id,
          session.transactionId,
        );
        if (cancelled || activeTxRef.current?.transactionId !== session.transactionId) return;
        setStatus(next);
        if (next.state === "completed") {
          completedRef.current = true;
          activeTxRef.current = null;
          toast.success(`${server.name} connected.`);
          onConnected(next.server);
          onClose();
        } else if (next.state === "failed" || next.state === "expired") {
          failSignIn(next.error ?? (next.state === "expired" ? "Sign-in expired." : "Sign-in failed."));
        }
      } catch (failure) {
        if (cancelled || activeTxRef.current?.transactionId !== session.transactionId) return;
        if (failure instanceof ApiError && failure.status === 404) {
          failSignIn(failure.message);
        }
        // Transient failures retry on the next poll.
      }
    }, intervalMs);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [workspaceId, server, session, status?.state, onConnected, onClose, toast]);

  async function handleCopy(value: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copied.`);
    } catch {
      toast.error(`Could not copy ${label.toLowerCase()}.`);
    }
  }

  async function handleCompleteManual(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!server || !session || completing) return;
    const trimmed = manualInput.trim();
    if (!trimmed) return;
    setCompleting(true);
    setError(null);
    try {
      const payload = classifyManualInput(trimmed, status?.state);
      const updated = await completeWorkspaceMcpOAuth(workspaceId, server.id, {
        transactionId: session.transactionId,
        ...payload,
      });
      completedRef.current = true;
      activeTxRef.current = null;
      toast.success(`${server.name} connected.`);
      onConnected(updated);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setCompleting(false);
    }
  }

  function handleClose(): void {
    startSeqRef.current += 1;
    void cancelActiveTransaction();
    onClose();
  }

  const verificationLink = session?.verificationUriComplete ?? session?.verificationUri ?? null;

  return (
    <Modal
      isOpen={Boolean(server)}
      onClose={handleClose}
      title={server ? `Sign in to ${server.name}` : "Sign in"}
      footer={
        <FormActions>
          {server && canUseDeviceCode ? (
            <Button
              type="button"
              variant="ghost"
              disabled={starting || completing}
              onClick={() => void beginFlow(
                server,
                mode === "authorization_code" ? "device_code" : "authorization_code",
              )}
            >
              {mode === "authorization_code" ? "Use Device Code" : "Use Sign-In Link"}
            </Button>
          ) : null}
          <Button type="button" variant="ghost" onClick={handleClose} disabled={completing}>
            Cancel
          </Button>
        </FormActions>
      }
    >
      <div className="space-y-4">
        {error ? <ErrorState title="Sign-in failed" description={error} /> : null}
        {starting ? <LoadingState title="Preparing sign-in" /> : null}

        {!starting && session && session.mode === "authorization_code" && session.authorizationUrl ? (
          <>
            <SettingsFieldRow
              title="Status"
              content={
                <Badge
                  variant={status?.state === "awaiting_confirmation" ? "warning" : "info"}
                  appearance="text"
                >
                  {status?.state === "awaiting_confirmation" ? "Enter confirmation code" : "Waiting for sign-in"}
                </Badge>
              }
            />

            <SettingsFieldRow
              title="Sign-in link"
              content={
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    onClick={() => window.open(session.authorizationUrl, "_blank", "noopener,noreferrer")}
                  >
                    Open Sign-In
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => void handleCopy(session.authorizationUrl!, "Sign-in link")}
                  >
                    Copy Sign-In Link
                  </Button>
                </div>
              }
            />

            <form
              onSubmit={(event) => void handleCompleteManual(event)}
              className="flex flex-wrap items-end gap-2"
            >
              <div className="min-w-0 flex-1">
                <TextField
                  label={status?.state === "awaiting_confirmation"
                    ? "Confirmation code"
                    : "Confirmation code, redirect URL, or code"}
                  value={manualInput}
                  onChange={(event) => setManualInput(event.target.value)}
                  placeholder={status?.state === "awaiting_confirmation"
                    ? "XXXX-XXXX"
                    : "XXXX-XXXX or https://..."}
                  disabled={completing}
                  autoComplete="off"
                />
              </div>
              <Button
                type="submit"
                disabled={completing || !manualInput.trim()}
                loading={completing}
              >
                Complete Sign-In
              </Button>
            </form>
          </>
        ) : null}

        {!starting && session && session.mode === "device_code" ? (
          <>
            <SettingsFieldRow
              title="Status"
              content={
                <Badge variant="info" appearance="text">
                  Waiting for device sign-in
                </Badge>
              }
            />

            {session.userCode ? (
              <SettingsFieldRow
                title="Device code"
                content={<CodeValue value={session.userCode} />}
              />
            ) : null}

            {verificationLink ? (
              <SettingsFieldRow
                title="Verification page"
                content={
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      onClick={() => window.open(verificationLink, "_blank", "noopener,noreferrer")}
                    >
                      Open Verification Page
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => void handleCopy(verificationLink, "Verification link")}
                    >
                      Copy Link
                    </Button>
                  </div>
                }
              />
            ) : null}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
