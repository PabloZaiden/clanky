/**
 * Reusable UI panel/section for inspecting installed vs. latest versions of
 * native provider CLI binaries on a worker and triggering each provider's
 * native update command.
 */

import { useCallback, useEffect, useState } from "react";
import {
  ErrorState,
  FormSection,
  LoadingState,
  Panel,
} from "@pablozaiden/webapp/web";
import { getExecutionHostSourceId, type ExecutionHostRef } from "@/shared/execution-host";
import type {
  ProviderBinariesStatusResponse,
  ProviderBinaryStatus,
  UpdateProviderBinaryResponse,
} from "@/shared/provider-binaries";
import type { HarnessAdapter } from "@/shared/settings";
import { getAgentProviderLabel } from "../../constants/agent-providers";
import {
  getExecutionHostProviderBinariesStatus,
  getWorkspaceProviderBinariesStatus,
  updateExecutionHostProviderBinary,
  updateWorkspaceProviderBinary,
} from "../../lib/provider-binaries-api";
import { Badge, Button, ProviderIcon } from "../common";

interface RowFeedback {
  kind: "success" | "error";
  message: string;
  output?: string | null;
}

export type ProviderBinariesTarget =
  | {
      kind: "workspace";
      workspaceId: string;
      reloadKey?: string;
    }
  | {
      kind: "execution-host";
      host: ExecutionHostRef;
    };

export interface ProviderBinariesPanelProps {
  target: ProviderBinariesTarget;
  surface?: "panel" | "section";
  settingId?: string;
  disabled?: boolean;
  onUpdated?: (result: UpdateProviderBinaryResponse) => void;
}

function statusBadge(binary: ProviderBinaryStatus) {
  switch (binary.status) {
    case "up_to_date":
      return <Badge variant="success">Up to date</Badge>;
    case "update_available":
      return <Badge variant="warning">Update available</Badge>;
    case "not_installed":
      return <Badge variant="default">Not installed</Badge>;
    case "unknown":
      return <Badge variant="error">Status unavailable</Badge>;
  }
}

function formatVersionLine(binary: ProviderBinaryStatus): string | null {
  if (!binary.installed) {
    return binary.latestVersion ? `Latest ${binary.latestVersion}` : null;
  }
  const parts: string[] = [];
  if (binary.installedVersion && binary.latestVersion) {
    parts.push(
      binary.status === "update_available"
        ? `${binary.installedVersion} → ${binary.latestVersion}`
        : binary.installedVersion,
    );
  } else if (binary.installedVersion) {
    parts.push(binary.installedVersion);
    if (binary.latestVersionError) {
      parts.push("Latest unavailable");
    }
  } else if (binary.latestVersion) {
    parts.push(`Latest ${binary.latestVersion}`);
  }
  if (binary.updateCommand) {
    parts.push(binary.updateCommand);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function ProviderBinariesPanel({
  target,
  surface = "panel",
  settingId,
  disabled = false,
  onUpdated,
}: ProviderBinariesPanelProps) {
  const [data, setData] = useState<ProviderBinariesStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatingAdapter, setUpdatingAdapter] = useState<HarnessAdapter | null>(null);
  const [feedbackByAdapter, setFeedbackByAdapter] = useState<Partial<Record<HarnessAdapter, RowFeedback>>>({});

  const targetKey = target.kind === "workspace"
    ? `workspace:${target.workspaceId}:${target.reloadKey ?? ""}`
    : `host:${target.host.kind}:${getExecutionHostSourceId(target.host)}`;

  const loadStatus = useCallback(async (options: { refresh?: boolean; signal?: AbortSignal } = {}) => {
    setLoading(true);
    setError(null);
    try {
      const response = target.kind === "workspace"
        ? await getWorkspaceProviderBinariesStatus(target.workspaceId, options)
        : await getExecutionHostProviderBinariesStatus(target.host, options);
      if (!options.signal?.aborted) {
        setData(response);
      }
    } catch (failure) {
      if (failure instanceof DOMException && failure.name === "AbortError") return;
      if (!options.signal?.aborted) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (!options.signal?.aborted) {
        setLoading(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  useEffect(() => {
    setFeedbackByAdapter({});
    const controller = new AbortController();
    void loadStatus({ signal: controller.signal });
    return () => controller.abort();
  }, [loadStatus]);

  async function handleUpdate(adapter: HarnessAdapter) {
    setUpdatingAdapter(adapter);
    setFeedbackByAdapter((current) => {
      const next = { ...current };
      delete next[adapter];
      return next;
    });
    try {
      const result = target.kind === "workspace"
        ? await updateWorkspaceProviderBinary(target.workspaceId, adapter)
        : await updateExecutionHostProviderBinary(target.host, adapter);

      setData((current) => {
        if (!current) {
          return { checkedAt: result.binary.checkedAt, binaries: [result.binary] };
        }
        return {
          checkedAt: result.binary.checkedAt,
          binaries: current.binaries.map((item) =>
            item.adapter === adapter ? result.binary : item,
          ),
        };
      });

      if (result.updated) {
        const nextVersion = result.binary.installedVersion;
        const changed = result.previousVersion && nextVersion && result.previousVersion !== nextVersion;
        setFeedbackByAdapter((current) => ({
          ...current,
          [adapter]: {
            kind: "success",
            message: changed
              ? `Updated ${result.previousVersion} → ${nextVersion}`
              : nextVersion
                ? `Command completed (${nextVersion})`
                : "Command completed",
          },
        }));
        onUpdated?.(result);
      } else {
        setFeedbackByAdapter((current) => ({
          ...current,
          [adapter]: {
            kind: "error",
            message: `${result.command} exited with code ${result.exitCode}.`,
            output: result.output,
          },
        }));
      }
    } catch (failure) {
      setFeedbackByAdapter((current) => ({
        ...current,
        [adapter]: {
          kind: "error",
          message: failure instanceof Error ? failure.message : String(failure),
        },
      }));
    } finally {
      setUpdatingAdapter(null);
    }
  }

  const refreshButton = (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      disabled={disabled || loading || updatingAdapter !== null}
      onClick={() => {
        setFeedbackByAdapter({});
        void loadStatus({ refresh: true });
      }}
    >
      Refresh
    </Button>
  );

  const content = (
    <>
      {loading && !data ? <LoadingState title="Checking provider binaries" /> : null}
      {error ? <ErrorState description={error} /> : null}
      {data ? (
        <div className="divide-y divide-gray-200 dark:divide-neutral-800">
          {data.binaries.map((binary) => {
            const versionLine = formatVersionLine(binary);
            const feedback = feedbackByAdapter[binary.adapter];
            const isUpdating = updatingAdapter === binary.adapter;
            const rowDisabled = disabled || loading || updatingAdapter !== null;
            return (
              <div
                key={binary.adapter}
                className="space-y-2 py-3 first:pt-0 last:pb-0"
                data-provider-binary-row={binary.adapter}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-[180px] flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <ProviderIcon provider={binary.provider} size="h-4 w-4" />
                      <span className="text-sm font-medium">
                        {getAgentProviderLabel(binary.provider)}
                      </span>
                      {statusBadge(binary)}
                    </div>
                    {versionLine ? (
                      <div className="truncate font-mono text-xs text-gray-500 dark:text-gray-400">
                        {versionLine}
                      </div>
                    ) : null}
                    {binary.installed && !binary.canUpdate && binary.updateUnavailableReason ? (
                      <div className="text-xs text-gray-500 dark:text-gray-400">
                        {binary.updateUnavailableReason}
                      </div>
                    ) : null}
                    {binary.error ? (
                      <div className="text-xs text-red-600 dark:text-red-400">
                        {binary.error}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {binary.installed && binary.canUpdate ? (
                      <Button
                        type="button"
                        size="sm"
                        variant={binary.status === "update_available" ? "primary" : "ghost"}
                        loading={isUpdating}
                        disabled={rowDisabled}
                        onClick={() => void handleUpdate(binary.adapter)}
                      >
                        Update
                      </Button>
                    ) : null}
                  </div>
                </div>
                {feedback ? (
                  <div
                    className={
                      feedback.kind === "success"
                        ? "text-xs text-emerald-600 dark:text-emerald-400"
                        : "space-y-1.5 text-xs text-red-600 dark:text-red-400"
                    }
                  >
                    <div>{feedback.message}</div>
                    {feedback.output ? (
                      <pre className="max-h-36 overflow-auto rounded-md border border-gray-200 bg-gray-50 p-2 font-mono text-[11px] whitespace-pre-wrap text-gray-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-gray-300">
                        {feedback.output}
                      </pre>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </>
  );

  if (surface === "section") {
    return (
      <FormSection title="Provider binaries" settingId={settingId}>
        <div className="space-y-3">
          <div className="flex justify-end">
            {refreshButton}
          </div>
          {content}
        </div>
      </FormSection>
    );
  }

  return (
    <Panel title="Provider binaries" actions={refreshButton}>
      {content}
    </Panel>
  );
}
