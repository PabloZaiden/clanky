/**
 * Shared workspace runtime form.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  areServerSettingsEqual,
  getDefaultServerSettings,
  getWorkspaceAgents,
  createAgentSettings,
  executionHostRefsEqual,
  normalizeServerSettings,
  parseExecutionHostRef,
  serializeExecutionHostRef,
  supportsWorkspaceExecutionHost,
  type HarnessAdapter,
  type ExecutionHostRef,
  type ServerSettings,
} from "@/shared";
import {
  isEnrollmentMeshExecutionHostRef,
  isPrivateMeshExecutionHostRef,
  isWorkspaceMeshExecutionHostRef,
} from "@/shared/execution-host";
import { RuntimeFields } from "./runtime-fields";
import { useWorkspaceExecutionTargets } from "../../hooks/workspace-server-settings";
import { TestConnection } from "./test-connection";

export interface ServerSettingsFormProps {
  children?: ReactNode;
  layout?: "fields" | "settings";
  controllerId?: string;
  workspaceId?: string;
  initialSettings?: ServerSettings;
  initialExecutionHost?: ExecutionHostRef | null;
  onChange: (
    settings: ServerSettings,
    isValid: boolean,
    executionHost: ExecutionHostRef | null,
  ) => void;
  onTest?: (
    settings: ServerSettings,
    executionHost: ExecutionHostRef | null,
  ) => Promise<{ success: boolean; error?: string }>;
  testDirectory?: string;
  testing?: boolean;
  remoteOnly?: boolean;
}

export function ServerSettingsForm({
  children,
  layout = "settings",
  controllerId,
  workspaceId,
  initialSettings,
  initialExecutionHost = null,
  onChange,
  onTest,
  testDirectory,
  testing = false,
  remoteOnly = false,
}: ServerSettingsFormProps) {
  const enrollmentId = initialExecutionHost && isEnrollmentMeshExecutionHostRef(initialExecutionHost)
    ? initialExecutionHost.enrollmentId
    : undefined;
  const { targets, loading } = useWorkspaceExecutionTargets({
    controllerId,
    workspaceId: workspaceId ?? (initialExecutionHost && isWorkspaceMeshExecutionHostRef(initialExecutionHost)
      ? initialExecutionHost.workspaceId
      : undefined),
    workspaceWorkerEnrollmentId: enrollmentId,
  });
  const selectableTargets = useMemo(
    () => targets.filter((target) =>
      target.acceptRemoteExecution
      && (!remoteOnly || target.ref.kind !== "local")
      && target.harnessAdapters.some((candidate) =>
        supportsWorkspaceExecutionHost(target.capabilities, candidate))
      && !isPrivateMeshExecutionHostRef(target.ref)
    ),
    [remoteOnly, targets],
  );
  const unavailableInitialTarget = useMemo(
    () => initialExecutionHost
      ? targets.find((target) =>
          executionHostRefsEqual(target.ref, initialExecutionHost)
          && (!target.acceptRemoteExecution
            || (remoteOnly && target.ref.kind === "local")
            || !target.harnessAdapters.some((candidate) =>
              supportsWorkspaceExecutionHost(target.capabilities, candidate)))
        )
      : undefined,
    [initialExecutionHost, remoteOnly, targets],
  );
  function buildSettings(nextDefault: HarnessAdapter, nextSelected: readonly HarnessAdapter[]): ServerSettings {
    const enabled = nextSelected.length > 0 ? nextSelected : [nextDefault];
    const resolvedDefault = enabled.includes(nextDefault) ? nextDefault : enabled[0]!;
    return normalizeServerSettings({
      agent: createAgentSettings(resolvedDefault),
      agents: enabled.map((entry) => createAgentSettings(entry)),
    });
  }

  const resolvedInitialSettings = initialSettings ?? getDefaultServerSettings();
  const [defaultAdapter, setDefaultAdapter] = useState<HarnessAdapter>(
    () => resolvedInitialSettings.agent.adapter,
  );
  const [selectedAdapters, setSelectedAdapters] = useState<HarnessAdapter[]>(
    () => getWorkspaceAgents(resolvedInitialSettings).map((entry) => entry.adapter),
  );
  const [executionHost, setExecutionHost] = useState<ExecutionHostRef | null>(
    initialExecutionHost,
  );
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const initialDedicatedWorker = Boolean(
    initialExecutionHost && isPrivateMeshExecutionHostRef(initialExecutionHost),
  );
  const supportedAdapters = getSupportedAdapters(executionHost);
  const currentSettings = buildSettings(defaultAdapter, selectedAdapters);
  const isValid = isSelectionValid(defaultAdapter, selectedAdapters, executionHost);

  function getTarget(host: ExecutionHostRef | null) {
    return targets.find((candidate) => host
      ? executionHostRefsEqual(candidate.ref, host)
      : isEnrollmentMeshExecutionHostRef(candidate.ref)
        && candidate.ref.enrollmentId === enrollmentId,
    );
  }

  function getSupportedAdapters(host: ExecutionHostRef | null): readonly HarnessAdapter[] {
    const descriptor = getTarget(host);
    if (descriptor) {
      return descriptor.acceptRemoteExecution
        && (!remoteOnly || descriptor.ref.kind !== "local")
        ? descriptor.harnessAdapters.filter((candidate) =>
          supportsWorkspaceExecutionHost(descriptor.capabilities, candidate))
        : [];
    }
    return [];
  }

  function isSelectionValid(
    nextDefault: HarnessAdapter,
    nextSelected: readonly HarnessAdapter[],
    host: ExecutionHostRef | null,
  ): boolean {
    const supported = getSupportedAdapters(host);
    return !loading
      && host !== null
      && nextSelected.length > 0
      && nextSelected.includes(nextDefault)
      && nextSelected.every((candidate) => supported.includes(candidate));
  }

  function updateSelection(change: {
    defaultAdapter?: HarnessAdapter;
    selectedAdapters?: HarnessAdapter[];
    executionHost?: ExecutionHostRef | null;
  }): void {
    const nextSelected = change.selectedAdapters ?? selectedAdapters;
    const nextDefault = change.defaultAdapter ?? defaultAdapter;
    const nextHost = change.executionHost === undefined ? executionHost : change.executionHost;
    const nextSettings = buildSettings(nextDefault, nextSelected);
    const nextAdapters = getWorkspaceAgents(nextSettings).map((entry) => entry.adapter);
    setDefaultAdapter(nextSettings.agent.adapter);
    setSelectedAdapters(nextAdapters);
    setExecutionHost(nextHost);
    onChangeRef.current(
      nextSettings,
      isSelectionValid(nextSettings.agent.adapter, nextAdapters, nextHost),
      nextHost,
    );
  }

  useEffect(() => {
    onChangeRef.current(currentSettings, isValid, executionHost);
  }, [isValid]);

  useEffect(() => {
    const nextSettings = normalizeServerSettings(initialSettings ?? getDefaultServerSettings());
    const hostUnchanged = initialExecutionHost && executionHost
      ? executionHostRefsEqual(initialExecutionHost, executionHost)
      : initialExecutionHost === executionHost;
    if (areServerSettingsEqual(nextSettings, currentSettings) && hostUnchanged) {
      return;
    }
    updateSelection({
      defaultAdapter: nextSettings.agent.adapter,
      selectedAdapters: getWorkspaceAgents(nextSettings).map((entry) => entry.adapter),
      executionHost: initialExecutionHost,
    });
  }, [initialExecutionHost, initialSettings]);

  useEffect(() => {
    if (
      loading
      || executionHost
      || initialDedicatedWorker
      || selectableTargets.length === 0
    ) {
      return;
    }
    const nextHost = selectableTargets[0]!.ref;
    updateSelection({ executionHost: nextHost });
  }, [
    initialDedicatedWorker,
    defaultAdapter,
    selectedAdapters,
    executionHost,
    loading,
    selectableTargets,
  ]);

  function updateAdapters(next: { defaultAdapter: HarnessAdapter; selectedAdapters: HarnessAdapter[] }): void {
    updateSelection(next);
  }

  function updateExecutionHost(serialized: string): void {
    const nextHost = serialized ? parseExecutionHostRef(serialized) : null;
    updateSelection({ executionHost: nextHost });
  }

  return (
    <div className="space-y-6">
      <RuntimeFields
        layout={layout}
        defaultAdapter={defaultAdapter}
        selectedAdapters={selectedAdapters}
        supportedAdapters={supportedAdapters}
        adapterAvailabilityError={getTarget(executionHost)?.harnessAdapterError}
        executionHost={executionHost}
        loading={loading}
        selectableTargets={selectableTargets}
        unavailableInitialTarget={unavailableInitialTarget}
        initialExecutionHost={initialExecutionHost}
        initialDedicatedWorker={initialDedicatedWorker}
        updateAdapters={updateAdapters}
        updateExecutionHost={updateExecutionHost}
      >
        {children}
      </RuntimeFields>

      {onTest && (
        <TestConnection
          key={JSON.stringify([currentSettings, executionHost && serializeExecutionHostRef(executionHost), testDirectory])}
          layout={layout}
          onTest={() => onTest(currentSettings, executionHost)}
          testing={testing}
          disabled={!isValid}
        />
      )}
    </div>
  );
}
