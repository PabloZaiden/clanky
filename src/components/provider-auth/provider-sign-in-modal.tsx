/**
 * Interactive provider sign-in modal supporting official flows for
 * GitHub Copilot (device code / GHEC), Codex (ChatGPT device code / API key),
 * and OpenCode 2 (integration OAuth / API key).
 */

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  CodeValue,
  ErrorState,
  FormActions,
  LoadingState,
  Modal,
  SelectField,
  TextField,
} from "@pablozaiden/webapp/web";
import {
  getExecutionHostSourceId,
  type ExecutionHostRef,
} from "@/shared/execution-host";
import type {
  ProviderAuthSessionSnapshot,
  ProviderAuthSignInMethod,
  ProviderAuthStatus,
  StartProviderAuthSessionRequest,
} from "@/shared/provider-auth";
import { getAgentProviderLabel } from "../../constants/agent-providers";
import { ApiError, isApiErrorCode } from "../../lib/api-error";
import {
  cancelProviderAuthSession,
  pollProviderAuthSession,
  startProviderAuthSession,
  submitProviderAuthSessionInput,
} from "../../lib/provider-auth-api";
import { Badge, Button } from "../common";

export interface ProviderSignInModalProps {
  host: ExecutionHostRef;
  hostName?: string;
  providerStatus: ProviderAuthStatus | null;
  onClose: () => void;
  onCompleted: (providerID: ProviderAuthStatus["providerID"]) => void;
}

const TERMINAL_STATES = new Set(["completed", "failed", "expired", "cancelled"]);

export function ProviderSignInModal({
  host,
  hostName,
  providerStatus,
  onClose,
  onCompleted,
}: ProviderSignInModalProps) {
  const [method, setMethod] = useState<ProviderAuthSignInMethod | null>(null);
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<ProviderAuthSessionSnapshot | null>(null);
  const [ghecHost, setGhecHost] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [stepInput, setStepInput] = useState("");
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [integrationId, setIntegrationId] = useState("");
  const [integrationMethodId, setIntegrationMethodId] = useState("");

  const activeSessionIdRef = useRef<string | null>(null);
  const completedRef = useRef(false);
  const startSeqRef = useRef(0);
  const hostSourceId = getExecutionHostSourceId(host);

  const signInChoice = providerStatus?.providerID === "copilot"
    ? {
        device: { providerID: "copilot", method: "copilot_github_device_code" },
        deviceLabel: "GitHub.com",
        alternateMethod: "copilot_ghec_device_code",
        alternateLabel: "GitHub Enterprise Cloud",
      } as const
    : providerStatus?.providerID === "codex"
      ? {
          device: { providerID: "codex", method: "codex_chatgpt_device_code" },
          deviceLabel: "ChatGPT Device Code",
          alternateMethod: "codex_api_key",
          alternateLabel: "OpenAI API Key",
        } as const
      : providerStatus?.providerID === "grok"
        ? {
            device: { providerID: "grok", method: "grok_device_code" },
            deviceLabel: "xAI Device Code",
            alternateMethod: "grok_api_key",
            alternateLabel: "xAI API Key",
          } as const
        : null;

  const openCodeIntegrations = useMemo(
    () => (providerStatus?.integrations ?? []).filter((entry) => entry.methods.length > 0),
    [providerStatus?.integrations],
  );
  const selectedIntegration = useMemo(
    () => openCodeIntegrations.find((entry) => entry.id === integrationId) ?? openCodeIntegrations[0] ?? null,
    [integrationId, openCodeIntegrations],
  );
  const selectedIntegrationMethod = useMemo(
    () => selectedIntegration?.methods.find((entry) => entry.id === integrationMethodId)
      ?? selectedIntegration?.methods[0]
      ?? null,
    [integrationMethodId, selectedIntegration],
  );

  async function cancelActiveSession(
    options: { invalidatePendingStart?: boolean } = {},
  ): Promise<void> {
    if (options.invalidatePendingStart !== false) {
      startSeqRef.current += 1;
      setStarting(false);
    }
    const sessionId = activeSessionIdRef.current;
    activeSessionIdRef.current = null;
    if (!sessionId || completedRef.current) return;
    try {
      await cancelProviderAuthSession(host, sessionId);
    } catch {
      // Best-effort cleanup when closing or switching methods.
    }
  }

  function handleCompletedSnapshot(next: ProviderAuthSessionSnapshot): void {
    if (completedRef.current) return;
    completedRef.current = true;
    activeSessionIdRef.current = null;
    setSnapshot(next);
    onCompleted(next.providerID);
    onClose();
  }

  function applySnapshot(next: ProviderAuthSessionSnapshot): void {
    if (next.state === "completed") {
      handleCompletedSnapshot(next);
      return;
    }
    if (TERMINAL_STATES.has(next.state)) {
      activeSessionIdRef.current = null;
    } else {
      activeSessionIdRef.current = next.sessionId;
    }
    setSnapshot(next);
    if (next.state === "account_selection" && next.accounts?.length) {
      const accounts = next.accounts;
      setSelectedAccountId((current) =>
        accounts.some((entry) => entry.id === current) ? current : accounts[0]!.id,
      );
    }
    if (next.state === "failed" || next.state === "expired") {
      setError(next.error ?? "Provider sign-in failed.");
    }
  }

  async function launchSession(request: StartProviderAuthSessionRequest): Promise<void> {
    const seq = ++startSeqRef.current;
    await cancelActiveSession({ invalidatePendingStart: false });
    if (startSeqRef.current !== seq) return;
    completedRef.current = false;
    setStarting(true);
    setError(null);
    setSnapshot(null);
    setStepInput("");
    setSelectedAccountId("");
    try {
      const started = await startProviderAuthSession(host, request);
      if (startSeqRef.current !== seq) {
        if (!TERMINAL_STATES.has(started.state)) {
          void cancelProviderAuthSession(host, started.sessionId).catch(() => {});
        }
        return;
      }
      applySnapshot(started);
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
    setMethod(signInChoice?.device.method ?? null);
    setSnapshot(null);
    setError(null);
    setApiKey("");
    setGhecHost("");
    setStepInput("");
    if (!providerStatus) {
      void cancelActiveSession();
      return;
    }

    setStarting(false);
    if (providerStatus.providerID === "opencode") {
      const first = openCodeIntegrations[0];
      setIntegrationId(first?.id ?? "");
      setIntegrationMethodId(first?.methods[0]?.id ?? "");
    } else if (signInChoice) {
      void launchSession(signInChoice.device);
    }

    return () => {
      void cancelActiveSession();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host.kind, hostSourceId, providerStatus?.providerID]);

  useEffect(() => {
    if (!providerStatus || !snapshot) return;
    if (
      TERMINAL_STATES.has(snapshot.state)
      || snapshot.state === "input_required"
      || snapshot.state === "consent_required"
      || snapshot.state === "account_selection"
      || snapshot.state === "code_input"
    ) {
      return;
    }

    const intervalMs = Math.max(1500, Math.min((snapshot.intervalSeconds ?? 3) * 1000, 5000));
    let stopped = false;

    const timer = window.setInterval(() => {
      if (stopped || completedRef.current) return;
      void pollProviderAuthSession(host, snapshot.sessionId)
        .then((next) => {
          if (stopped) return;
          applySnapshot(next);
        })
        .catch((failure) => {
          if (stopped) return;
          if (
            isApiErrorCode(failure, "provider_auth_session_not_found")
            || (failure instanceof ApiError && failure.status === 404)
          ) {
            stopped = true;
            window.clearInterval(timer);
            activeSessionIdRef.current = null;
            const message = failure instanceof Error
              ? failure.message
              : "The provider sign-in session has expired.";
            setSnapshot({
              ...snapshot,
              state: "expired",
              error: message,
            });
            setError(message);
          }
          // Other transient poll errors retry on the next tick.
        });
    }, intervalMs);

    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host.kind, hostSourceId, providerStatus?.providerID, snapshot?.sessionId, snapshot?.state]);

  async function submitInputWithReconciliation(
    current: ProviderAuthSessionSnapshot,
    payload: Parameters<typeof submitProviderAuthSessionInput>[2],
    clearStepInput: boolean,
  ): Promise<void> {
    setSubmitting(true);
    setError(null);
    try {
      const next = await submitProviderAuthSessionInput(host, current.sessionId, payload);
      if (clearStepInput) setStepInput("");
      applySnapshot(next);
    } catch (failure) {
      const isClientRejection = failure instanceof ApiError
        && failure.status >= 400
        && failure.status < 500;
      if (!isClientRejection) {
        try {
          const reconciled = await pollProviderAuthSession(host, current.sessionId);
          if (reconciled.state !== current.state || TERMINAL_STATES.has(reconciled.state)) {
            if (clearStepInput) setStepInput("");
            applySnapshot(reconciled);
            return;
          }
        } catch {
          // Fall through to report the original submission failure.
        }
      }
      if (
        isApiErrorCode(failure, "provider_auth_session_not_found")
        || (failure instanceof ApiError && failure.status === 404)
      ) {
        activeSessionIdRef.current = null;
        const message = failure instanceof Error
          ? failure.message
          : "The provider sign-in session has expired.";
        setSnapshot({
          ...current,
          state: "expired",
          error: message,
        });
        setError(message);
        return;
      }
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStepSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!snapshot) return;
    const payload = snapshot.state === "account_selection"
      ? { accountId: selectedAccountId }
      : { input: stepInput.trim() };
    await submitInputWithReconciliation(snapshot, payload, true);
  }

  async function handleConsentDecision(consent: "allow" | "deny"): Promise<void> {
    if (!snapshot) return;
    await submitInputWithReconciliation(snapshot, { consent }, false);
  }

  async function handleCredentialFormSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!providerStatus) return;

    if (providerStatus.providerID === "copilot" && method === "copilot_ghec_device_code") {
      await launchSession({
        providerID: "copilot",
        method: "copilot_ghec_device_code",
        ...(ghecHost.trim() ? { host: ghecHost.trim() } : {}),
      });
      return;
    }

    if (providerStatus.providerID === "codex" && method === "codex_api_key") {
      if (!apiKey.trim()) return;
      await launchSession({
        providerID: "codex",
        method: "codex_api_key",
        apiKey: apiKey.trim(),
      });
      return;
    }

    if (providerStatus.providerID === "grok" && method === "grok_api_key") {
      if (!apiKey.trim()) return;
      await launchSession({
        providerID: "grok",
        method: "grok_api_key",
        apiKey: apiKey.trim(),
      });
      return;
    }

    if (providerStatus.providerID === "opencode" && selectedIntegration && selectedIntegrationMethod) {
      if (selectedIntegrationMethod.type === "api") {
        if (!apiKey.trim()) return;
        await launchSession({
          providerID: "opencode",
          method: "opencode_api_key",
          integrationId: selectedIntegration.id,
          apiKey: apiKey.trim(),
        });
      } else {
        await launchSession({
          providerID: "opencode",
          method: "opencode_oauth",
          integrationId: selectedIntegration.id,
          methodId: selectedIntegrationMethod.id,
        });
      }
    }
  }

  const providerLabel = providerStatus ? getAgentProviderLabel(providerStatus.providerID) : "";
  const title = hostName ? `Sign in to ${providerLabel} on ${hostName}` : `Sign in to ${providerLabel}`;

  function handleCancel(): void {
    void cancelActiveSession();
    onClose();
  }

  const cancelButton = (
    <Button type="button" variant="ghost" onClick={handleCancel}>
      Cancel
    </Button>
  );

  return (
    <Modal
      isOpen={Boolean(providerStatus)}
      onClose={handleCancel}
      title={title}
    >
      {providerStatus ? (
        <div className="space-y-4">
          {signInChoice ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={method === signInChoice.device.method ? "primary" : "ghost"}
                onClick={() => {
                  setMethod(signInChoice.device.method);
                  void launchSession(signInChoice.device);
                }}
              >
                {signInChoice.deviceLabel}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={method === signInChoice.alternateMethod ? "primary" : "ghost"}
                onClick={() => {
                  void cancelActiveSession();
                  setSnapshot(null);
                  setError(null);
                  setMethod(signInChoice.alternateMethod);
                }}
              >
                {signInChoice.alternateLabel}
              </Button>
            </div>
          ) : null}

          {error ? <ErrorState description={error} /> : null}

          {starting ? <LoadingState title="Starting sign-in" /> : null}

          {!starting && !snapshot && providerStatus.providerID === "copilot" && method === "copilot_ghec_device_code" ? (
            <form onSubmit={(event) => void handleCredentialFormSubmit(event)} className="space-y-4">
              <TextField
                id="provider-auth-ghec-host"
                label="Enterprise host"
                value={ghecHost}
                onChange={(event) => setGhecHost(event.target.value)}
                placeholder="tenant.ghe.com"
                required
              />
              <FormActions>
                <Button type="button" variant="ghost" onClick={onClose}>
                  Cancel
                </Button>
                <Button type="submit" disabled={!ghecHost.trim()}>
                  Start Device Code
                </Button>
              </FormActions>
            </form>
          ) : null}

          {!starting && !snapshot && providerStatus.providerID === "codex" && method === "codex_api_key" ? (
            <form onSubmit={(event) => void handleCredentialFormSubmit(event)} className="space-y-4">
              <TextField
                id="provider-auth-codex-api-key"
                label="OpenAI API key"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder="sk-..."
                autoComplete="off"
                required
              />
              <FormActions>
                <Button type="button" variant="ghost" onClick={onClose}>
                  Cancel
                </Button>
                <Button type="submit" disabled={!apiKey.trim()}>
                  Save API Key
                </Button>
              </FormActions>
            </form>
          ) : null}

          {!starting && !snapshot && providerStatus.providerID === "grok" && method === "grok_api_key" ? (
            <form onSubmit={(event) => void handleCredentialFormSubmit(event)} className="space-y-4">
              <TextField
                id="provider-auth-grok-api-key"
                label="xAI API key"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder="xai-..."
                autoComplete="off"
                required
              />
              <FormActions>
                <Button type="button" variant="ghost" onClick={onClose}>
                  Cancel
                </Button>
                <Button type="submit" disabled={!apiKey.trim()}>
                  Save API Key
                </Button>
              </FormActions>
            </form>
          ) : null}

          {!starting && !snapshot && providerStatus.providerID === "opencode" ? (
            openCodeIntegrations.length === 0 ? (
              <ErrorState description="No sign-in integrations reported by OpenCode 2 on this server." />
            ) : (
              <form onSubmit={(event) => void handleCredentialFormSubmit(event)} className="space-y-4">
                <SelectField
                  id="provider-auth-opencode-integration"
                  label="Integration"
                  value={selectedIntegration?.id ?? ""}
                  onChange={(event) => {
                    const nextId = event.target.value;
                    setIntegrationId(nextId);
                    const nextIntegration = openCodeIntegrations.find((entry) => entry.id === nextId);
                    setIntegrationMethodId(nextIntegration?.methods[0]?.id ?? "");
                    setApiKey("");
                  }}
                >
                  {openCodeIntegrations.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.connected ? `${entry.name} (Connected)` : entry.name}
                    </option>
                  ))}
                </SelectField>
                {selectedIntegration && selectedIntegration.methods.length > 1 ? (
                  <SelectField
                    id="provider-auth-opencode-method"
                    label="Method"
                    value={selectedIntegrationMethod?.id ?? ""}
                    onChange={(event) => {
                      setIntegrationMethodId(event.target.value);
                      setApiKey("");
                    }}
                  >
                    {selectedIntegration.methods.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.label}
                      </option>
                    ))}
                  </SelectField>
                ) : null}
                {selectedIntegrationMethod?.type === "api" ? (
                  <TextField
                    id="provider-auth-opencode-api-key"
                    label="API key"
                    type="password"
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    autoComplete="off"
                    required
                  />
                ) : null}
                <FormActions>
                  <Button type="button" variant="ghost" onClick={onClose}>
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={selectedIntegrationMethod?.type === "api" && !apiKey.trim()}
                  >
                    {selectedIntegrationMethod?.type === "api" ? "Save API Key" : "Continue"}
                  </Button>
                </FormActions>
              </form>
            )
          ) : null}

          {!starting && snapshot && snapshot.state === "device_code" ? (
            <div className="space-y-4">
              {snapshot.userCode ? (
                <div className="space-y-1">
                  <div className="text-sm font-medium">Verification code</div>
                  <CodeValue value={snapshot.userCode} />
                </div>
              ) : null}
              {snapshot.instructions ? (
                <div className="text-sm">{snapshot.instructions}</div>
              ) : null}
              {snapshot.verificationUrl ? (
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    onClick={() => window.open(snapshot.verificationUrl!, "_blank", "noopener,noreferrer")}
                  >
                    Open Verification Page
                  </Button>
                  <Badge variant="warning">Waiting for authorization</Badge>
                </div>
              ) : null}
              <FormActions>
                {cancelButton}
              </FormActions>
            </div>
          ) : null}

          {!starting && snapshot && (snapshot.state === "code_input" || snapshot.state === "input_required") ? (
            <form onSubmit={(event) => void handleStepSubmit(event)} className="space-y-4">
              {snapshot.verificationUrl ? (
                <div>
                  <Button
                    type="button"
                    onClick={() => window.open(snapshot.verificationUrl!, "_blank", "noopener,noreferrer")}
                  >
                    Open Authorization Page
                  </Button>
                </div>
              ) : null}
              {snapshot.instructions ? (
                <div className="text-sm">{snapshot.instructions}</div>
              ) : null}
              <TextField
                id="provider-auth-step-input"
                label={snapshot.prompt ?? (snapshot.state === "code_input" ? "Authorization code" : "Input")}
                value={stepInput}
                onChange={(event) => setStepInput(event.target.value)}
                autoComplete="off"
                required
              />
              <FormActions>
                {cancelButton}
                <Button type="submit" loading={submitting} disabled={!stepInput.trim()}>
                  Submit
                </Button>
              </FormActions>
            </form>
          ) : null}

          {!starting && snapshot && snapshot.state === "consent_required" ? (
            <div className="space-y-4">
              <div className="text-sm font-medium">
                {snapshot.prompt ?? "Store credentials in plaintext on this execution host?"}
              </div>
              <FormActions>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={submitting}
                  onClick={() => void handleConsentDecision("deny")}
                >
                  Decline
                </Button>
                <Button
                  type="button"
                  loading={submitting}
                  onClick={() => void handleConsentDecision("allow")}
                >
                  Allow Plaintext Storage
                </Button>
              </FormActions>
            </div>
          ) : null}

          {!starting && snapshot && snapshot.state === "account_selection" ? (
            <form onSubmit={(event) => void handleStepSubmit(event)} className="space-y-4">
              <SelectField
                id="provider-auth-account-choice"
                label="Account"
                value={selectedAccountId}
                onChange={(event) => setSelectedAccountId(event.target.value)}
              >
                {(snapshot.accounts ?? []).map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
              </SelectField>
              <FormActions>
                {cancelButton}
                <Button type="submit" loading={submitting} disabled={!selectedAccountId}>
                  Continue
                </Button>
              </FormActions>
            </form>
          ) : null}

          {!starting && snapshot && snapshot.state === "pending" ? (
            <LoadingState title="Waiting for sign-in" />
          ) : null}

          {!starting && snapshot && (snapshot.state === "failed" || snapshot.state === "expired") ? (
            <FormActions>
              <Button type="button" variant="ghost" onClick={onClose}>
                Close
              </Button>
              <Button
                type="button"
                onClick={() => {
                  setSnapshot(null);
                  setError(null);
                  if (providerStatus.providerID === "copilot" && method === "copilot_github_device_code") {
                    void launchSession({ providerID: "copilot", method: "copilot_github_device_code" });
                  } else if (providerStatus.providerID === "codex" && method === "codex_chatgpt_device_code") {
                    void launchSession({ providerID: "codex", method: "codex_chatgpt_device_code" });
                  } else if (providerStatus.providerID === "grok" && method === "grok_device_code") {
                    void launchSession({ providerID: "grok", method: "grok_device_code" });
                  }
                }}
              >
                Try Again
              </Button>
            </FormActions>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
