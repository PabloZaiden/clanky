import { useId, useMemo, useState } from "react";
import { Button, PreviewIcon, StatusBadge, TerminalIcon } from "../common";
import { DestinationSection } from "./destination-section";
import {
  ActionMenu,
  ConfirmDialog,
  ErrorState,
  LoadingState,
  Panel,
  SelectField,
  TextField,
  useHeaderActions,
  useToast,
  type ActionMenuItem,
} from "@pablozaiden/webapp/web";
import {
  usePreviewSessions,
  type PreviewSessionScope,
} from "../../hooks";
import { writeTextToClipboard } from "../../utils";
import { getExecutionHostSourceId } from "@/shared";
import { getClientSession } from "../../platform/web/client-session";
import {
  nativePreviewAction,
  startNativePreview,
} from "../../platform/web/native-previews";
import { useNativePreviews } from "../../hooks/useNativePreviews";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";

function formatDateTime(value?: string): string {
  if (!value) {
    return "Not connected";
  }
  return new Date(value).toLocaleString();
}

function RemotePortField({ value, onChange, required }: {
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  return (
    <div className="w-24 max-w-full">
      <TextField
        label="Remote port"
        inputMode="numeric"
        maxLength={5}
        required={required}
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/[^0-9]/g, "").slice(0, 5))}
      />
    </div>
  );
}

export interface PreviewSessionsViewProps {
  scope: PreviewSessionScope;
  buildCommand: (port: string) => string;
  showHeaderAction?: boolean;
}

export function PreviewSessionsView({
  scope,
  buildCommand,
  showHeaderAction = false,
}: PreviewSessionsViewProps) {
  const formId = useId();
  const readOnly = useWorkspaceReadOnly();
  const [port, setPort] = useState("3000");
  const [path, setPath] = useState("/");
  const [protocol, setProtocol] = useState("http");
  const [starting, setStarting] = useState(false);
  const [showCommand, setShowCommand] = useState(false);
  const [pendingClose, setPendingClose] = useState<{ kind: "native" | "remote"; id: string } | null>(null);
  const toast = useToast();
  const { previews, loading, error, closePreview } = usePreviewSessions(scope);
  const command = useMemo(() => buildCommand(port), [buildCommand, port]);
  const native = useNativePreviews();
  const nativeAvailable = native.platform !== undefined && !getClientSession().demo;
  useHeaderActions({
    primary: showHeaderAction && nativeAvailable && !readOnly ? [{
      id: "start-preview",
      label: "Start Preview",
      systemImage: "play",
      form: formId,
      loading: starting,
    }] : undefined,
  });
  const target = scope.kind === "workspace"
    ? { kind: "workspace" as const, reference: scope.workspaceId }
    : { kind: "server" as const, reference: getExecutionHostSourceId(scope.executionHost) };
  const localPreviews = native.previews.filter(
    (preview) => preview.target.kind === target.kind && preview.target.reference === target.reference,
  );
  const otherPreviews = nativeAvailable
    ? previews.filter((preview) => !native.previews.some((local) => local.previewId === preview.config.id))
    : previews;

  async function localAction(type: "open" | "close", id: string) {
    try {
      await nativePreviewAction(type, id);
    } catch (error) {
      toast.error(`Unable to ${type} preview: ${String(error)}`);
    }
  }

  async function startPreview() {
    if (starting) return;
    setStarting(true);
    try {
      if (protocol !== "http" && protocol !== "https") throw new Error("Choose HTTP or HTTPS.");
      const preview = await startNativePreview({
        target, port: Number(port), path: path.trim() || "/", protocol,
      });
      await localAction("open", preview.id);
    } catch (error) {
      toast.error(`Unable to start preview: ${String(error)}`);
    } finally {
      setStarting(false);
    }
  }

  async function copyCommand() {
    try {
      await writeTextToClipboard(command);
      toast.success("Preview command copied");
    } catch (err) {
      toast.error(`Failed to copy command: ${String(err)}`);
    }
  }

  async function copyUrl(url: string) {
    try {
      await writeTextToClipboard(url);
      toast.success("Preview URL copied");
    } catch (err) {
      toast.error(`Failed to copy URL: ${String(err)}`);
    }
  }

  async function confirmClosePreview() {
    const preview = pendingClose;
    setPendingClose(null);
    if (preview?.kind === "native") {
      await localAction("close", preview.id);
    } else if (preview) {
      await closePreview(preview.id);
    }
  }

  return (
    <div className="mx-auto min-w-0 max-w-[960px] space-y-5">
      {nativeAvailable ? (
        <Panel title="Preview on this device">
          <div className="space-y-4">
            <form id={formId} className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
              event.preventDefault();
              void startPreview();
            }}>
              <RemotePortField value={port} onChange={setPort} required />
              <TextField label="Initial path" required value={path}
                onChange={(event) => setPath(event.target.value)} className="min-w-0 flex-1" />
              <SelectField label="Upstream" value={protocol}
                onChange={(event) => setProtocol(event.target.value)}>
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
              </SelectField>
              <Button type="submit" size="sm" disabled={starting}>
                {starting ? "Starting..." : "Start preview"}
              </Button>
            </form>
            {native.error ? <ErrorState title="Unable to read local previews" description={native.error} /> : null}
            {localPreviews.map((preview) => (
              <div key={preview.id} className="space-y-2 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge variant={preview.status === "active" ? "success" : "default"}>
                        {preview.status}
                      </StatusBadge>
                      <span className="font-mono text-sm">{preview.protocol}://localhost:{preview.port}</span>
                    </div>
                    {preview.url ? <div className="break-all font-mono text-xs text-gray-500 dark:text-gray-400">{preview.url}</div> : null}
                    {preview.error ? <p className="break-words text-sm text-red-600 dark:text-red-400">{preview.error}</p> : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" disabled={preview.status !== "active"} onClick={() => void localAction("open", preview.id)}>Open</Button>
                    <ActionMenu ariaLabel="Local preview actions" triggerVariant="ghost" triggerSize="compact" items={[
                      ...(preview.status === "active" && preview.url ? [{
                        id: "copy", label: "Copy URL", onAction: () => void copyUrl(preview.url!),
                      }] : []),
                      { id: "close", label: "Close", destructive: true, onAction: () => setPendingClose({ kind: "native", id: preview.id }) },
                    ] satisfies ActionMenuItem[]} />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Panel>
      ) : null}
      <DestinationSection
        title={scope.kind === "server" ? "Previews" : "Active previews"}
        icon={<PreviewIcon />}
      >
        <div className="flex min-h-[57px] flex-wrap items-center justify-end gap-x-3 px-2.5">
          {!loading && !error && otherPreviews.length === 0 ? (
            <p role="status" className="mr-auto">{nativeAvailable ? "No other active previews" : "No active previews"}</p>
          ) : null}
          <Button icon={<TerminalIcon className="text-(--wapp-primary)" />}
            aria-expanded={showCommand} onClick={() => setShowCommand(!showCommand)}>Start from CLI</Button>
        </div>
        {showCommand ? (
          <div className="mb-3 space-y-3 rounded-xl bg-(--wapp-surface) p-4">
            <RemotePortField value={port} onChange={setPort} />
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
              <code className="wrap-anywhere py-2 font-mono text-sm">{command}</code>
              <Button type="button" size="sm" onClick={() => void copyCommand()}>Copy</Button>
            </div>
            <p className="text-xs text-(--wapp-muted)">
              Add <code>--host 0.0.0.0</code> for LAN/mobile testing. The CLI will print a network exposure warning.
            </p>
          </div>
        ) : null}
        {loading && otherPreviews.length === 0 ? (
          <LoadingState title="Refreshing previews" />
        ) : error ? (
          <ErrorState title="Unable to load previews" description={error} />
        ) : otherPreviews.length > 0 ? (
          <div className="space-y-3">
            {otherPreviews.map((preview) => (
              <div
                key={preview.config.id}
                className="rounded-xl bg-(--wapp-surface) p-3"
              >
                <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge variant={preview.state.status === "active" ? "success" : "default"}>
                        {preview.state.status}
                      </StatusBadge>
                      <span className="font-mono text-sm text-gray-900 dark:text-gray-100">
                        {preview.config.remoteHost}:{preview.config.remotePort}
                      </span>
                    </div>
                    <div className="break-all font-mono text-xs text-gray-500 dark:text-gray-400">
                      {preview.config.localUrl}
                    </div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">
                      Bound to {preview.config.localHost}:{preview.config.localPort} · Path {preview.config.initialPath} · Connected {formatDateTime(preview.state.connectedAt)}
                    </div>
                    {preview.config.cliHostname ? (
                      <div className="text-xs text-gray-500 dark:text-gray-400">
                        CLI host: {preview.config.cliHostname}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {nativeAvailable ? (
                      <span className="text-xs text-gray-500 dark:text-gray-400">Started in another window or device</span>
                    ) : (
                      <Button size="sm" onClick={() => window.open(preview.config.localUrl, "_blank", "noopener,noreferrer")}>
                        Open
                      </Button>
                    )}
                    <ActionMenu
                      ariaLabel="Preview actions"
                      triggerVariant="ghost"
                      triggerSize="compact"
                      items={[
                        {
                          id: "copy-url",
                          label: "Copy URL",
                          onAction: () => void copyUrl(preview.config.localUrl),
                        },
                        {
                          id: "close",
                          label: "Close",
                          destructive: true,
                          onAction: () => setPendingClose({ kind: "remote", id: preview.config.id }),
                        },
                      ] satisfies ActionMenuItem[]}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </DestinationSection>
      <ConfirmDialog
        open={pendingClose !== null}
        title="Close preview?"
        message="This disconnects the active preview session."
        confirmLabel="Close preview"
        danger
        onCancel={() => setPendingClose(null)}
        onConfirm={() => void confirmClosePreview()}
      />
    </div>
  );
}
