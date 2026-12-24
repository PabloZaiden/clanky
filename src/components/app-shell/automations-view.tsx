import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Automation,
  AutomationRun,
  ChatTranscript,
  ModelConfig,
  Workspace,
} from "@/shared";
import { isAutomationCodeEnabled } from "@/shared/automation";
import type { BranchInfo, ModelInfo } from "@/contracts";
import type { AutomationHistory, UseAutomationsResult } from "../../hooks/useAutomations";
import { useMarkdownPreference, useTranscriptResource } from "../../hooks";
import { ConversationViewer } from "../log-viewer";
import {
  ConfirmModal,
  DataList,
  DataListRow,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
  useHeaderActions,
  useScreenFade,
  useToast,
  type ActionMenuItem,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import { ActivityIcon, Button, formatStatusLabel, getAutomationStatusBadgeVariant, StateText, StatusBadge, TrashIcon } from "../common";
import { AutomationIcon } from "../common/Icons";
import { DestinationBack, DestinationIcon, DestinationSection } from "./destination-section";
import { ResultPreview } from "./result-preview";
import { getRouteString } from "./route-fields";
import { ClankyListRow } from "./clanky-list-row";
import { AutomationDeterministicMode } from "./automation-deterministic-mode";
import { AutomationFormFields } from "./automation-form-fields";
import { useAutomationCodeGeneration } from "./use-automation-code-generation";
import { useAutomationCodeTest } from "./use-automation-code-test";
import { useAutomationFormState } from "./use-automation-form-state";
import { DeterministicOutputStreams } from "./deterministic-output-streams";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";

function formatDate(value?: string): string {
  if (!value) {
    return "Not scheduled";
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function AutomationStatusPill({ status }: { status: string }) {
  return (
    <StatusBadge variant={getAutomationStatusBadgeVariant(status)} size="md">
      <StateText>{formatStatusLabel(status)}</StateText>
    </StatusBadge>
  );
}

function AutomationForm({
  ref,
  mode,
  automation = null,
  initialWorkspace,
  workspaces,
  workspacesLoading,
  workspaceError,
  models,
  modelsLoading,
  modelsWorkspaceId,
  lastModel,
  branches,
  branchesLoading,
  branchesWorkspaceId,
  currentBranch,
  defaultBranch,
  onWorkspaceChange,
  onCreateAutomation,
  onImportAutomation,
  onUpdateAutomation,
  onPrepareGenerateAutomationCode,
  onGenerateAutomationCode,
  onTestAutomationCode,
  onSaved,
}: {
  ref?: React.Ref<HTMLDivElement>;
  mode: "create" | "edit";
  automation?: Automation | null;
  initialWorkspace: Workspace | null;
  workspaces: Workspace[];
  workspacesLoading: boolean;
  workspaceError: string | null;
  models: ModelInfo[];
  modelsLoading: boolean;
  modelsWorkspaceId: string | null;
  lastModel: ModelConfig | null;
  branches: BranchInfo[];
  branchesLoading: boolean;
  branchesWorkspaceId: string | null;
  currentBranch: string;
  defaultBranch: string;
  onWorkspaceChange: (
    workspaceId: string | null,
    directory: string,
    workspaceType?: Workspace["workspaceType"],
  ) => void;
  onCreateAutomation: UseAutomationsResult["createAutomation"];
  onImportAutomation?: (workspaceId: string) => void;
  onUpdateAutomation: UseAutomationsResult["updateAutomation"];
  onPrepareGenerateAutomationCode: UseAutomationsResult["prepareGenerateAutomationCode"];
  onGenerateAutomationCode: UseAutomationsResult["generateAutomationCode"];
  onTestAutomationCode: UseAutomationsResult["testAutomationCode"];
  onSaved: (automation: Automation) => void;
}) {
  const resetTestOutputRef = useRef<() => void>(() => {});
  const resetTestOutput = useCallback((): void => {
    resetTestOutputRef.current();
  }, []);
  const form = useAutomationFormState({
    mode,
    automation,
    initialWorkspace,
    workspaces,
    workspacesLoading,
    models,
    modelsLoading,
    modelsWorkspaceId,
    lastModel,
    branches,
    branchesLoading,
    branchesWorkspaceId,
    currentBranch,
    defaultBranch,
    onWorkspaceChange,
    onCreateAutomation,
    onUpdateAutomation,
    onSaved,
  });
  const generation = useAutomationCodeGeneration({
    mode,
    automation,
    name: form.draft.name,
    prompt: form.draft.prompt,
    selectedWorkspace: form.selectedWorkspace,
    modelKey: form.draft.modelKey,
    workspaceSelectionsReady: form.workspaceSelectionsReady,
    onPrepareGenerateAutomationCode,
    onGenerateAutomationCode,
    onCodeChanged: resetTestOutput,
  });
  const testing = useAutomationCodeTest({
    name: form.draft.name,
    prompt: form.draft.prompt,
    code: generation.code,
    selectedWorkspace: form.selectedWorkspace,
    modelKey: form.draft.modelKey,
    baseBranch: form.draft.baseBranch,
    repositoryBases: form.draft.repositoryBases,
    useWorktree: form.worktreeForNewRun,
    workspaceSelectionsReady: form.workspaceSelectionsReady,
    onTestStarted: generation.invalidatePendingDraft,
    onTestAutomationCode,
  });
  resetTestOutputRef.current = testing.resetOutput;

  const canSubmit = form.canSubmit
    && !generation.isGeneratingCode
    && !testing.isTestingCode;
  const canGenerateCode = mode === "edit"
    && Boolean(automation)
    && !form.isSubmitting
    && !generation.isGeneratingCode
    && !testing.isTestingCode
    && form.workspaceSelectionsReady;
  const canTestCode = !form.isSubmitting
    && !generation.isGeneratingCode
    && !testing.isTestingCode
    && Boolean(generation.code.trim())
    && form.workspaceSelectionsReady;
  const handleSubmit = useCallback((): void => {
    void form.submit(generation.code);
  }, [form.submit, generation.code]);
  const headerActions = useMemo(() => [{
    id: "save-automation",
    label: mode === "edit" ? "Save" : "Create",
    systemImage: mode === "edit" ? "checkmark" : "plus",
    onAction: handleSubmit,
    disabled: !canSubmit,
    loading: form.isSubmitting,
  }], [canSubmit, form.isSubmitting, handleSubmit, mode]);
  const headerMenuActions = useMemo<ActionMenuItem[]>(() => [
    ...(mode === "create" && onImportAutomation ? [{
      id: "import-automation",
      label: "Import Automation",
      systemImage: "square.and.arrow.down",
      group: "import",
      groupLabel: "Import",
      onAction: () => {
        if (form.selectedWorkspace) onImportAutomation(form.selectedWorkspace.id);
      },
      disabled: !form.selectedWorkspace || form.selectedWorkspace.access === "read"
        || form.isSubmitting || generation.isGeneratingCode || testing.isTestingCode,
    }] : []),
    {
      id: "generate-code",
      label: generation.isGeneratingCode ? "Generating..." : "Generate",
      systemImage: "sparkles",
      group: "code",
      groupLabel: "Code",
      disabled: !canGenerateCode || form.isSubmitting,
      onAction: () => void generation.generateCode(),
    },
    ...(generation.isGeneratingCode ? [{
      id: "cancel-generation",
      label: "Cancel generation",
      systemImage: "stop.circle",
      destructive: true,
      onAction: generation.cancelGeneration,
    }] : []),
    {
      id: "test-code",
      label: testing.isTestingCode ? "Testing..." : "Test",
      systemImage: "testtube.2",
      group: "code",
      groupLabel: "Code",
      disabled: !canTestCode || form.isSubmitting,
      onAction: () => void testing.testCode(),
    },
    ...(testing.isTestingCode ? [{
      id: "cancel-test",
      label: "Cancel test",
      systemImage: "stop.circle",
      destructive: true,
      onAction: testing.cancelTest,
    }] : []),
  ], [
    canGenerateCode,
    canTestCode,
    form.isSubmitting,
    form.selectedWorkspace,
    generation,
    mode,
    onImportAutomation,
    testing,
  ]);
  useHeaderActions({ primary: headerActions, overflow: headerMenuActions });

  return (
    <div ref={ref} className="mx-auto max-w-[690px] space-y-6 pt-2 sm:pt-5">
      {form.schedulerError && (
        <ErrorState
          title="Scheduling defaults unavailable"
          description={String(form.schedulerError)}
          action={<Button onClick={() => void form.refreshScheduler()}>Retry</Button>}
        />
      )}
      <AutomationFormFields
        mode={mode}
        initialWorkspace={initialWorkspace}
        draft={form.draft}
        schedulerTimezone={form.schedulerTimezone}
        workspaces={workspaces}
        workspacesLoading={workspacesLoading}
        workspaceError={workspaceError}
        selectedWorkspace={form.selectedWorkspace}
        models={models}
        modelsLoading={modelsLoading}
        branches={branches}
        branchesLoading={branchesLoading}
        currentBranch={currentBranch}
        defaultBranch={defaultBranch}
        setName={form.setName}
        setPrompt={form.setPrompt}
        setWorkspaceId={form.setWorkspaceId}
        setModelKey={form.setModelKey}
        setBaseBranch={form.setBaseBranch}
        setRepositoryBases={form.setRepositoryBases}
        setUseWorktree={form.setUseWorktree}
        worktreeControlDisabled={form.worktreeControlDisabled}
        setStartAtLocal={form.setStartAtLocal}
        setIntervalValue={form.setIntervalValue}
        setIntervalUnit={form.setIntervalUnit}
      />
      <AutomationDeterministicMode
        mode={mode}
        automation={automation}
        generation={generation}
        testing={testing}
      />
    </div>
  );
}

function runMetadata(run: AutomationRun) {
  const parts = [run.trigger === "schedule" ? "Scheduled" : "Manual", formatDate(run.scheduledFor)];
  if (run.startedAt && run.completedAt) {
    const seconds = Math.round((Date.parse(run.completedAt) - Date.parse(run.startedAt)) / 1000);
    if (seconds >= 0) parts.push(seconds >= 60 ? `${Math.round(seconds / 60)} min` : `${seconds} sec`);
  }
  return parts.join(" · ");
}

function AutomationRunsList({
  automation,
  runs,
  onDeleteRun,
  onNavigate,
}: {
  automation: Automation;
  runs: AutomationRun[];
  onDeleteRun: (runId: string) => Promise<boolean>;
  onNavigate: (route: WebAppRoute) => void;
}) {
  const toast = useToast();
  const readOnly = useWorkspaceReadOnly();
  const [deleteRun, setDeleteRun] = useState<AutomationRun | null>(null);
  const [deletePending, setDeletePending] = useState(false);

  function closeDeleteRunConfirmation(): void {
    if (deletePending) {
      return;
    }
    setDeleteRun(null);
  }

  async function handleConfirmDeleteRun(): Promise<void> {
    if (!deleteRun) {
      return;
    }
    setDeletePending(true);
    try {
      const deleted = await onDeleteRun(deleteRun.id);
      if (!deleted) {
        toast.error("Failed to delete automation run");
        return;
      }
      setDeleteRun(null);
    } finally {
      setDeletePending(false);
    }
  }

  if (runs.length === 0) {
    return <p className="text-sm text-gray-500 dark:text-gray-400">No runs yet.</p>;
  }

  return (
    <>
      <DataList>
        {runs.slice(0, 25).map((run) => (
          <DataListRow
            key={run.id}
            title={<span className="flex items-center gap-3">
              {run.status === "completed" ? <DestinationIcon name="check" /> : <ActivityIcon className="shrink-0 text-(--wapp-primary)" />}
              <span className="truncate">{run.status === "completed" ? (
                <ResultPreview resource="automation-runs" id={run.id} updatedAt={run.updatedAt} fallback={run.configSnapshot.name} />
              ) : run.configSnapshot.name}</span>
            </span>}
            description={<span className="block pl-[30px]">
              {runMetadata(run)}
              {run.error ? <span className="block text-(--wapp-danger)">{run.error.message}</span> : null}
            </span>}
            badge={<span className="flex items-center gap-2">
              <AutomationStatusPill status={run.status} />
              <DestinationIcon name="next" />
            </span>}
            onClick={() => onNavigate({ view: "automation-run", automationId: automation.config.id, runId: run.id })}
            actions={!readOnly ? (
              <Button variant="ghost" size="sm" disabled={deletePending} icon={<TrashIcon />}
                aria-label={`Delete run: ${runMetadata(run)}`} title="Delete run" onClick={() => setDeleteRun(run)} />
            ) : null}
          />
        ))}
      </DataList>
      <ConfirmModal
        isOpen={!readOnly && Boolean(deleteRun)}
        onClose={closeDeleteRunConfirmation}
        onConfirm={() => void handleConfirmDeleteRun()}
        title="Delete automation run"
        message={`Delete the ${deleteRun?.trigger ?? "selected"} run for "${automation.config.name}" scheduled for ${formatDate(deleteRun?.scheduledFor)}? This cannot be undone.`}
        confirmLabel="Delete run"
        variant="danger"
        loading={deletePending}
      />
    </>
  );
}

function AutomationWorkspaceList({
  automations,
  loading,
  error,
  onNavigate,
}: {
  automations: Automation[];
  loading: boolean;
  error: string | null;
  onNavigate: (route: WebAppRoute) => void;
}) {
  return (
    <Panel variant="plain" className="mx-auto max-w-[960px]">
      {error ? <ErrorState title="Unable to load automations" description={error} /> : null}
      {loading ? <LoadingState title="Loading automations" routePending /> : null}
      <div className="space-y-2">
        {automations.map((automation) => (
          <ClankyListRow
            key={automation.config.id}
            title={automation.config.name}
            description={automation.config.prompt}
            descriptionClassName="line-clamp-2"
            meta={`Next run: ${formatDate(automation.state.nextRunAt)} · Every ${automation.config.schedule.interval.value} ${automation.config.schedule.interval.unit}`}
            metaPlacement="below"
            badge={<AutomationStatusPill status={automation.state.status} />}
            onClick={() => onNavigate({ view: "automation", automationId: automation.config.id })}
          />
        ))}
        {!loading && automations.length === 0 && (
          <EmptyState title="No automations yet" />
        )}
      </div>
    </Panel>
  );
}

function AutomationDetail({
  automation,
  runs,
  workspaces,
  workspacesLoading,
  workspaceError,
  models,
  modelsLoading,
  modelsWorkspaceId,
  lastModel,
  branches,
  branchesLoading,
  branchesWorkspaceId,
  currentBranch,
  defaultBranch,
  editing,
  onWorkspaceChange,
  onUpdateAutomation,
  onPrepareGenerateAutomationCode,
  onGenerateAutomationCode,
  onTestAutomationCode,
  onDeleteRun,
  runsError,
  onSavedEdit,
  onNavigate,
}: {
  automation: Automation;
  runs: AutomationHistory["runs"];
  workspaces: Workspace[];
  workspacesLoading: boolean;
  workspaceError: string | null;
  models: ModelInfo[];
  modelsLoading: boolean;
  modelsWorkspaceId: string | null;
  lastModel: ModelConfig | null;
  branches: BranchInfo[];
  branchesLoading: boolean;
  branchesWorkspaceId: string | null;
  currentBranch: string;
  defaultBranch: string;
  editing: boolean;
  onWorkspaceChange: (workspaceId: string | null, directory: string) => void;
  onUpdateAutomation: UseAutomationsResult["updateAutomation"];
  onPrepareGenerateAutomationCode: UseAutomationsResult["prepareGenerateAutomationCode"];
  onGenerateAutomationCode: UseAutomationsResult["generateAutomationCode"];
  onTestAutomationCode: UseAutomationsResult["testAutomationCode"];
  onDeleteRun: UseAutomationsResult["deleteRun"];
  runsError: AutomationHistory["error"];
  onSavedEdit: (automation: Automation) => void;
  onNavigate: (route: WebAppRoute) => void;
}) {
  const workspace = workspaces.find((item) => item.id === automation.config.workspaceId) ?? null;
  const readOnly = useWorkspaceReadOnly();
  const screenRef = useScreenFade(editing && !readOnly);

  if (editing && !readOnly) {
    return (
      <AutomationForm
        ref={screenRef}
        mode="edit"
        automation={automation}
        initialWorkspace={workspace}
        workspaces={workspaces}
        workspacesLoading={workspacesLoading}
        workspaceError={workspaceError}
        models={models}
        modelsLoading={modelsLoading}
        modelsWorkspaceId={modelsWorkspaceId}
        lastModel={lastModel}
        branches={branches}
        branchesLoading={branchesLoading}
        branchesWorkspaceId={branchesWorkspaceId}
        currentBranch={currentBranch}
        defaultBranch={defaultBranch}
        onWorkspaceChange={onWorkspaceChange}
        onCreateAutomation={async () => null}
        onUpdateAutomation={onUpdateAutomation}
        onPrepareGenerateAutomationCode={onPrepareGenerateAutomationCode}
        onGenerateAutomationCode={onGenerateAutomationCode}
        onTestAutomationCode={onTestAutomationCode}
        onSaved={(savedAutomation) => {
          onSavedEdit(savedAutomation);
        }}
      />
    );
  }

  const { value, unit } = automation.config.schedule.interval;
  const schedule = value === 1 && unit === "days" ? "Daily"
    : value === 1 ? `Every ${unit.slice(0, -1)}` : `Every ${value} ${unit}`;

  return (
    <div ref={screenRef} className="mx-auto max-w-[960px] space-y-5">
      <DestinationSection title="Schedule" icon={<DestinationIcon name="history" />}>
        <DataListRow title={schedule} description={`Next run: ${formatDate(automation.state.nextRunAt)}`}
          badge={<AutomationStatusPill status={automation.state.status} />} />
      </DestinationSection>
      <DestinationSection title="Runs" icon={<ActivityIcon />}>
        {runsError && <ErrorState description={runsError} />}
        {runs ? (
          <AutomationRunsList
            automation={automation}
            runs={runs}
            onDeleteRun={onDeleteRun}
            onNavigate={onNavigate}
          />
        ) : !runsError && <LoadingState title="Loading runs" />}
      </DestinationSection>
      <DestinationSection title="Task" icon={<AutomationIcon />}>
        <p className="whitespace-pre-wrap text-lg leading-relaxed">{automation.config.prompt}</p>
        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-(--wapp-muted)">
          <span className="flex min-w-0 items-center gap-2">
            <DestinationIcon name="branch" />
            {automation.config.repositoryBases
              ? `Base branches: ${automation.config.repositoryBases.length || "no"} overrides`
              : automation.config.baseBranch ?? "Default branch"}
          </span>
          <span>·</span>
          <span>{automation.config.useWorktree ? "Worktree" : "No worktree"}</span>
          <span>·</span>
          <span>{isAutomationCodeEnabled(automation.config) ? "Deterministic code" : automation.config.model.modelID}</span>
        </div>
      </DestinationSection>
    </div>
  );
}

function DeterministicOutputPanel({ logs }: { logs: AutomationRun["logs"] }) {
  const hasOutput = logs.some((log) => {
    const stream = log.details?.["stream"];
    return stream === "stdout" || stream === "stderr";
  });
  if (!hasOutput) {
    return null;
  }
  return (
    <section className="mx-4 mt-3">
      <DeterministicOutputStreams logs={logs} />
    </section>
  );
}

interface AutomationRunSnapshotResponse {
  run: AutomationRun;
  transcript: ChatTranscript;
}

function decodeAutomationRunSnapshot(
  snapshot: AutomationRunSnapshotResponse,
): { resource: AutomationRun; transcript: ChatTranscript } {
  return {
    resource: {
      ...snapshot.run,
      messages: [],
      logs: [],
      toolCalls: [],
    },
    transcript: snapshot.transcript,
  };
}

function AutomationRunDetail({
  runId,
  initialRun,
  onMissingEntity,
  onBack,
}: {
  runId: string;
  initialRun: AutomationRun | null;
  onMissingEntity: () => void;
  onBack: () => void;
}) {
  const { enabled: markdownEnabled } = useMarkdownPreference();
  const transcriptResource = useTranscriptResource<AutomationRun, AutomationRunSnapshotResponse>({
    resourceId: runId,
    resourceLabel: "automation run",
    stream: "automation.run",
    baseUrl: `/api/automation-runs/${encodeURIComponent(runId)}`,
    initialResource: initialRun,
    decodeSnapshot: decodeAutomationRunSnapshot,
  });
  const {
    resource: run,
    transcript,
    loading,
    loadingTranscript,
    error,
    notFound,
    loadMoreTranscript,
    loadFullTranscript,
    loadToolDetails,
  } = transcriptResource;

  useEffect(() => {
    if (notFound) {
      onMissingEntity();
    }
  }, [notFound, onMissingEntity]);

  if (loading && !run) {
    return <LoadingState title="Loading automation run" routePending />;
  }

  if (!run) {
    if (notFound) {
      return null;
    }
    return (
      <ErrorState
        title="Automation run not found"
        description={error ?? "The selected automation run no longer exists."}
      />
    );
  }

  const isActive = run.status === "scheduled" || run.status === "starting" || run.status === "running";
  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-[718px] flex-col pt-2 sm:pt-10">
      <div className="shrink-0 px-3.5">
        <DestinationBack label="Back to automation" onBack={onBack} />
        <p className="mb-2 text-sm text-(--wapp-muted)">{runMetadata(run)}</p>
      </div>
      {run.error && (
        <div className="mx-4 mt-3 rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/20 dark:text-red-300">
          {run.error.message}
        </div>
      )}
      {error && (
        <div className="mx-4 mt-3">
          <ErrorState title="Unable to load automation run transcript" description={error} />
        </div>
      )}
      <DeterministicOutputPanel logs={transcript.logs} />
      <ConversationViewer
        id="automation-run-transcript"
        messages={transcript.messages}
        toolCalls={transcript.toolCalls}
        logs={transcript.logs}
        isActive={isActive}
        markdownEnabled={markdownEnabled}
        onLoadToolDetails={loadToolDetails}
        hasOlderTranscript={transcript.hasOlder}
        onLoadMoreTranscript={loadMoreTranscript}
        onLoadFullTranscript={loadFullTranscript}
        loadingTranscript={loadingTranscript}
      />
    </div>
  );
}

export function AutomationComposer({
  composeWorkspace,
  workspaces,
  workspacesLoading,
  workspaceError,
  models,
  modelsLoading,
  modelsWorkspaceId,
  lastModel,
  branches,
  branchesLoading,
  branchesWorkspaceId,
  currentBranch,
  defaultBranch,
  onWorkspaceChange,
  onCreateAutomation,
  onImportAutomation,
  onPrepareGenerateAutomationCode,
  onGenerateAutomationCode,
  onTestAutomationCode,
  navigateWithinShell,
}: {
  composeWorkspace: Workspace | null;
  workspaces: Workspace[];
  workspacesLoading: boolean;
  workspaceError: string | null;
  models: ModelInfo[];
  modelsLoading: boolean;
  modelsWorkspaceId: string | null;
  lastModel: ModelConfig | null;
  branches: BranchInfo[];
  branchesLoading: boolean;
  branchesWorkspaceId: string | null;
  currentBranch: string;
  defaultBranch: string;
  onWorkspaceChange: (workspaceId: string | null, directory: string) => void;
  onCreateAutomation: UseAutomationsResult["createAutomation"];
  onImportAutomation: (workspaceId: string) => void;
  onPrepareGenerateAutomationCode: UseAutomationsResult["prepareGenerateAutomationCode"];
  onGenerateAutomationCode: UseAutomationsResult["generateAutomationCode"];
  onTestAutomationCode: UseAutomationsResult["testAutomationCode"];
  navigateWithinShell: (route: WebAppRoute) => void;
}) {
  return (
    <AutomationForm
      mode="create"
      initialWorkspace={composeWorkspace}
      workspaces={workspaces}
      workspacesLoading={workspacesLoading}
      workspaceError={workspaceError}
      models={models}
      modelsLoading={modelsLoading}
      modelsWorkspaceId={modelsWorkspaceId}
      lastModel={lastModel}
      branches={branches}
      branchesLoading={branchesLoading}
      branchesWorkspaceId={branchesWorkspaceId}
      currentBranch={currentBranch}
      defaultBranch={defaultBranch}
      onWorkspaceChange={onWorkspaceChange}
      onCreateAutomation={onCreateAutomation}
      onImportAutomation={onImportAutomation}
      onUpdateAutomation={async () => null}
      onPrepareGenerateAutomationCode={onPrepareGenerateAutomationCode}
      onGenerateAutomationCode={onGenerateAutomationCode}
      onTestAutomationCode={onTestAutomationCode}
      onSaved={(savedAutomation) => navigateWithinShell({ view: "automation", automationId: savedAutomation.config.id })}
    />
  );
}

export function AutomationsView({
  automations,
  workspaces,
  models,
  modelsLoading,
  modelsWorkspaceId,
  lastModel,
  selectedWorkspaceId: _selectedWorkspaceId,
  onWorkspaceChange,
  onUpdateAutomation,
  onPrepareGenerateAutomationCode,
  onGenerateAutomationCode,
  onTestAutomationCode,
  onDeleteRun,
  history,
  route,
  navigateWithinShell,
  branches,
  branchesLoading,
  branchesWorkspaceId,
  currentBranch,
  defaultBranch,
  loading,
  error,
  editingAutomationId,
  onSavedAutomationEdit,
}: {
  automations: Automation[];
  workspaces: Workspace[];
  models: ModelInfo[];
  modelsLoading: boolean;
  modelsWorkspaceId: string | null;
  lastModel: ModelConfig | null;
  selectedWorkspaceId: string | null;
  onWorkspaceChange: (workspaceId: string | null, directory: string) => void;
  onUpdateAutomation: UseAutomationsResult["updateAutomation"];
  onPrepareGenerateAutomationCode: UseAutomationsResult["prepareGenerateAutomationCode"];
  onGenerateAutomationCode: UseAutomationsResult["generateAutomationCode"];
  onTestAutomationCode: UseAutomationsResult["testAutomationCode"];
  onDeleteRun: UseAutomationsResult["deleteRun"];
  history: AutomationHistory;
  route: WebAppRoute;
  navigateWithinShell: (route: WebAppRoute) => void;
  branches: BranchInfo[];
  branchesLoading: boolean;
  branchesWorkspaceId: string | null;
  currentBranch: string;
  defaultBranch: string;
  loading: boolean;
  error: string | null;
  editingAutomationId: string | null;
  onSavedAutomationEdit: (automation: Automation) => void;
}) {
  const navigateHome = useCallback(
    () => navigateWithinShell({ view: "home" }),
    [navigateWithinShell],
  );

  if (route.view === "automation") {
    const automationId = getRouteString(route, "automationId");
    if (!automationId) {
      return (
        <ErrorState
          title="Invalid route"
          description="The automation route is missing its automation identifier. Use the sidebar or home button to continue."
        />
      );
    }
    const automation = automations.find((item) => item.config.id === automationId);
    if (!automation) {
      return loading ? (
        <LoadingState title="Loading automation" routePending />
      ) : (
        <ErrorState title="Automation not found" description="The selected automation no longer exists." />
      );
    }
    return (
      <AutomationDetail
        automation={automation}
        runs={history.automationId === automationId ? history.runs : undefined}
        runsError={history.automationId === automationId ? history.error : undefined}
        workspaces={workspaces}
        workspacesLoading={false}
        workspaceError={null}
        models={models}
        modelsLoading={modelsLoading}
        modelsWorkspaceId={modelsWorkspaceId}
        lastModel={lastModel}
        branches={branches}
        branchesLoading={branchesLoading}
        branchesWorkspaceId={branchesWorkspaceId}
        currentBranch={currentBranch}
        defaultBranch={defaultBranch}
        editing={editingAutomationId === automation.config.id}
        onWorkspaceChange={onWorkspaceChange}
        onUpdateAutomation={onUpdateAutomation}
        onPrepareGenerateAutomationCode={onPrepareGenerateAutomationCode}
        onGenerateAutomationCode={onGenerateAutomationCode}
        onTestAutomationCode={onTestAutomationCode}
        onDeleteRun={onDeleteRun}
        onSavedEdit={onSavedAutomationEdit}
        onNavigate={navigateWithinShell}
      />
    );
  }

  if (route.view === "automation-run") {
    const automationId = getRouteString(route, "automationId");
    const runId = getRouteString(route, "runId");
    if (!automationId || !runId) {
      return (
        <ErrorState
          title="Invalid route"
          description="The automation run route is missing an identifier. Use the sidebar or home button to continue."
        />
      );
    }
    const initialRun = history.runs?.find((run) => run.id === runId && run.automationId === automationId) ?? null;
    return (
      <AutomationRunDetail
        key={`automation-run:${runId}`}
        runId={runId}
        initialRun={initialRun}
        onMissingEntity={navigateHome}
        onBack={() => navigateWithinShell({ view: "automation", automationId })}
      />
    );
  }

  const workspaceId = route.view === "automations" ? getRouteString(route, "workspaceId") : undefined;
  const workspace = workspaces.find((item) => item.id === workspaceId) ?? null;
  const visibleAutomations = workspace
    ? automations.filter((automation) => automation.config.workspaceId === workspace.id)
    : automations;

  return (
    <AutomationWorkspaceList
      automations={visibleAutomations}
      loading={loading}
      error={error}
      onNavigate={navigateWithinShell}
    />
  );
}
