import { useState } from "react";
import {
  Button, ConfirmModal, DataList, DataListRow, EmptyState, ErrorState, LoadingState, SelectField, useLiveQuery, type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { Automation, AutomationRun, Chat, Workspace } from "@/shared";
import type { BranchInfo } from "@/contracts";
import { isManualSource } from "@/shared/automation-workflow";
import { isAutomationRunActiveStatus } from "@/shared/automation";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";
import type { AutomationHistory, UseAutomationsResult } from "../../hooks/useAutomations";
import { apiRequest } from "../../lib/api-client";
import { useWorkspaceRepositories } from "../common/repository-base-fields";
import { ActivityIcon, EditIcon, PlayIcon, RefreshIcon, TrashIcon } from "../common";
import { AutomationRow, AutomationStatusPill, formatDate, scheduleText, sourceLabel } from "../ConfiguredAutomationsSection";
import { DestinationBack } from "./destination-section";
import { automationContextFields, getRouteString } from "./route-fields";
import { getPrivateHidden } from "./shell-sidebar-utils";
import { automationChatRoute, automationStatusLabel } from "./shell-sidebar-automation";
import { AutomationSettings } from "./automation-settings";
import { AutomationRunForm } from "./automation-run-form";
import { AutomationRunDetail } from "./automation-run";
import { AutomationGraph } from "./automation-graph";
import { DataValue, FormatToggle, SchemaFields, StructuredFields, elapsed, runLabel } from "./automation-values";

type Navigate = (route: WebAppRoute) => void;

const MAX_BRANCH_CACHE_ENTRIES = 24;
const branchListCache = new Map<string, BranchInfo[]>();

function writeBranchCache(key: string, branches: BranchInfo[]) {
  branchListCache.delete(key);
  branchListCache.set(key, branches);
  while (branchListCache.size > MAX_BRANCH_CACHE_ENTRIES) {
    const oldest = branchListCache.keys().next().value;
    if (oldest === undefined) break;
    branchListCache.delete(oldest);
  }
}

function ContextPicker({ workspace, chats, route, onNavigate, showPrivateItems }: {
  workspace: Workspace;
  chats: readonly Chat[];
  route: WebAppRoute;
  onNavigate: Navigate;
  showPrivateItems: boolean;
}) {
  const branchCacheKey = `${workspace.id}\0${workspace.directory}`;
  const branches = useLiveQuery({
    enabled: workspace.workspaceType === "git",
    deps: [branchCacheKey],
    load: async signal => {
      const response = await apiRequest<{ branches: BranchInfo[] }>(
        `/api/git/branches?workspaceId=${encodeURIComponent(workspace.id)}`,
        { signal, action: "Load branches" },
      );
      writeBranchCache(branchCacheKey, response.branches);
      return response;
    },
  });
  const cachedBranches = workspace.workspaceType === "git" ? branchListCache.get(branchCacheKey) : undefined;
  const branchList = branches.data?.branches ?? (!branches.error ? cachedBranches : undefined);
  const repositories = useWorkspaceRepositories(workspace);
  const worktrees = chats.filter(({ config }) => config.workspaceId === workspace.id && config.scope === "workspace" &&
    !config.deletedAt && !getPrivateHidden(config, [workspace], showPrivateItems));
  const refs = workspace.workspaceType === "multi-git"
    ? repositories.data?.flatMap(repo => repo.refs.map(branch => ({ repository: repo.name, branch })))
    : branchList?.flatMap(({ ref }) => ref ? [{ repository: "", branch: ref }] : []);
  const target = { view: "automations", workspaceId: workspace.id };
  const selected = route["contextChatId"] ? `chat:${route["contextChatId"]}` : route["branch"]
    ? JSON.stringify([route["repository"] ?? "", route["branch"]]) : "";
  const options = [
    ...worktrees.map(({ config }) => ({ key: `chat:${config.id}`, label: `Chat: ${config.name}`, route: { ...target, contextChatId: config.id } })),
    ...(refs ?? []).map(({ repository, branch }) => ({
      key: JSON.stringify([repository, branch]),
      label: [repository, branch.replace(/^refs\/(?:heads|remotes)\//, "")].filter(Boolean).join(" / "),
      route: { ...target, branch, ...(repository && { repository }) },
    })),
  ];
  return <>
    <SelectField label="Context" fieldWidth="full" value={selected} onChange={event => {
      const key = event.target.value;
      const next = options.find(item => item.key === key);
      if (next) onNavigate(next.route);
      else if (!key) onNavigate(target);
    }}>
      <option value="">Default branch</option>
      {selected && !options.some(item => item.key === selected) &&
        <option value={selected} disabled>{branches.loading || repositories.loading ? "Loading…" : "Unavailable"}</option>}
      {options.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
    </SelectField>
    {(branches.error || repositories.error) && <ErrorState description={branches.error?.message ?? repositories.error?.message} />}
  </>;
}

function RunHistory({ automation, history, onNavigate }: {
  automation: Automation;
  history: AutomationHistory;
  onNavigate: Navigate;
}) {
  const readOnly = useWorkspaceReadOnly();
  const [target, setTarget] = useState<AutomationRun>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const runs = history.automationId === automation.config.id ? history.runs : undefined;
  async function confirm() {
    if (!target || busy) return;
    setBusy(true);
    try {
      if (!(await history.deleteRun(target.id)).success) throw new Error("Unable to delete this run.");
      setTarget(undefined);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="Run history" className="min-w-0 space-y-3 rounded-xl border border-(--wapp-border) p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">
          <span className="text-(--wapp-primary) [&_svg]:size-4"><ActivityIcon /></span>
          Run history
        </h2>
        {runs && !history.newer && !history.older && (
          <span className="text-xs tabular-nums text-(--wapp-muted)">
            {runs.length} {runs.length === 1 ? "run" : "runs"}
          </span>
        )}
      </div>
      {history.error && <ErrorState description={history.error} />}
      {!runs && !history.error && <LoadingState title="Loading runs" />}
      {runs?.length === 0 && <p className="text-sm text-(--wapp-muted)">{history.newer ? "No older runs" : "No runs yet"}</p>}
      <DataList>
        {runs?.map((run) => (
          <DataListRow key={run.id} title={runLabel(run)}
            description={[sourceLabel(run.configSnapshot.source), elapsed(run)].filter(Boolean).join(" · ")}
            meta={run.error?.message ?? run.skipReason} metaPlacement="below"
            badge={<AutomationStatusPill status={run.status} />}
            onClick={() => onNavigate({ view: "automation-run", automationId: run.automationId, runId: run.id })}
            actions={!readOnly && !isAutomationRunActiveStatus(run.status) && (
              <Button size="sm" icon={<TrashIcon />} aria-label={`Delete run: ${runLabel(run)}`} title="Delete run"
                onClick={() => { setError(undefined); setTarget(run); }} />
            )} />
        ))}
      </DataList>
      {(history.newer || history.older) && <div className="flex flex-wrap justify-end gap-2">
        {history.newer && <Button size="sm" onClick={history.newer}>Newer runs</Button>}
        {history.older && <Button size="sm" onClick={history.older}>Older runs</Button>}
      </div>}
      <ConfirmModal isOpen={Boolean(target) && !readOnly} title="Delete run?" variant="danger" confirmLabel="Delete run"
        message={`Delete the run of “${automation.config.name}” from ${formatDate(target?.createdAt)}? This cannot be undone.`}
        loading={busy} onClose={() => { if (!busy) setTarget(undefined); }} onConfirm={() => void confirm()}>
        {error && <ErrorState description={error} />}
      </ConfirmModal>
    </section>
  );
}

function StepKindDot({ kind }: { kind: "code" | "agent" }) {
  return (
    <span
      aria-hidden
      className={`inline-block size-2 shrink-0 rounded-full ${kind === "agent" ? "bg-(--wapp-primary)" : "bg-(--wapp-muted)"}`}
    />
  );
}

function TagRow({ label, items, mono = false, emptyText }: {
  label: string;
  items: readonly string[];
  mono?: boolean;
  emptyText?: string;
}) {
  if (items.length === 0 && !emptyText) return null;
  return (
    <div className="rounded-lg bg-(--wapp-surface) px-3 py-2">
      <div className="mb-1 text-xs font-medium text-(--wapp-muted)">{label}</div>
      {items.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {items.map((item) => (
            <span
              key={item}
              className={`rounded-md border border-(--wapp-border) bg-(--wapp-surface-pill) px-2 py-0.5 text-xs [overflow-wrap:anywhere] ${mono ? "font-mono" : ""}`}
            >
              {item}
            </span>
          ))}
        </div>
      ) : (
        <span className="text-xs text-(--wapp-muted)">{emptyText}</span>
      )}
    </div>
  );
}

function hasVisibleToolPolicy(tools?: { allow?: string[]; add?: string[]; deny?: string[] }): boolean {
  return Boolean(tools && (tools.allow !== undefined || tools.add?.length || tools.deny?.length));
}

function ToolPolicyRows({ tools }: { tools: { allow?: string[]; add?: string[]; deny?: string[] } }) {
  return (
    <>
      {tools.allow !== undefined && <TagRow label="Allowed tools" items={tools.allow} mono emptyText="No optional tools" />}
      {tools.add && <TagRow label="Added tools" items={tools.add} mono />}
      {tools.deny && <TagRow label="Denied tools" items={tools.deny} mono />}
    </>
  );
}

function AutomationDetail({ automation, history, onNavigate, showRun }: {
  automation: Automation;
  history: AutomationHistory;
  onNavigate: Navigate;
  showRun: boolean;
}) {
  const readOnly = useWorkspaceReadOnly();
  const { config, state } = automation;
  const { definition, source } = config;
  const [selected, setSelected] = useState<string>();
  const [showGraph, setShowGraph] = useState(true);
  const [rawJson, setRawJson] = useState(false);

  const steps = definition.steps;
  const hasGraph = steps.length > 1;
  const stepById = new Map(steps.map((step) => [step.id, step]));
  const selectedStep = selected ? stepById.get(selected) : undefined;
  const selectedId = selectedStep?.id;
  const toggleStep = (id: string) => {
    setSelected(id === selectedId ? undefined : id);
  };

  const agentCount = steps.filter((step) => step.kind === "agent").length;
  const codeCount = steps.length - agentCount;
  const kindSummary = [
    agentCount > 0 ? `${agentCount} agent` : null,
    codeCount > 0 ? `${codeCount} code` : null,
  ].filter(Boolean).join(" · ");

  const scheduledInputEntries = definition.schedule?.inputs
    ? Object.entries(definition.schedule.inputs).map(([key, value]) => ({ key, label: key, value }))
    : [];

  const customToolEntries = definition.customTools ? Object.entries(definition.customTools) : [];
  const hasWorkflowConfig = Boolean(
    definition.repositories?.length
    || definition.agent
    || definition.contextFiles?.length
    || definition.contextModule
    || definition.skills?.length
    || customToolEntries.length
    || definition.inheritInstructions === false
    || definition.inheritSkills === false,
  );

  const upstreamSteps = selectedStep
    ? selectedStep.dependsOn.map((id) => stepById.get(id)).filter((step): step is NonNullable<typeof step> => Boolean(step))
    : [];
  const downstreamSteps = selectedStep
    ? steps.filter((step) => step.dependsOn.includes(selectedStep.id))
    : [];
  const selectedBindingEntries = selectedStep?.in ? Object.entries(selectedStep.in) : [];
  const hasSelectedConfig = Boolean(
    selectedStep && (
      upstreamSteps.length > 0
      || downstreamSteps.length > 0
      || selectedStep.module
      || selectedStep.agent
      || selectedStep.contextFiles?.length
      || selectedStep.contextModule
      || selectedStep.skills?.length
      || hasVisibleToolPolicy(selectedStep.tools)
      || selectedStep.inheritInstructions === false
      || selectedStep.inheritSkills === false
    ),
  );

  const statusLabel = automationStatusLabel(automation);
  const schedule = scheduleText(automation);
  const showSchedule = schedule !== statusLabel;
  const selectedInputProps = selectedStep?.input && typeof selectedStep.input["properties"] === "object"
    && selectedStep.input["properties"] !== null && !Array.isArray(selectedStep.input["properties"])
    ? (selectedStep.input["properties"] as Record<string, unknown>)
    : undefined;
  const standaloneBindings = selectedBindingEntries.filter(([field]) => !(selectedInputProps && field in selectedInputProps));

  return (
    <div className="mx-auto max-w-[1200px] space-y-4 [overflow-wrap:anywhere]">
      <DestinationBack label="Workspace automations" onBack={() => onNavigate({ view: "automations", workspaceId: config.workspaceId })} />

      <div className="space-y-2 border-b border-(--wapp-border) pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <AutomationStatusPill status={state.status} label={statusLabel} />
            {showSchedule && <span className="font-medium">{schedule}</span>}
            <span className="text-sm tabular-nums text-(--wapp-muted)">
              {steps.length} {steps.length === 1 ? "step" : "steps"}
            </span>
            <span className="text-sm text-(--wapp-muted)">· {sourceLabel(source)}</span>
          </div>
          {!readOnly && (
            <div className="flex flex-wrap gap-2">
              {isManualSource(source) && !config.retired && (
                <Button size="sm" icon={<PlayIcon />} disabled={Boolean(config.issue)}
                  onClick={() => onNavigate({ view: "automation", automationId: config.id, action: "run" })}>
                  Run
                </Button>
              )}
              <Button size="sm" icon={<EditIcon />} onClick={() => onNavigate(automationChatRoute(automation))}>
                Edit in chat
              </Button>
            </div>
          )}
        </div>
        {definition.description && <p className="text-sm text-(--wapp-muted)">{definition.description}</p>}
        {config.issue && <ErrorState description={config.issue} />}
      </div>

      {hasGraph && (
        <section aria-label="Workflow graph" className="rounded-xl border border-(--wapp-border) p-3">
          <div className={`flex flex-wrap items-center justify-between gap-2 ${showGraph ? "mb-2" : ""}`}>
            <h2 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">
              <span className="text-(--wapp-primary) [&_svg]:size-4"><ActivityIcon /></span>
              Graph · {steps.length} steps
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {selectedId && (
                <Button size="sm" onClick={() => setSelected(undefined)}>Show entire workflow</Button>
              )}
              <Button size="sm" aria-expanded={showGraph} onClick={() => setShowGraph(!showGraph)}>
                {showGraph ? "Hide graph" : "Show graph"}
              </Button>
            </div>
          </div>
          {showGraph && (
            <AutomationGraph
              definition={definition}
              selected={selectedId}
              onSelect={toggleStep}
            />
          )}
        </section>
      )}

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        <nav aria-label="Workflow steps" className="space-y-1 rounded-xl border border-(--wapp-border) p-1.5">
          <button
            type="button"
            aria-current={!selectedId ? "true" : undefined}
            onClick={() => setSelected(undefined)}
            className={`block w-full cursor-pointer rounded-lg border px-2.5 py-2 text-left transition-colors ${
              !selectedId
                ? "border-(--wapp-primary) bg-(--wapp-surface-pill)"
                : "border-transparent hover:bg-(--wapp-surface)"
            }`}
          >
            <span className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-sm font-semibold">Workflow overview</span>
              <span className="shrink-0 text-xs tabular-nums text-(--wapp-muted)">
                {steps.length} {steps.length === 1 ? "step" : "steps"}
              </span>
            </span>
            {kindSummary && (
              <span className="mt-0.5 block text-xs text-(--wapp-muted)">{kindSummary}</span>
            )}
          </button>

          <div className="my-1 border-t border-(--wapp-border)" />

          {steps.map((step) => {
            const isSelected = selectedId === step.id;
            const depsText = step.dependsOn.length > 0
              ? `After ${step.dependsOn.map((id) => stepById.get(id)?.name ?? id).join(", ")}`
              : "Independent";
            const target = step.kind === "code" ? step.module : (step.model ?? config.model).modelID;
            return (
              <button
                key={step.id}
                type="button"
                aria-current={isSelected ? "true" : undefined}
                onClick={() => toggleStep(step.id)}
                className={`block w-full cursor-pointer rounded-lg border px-2.5 py-2 text-left transition-colors ${
                  isSelected
                    ? "border-(--wapp-primary) bg-(--wapp-surface-pill)"
                    : "border-transparent hover:bg-(--wapp-surface)"
                }`}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
                    <StepKindDot kind={step.kind} />
                    <span className="truncate">{step.name}</span>
                  </span>
                  <span className="shrink-0 rounded-md bg-(--wapp-surface) px-1.5 py-0.5 text-[11px] text-(--wapp-muted)">
                    {step.kind === "agent" ? "Agent" : "Code"}
                  </span>
                </span>
                <span className="mt-0.5 block truncate text-xs text-(--wapp-muted)">
                  {depsText}{step.each ? ` · Per ${step.each.key}` : ""}
                </span>
                {target && (
                  <span className="mt-0.5 block truncate font-mono text-xs text-(--wapp-muted)">
                    {target}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="min-w-0 space-y-4">
          {!selectedStep ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--wapp-border) px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold">Workflow overview</h2>
                  {kindSummary && (
                    <span className="rounded-md bg-(--wapp-surface) px-2 py-0.5 text-xs text-(--wapp-muted)">
                      {kindSummary}
                    </span>
                  )}
                  {agentCount > 0 && (
                    <span className="font-mono text-xs text-(--wapp-muted)">
                      {config.model.modelID}
                    </span>
                  )}
                </div>
                <FormatToggle raw={rawJson} onChange={setRawJson} />
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <section aria-label="Workflow inputs" className="min-w-0 space-y-3 rounded-xl border border-(--wapp-border) p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Workflow inputs</h3>
                  <SchemaFields schema={definition.input} raw={rawJson} emptyText="No inputs" />
                  {scheduledInputEntries.length > 0 && (
                    <div className="space-y-2 border-t border-(--wapp-border) pt-3">
                      <div className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Scheduled defaults</div>
                      <StructuredFields
                        entries={scheduledInputEntries}
                        raw={rawJson}
                        rawPayload={definition.schedule?.inputs}
                      />
                    </div>
                  )}
                </section>

                <section aria-label="Workflow steps summary" className="min-w-0 space-y-2 rounded-xl border border-(--wapp-border) p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Steps</h3>
                  <div className="space-y-1.5">
                    {steps.map((step) => {
                      const depsText = step.dependsOn.length > 0
                        ? `After ${step.dependsOn.map((id) => stepById.get(id)?.name ?? id).join(", ")}`
                        : "Independent";
                      const target = step.kind === "code" ? step.module : (step.model ?? config.model).modelID;
                      return (
                        <button
                          key={step.id}
                          type="button"
                          onClick={() => toggleStep(step.id)}
                          className="block w-full cursor-pointer rounded-lg border border-(--wapp-border) bg-(--wapp-surface) px-3 py-2 text-left transition-colors hover:border-(--wapp-primary)"
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
                              <StepKindDot kind={step.kind} />
                              <span className="truncate">{step.name}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5">
                              {step.each && (
                                <span className="rounded-md border border-(--wapp-border) px-1.5 py-0.5 text-[11px] text-(--wapp-muted)">
                                  Per {step.each.key}
                                </span>
                              )}
                              <span className="rounded-md bg-(--wapp-surface-pill) px-2 py-0.5 text-xs text-(--wapp-muted)">
                                {step.kind === "agent" ? "Agent" : "Code"}
                              </span>
                            </span>
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-(--wapp-muted)">
                            <span className="truncate">{depsText}</span>
                            {target && <span className="truncate font-mono">{target}</span>}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              </div>

              {hasWorkflowConfig && (
                <section aria-label="Workflow configuration" className="min-w-0 space-y-2 rounded-xl border border-(--wapp-border) p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Configuration</h3>
                  <div className="space-y-2">
                    {definition.repositories && <TagRow label="Repositories" items={definition.repositories} mono />}
                    {definition.agent && <TagRow label="Agent" items={[definition.agent]} mono />}
                    {definition.contextFiles && <TagRow label="Context files" items={definition.contextFiles} mono />}
                    {definition.contextModule && <TagRow label="Context module" items={[definition.contextModule]} mono />}
                    {definition.skills && <TagRow label="Skills" items={definition.skills} mono />}
                    {customToolEntries.length > 0 && (
                      <div className="rounded-lg bg-(--wapp-surface) px-3 py-2">
                        <div className="mb-1 text-xs font-medium text-(--wapp-muted)">Custom tools</div>
                        <div className="space-y-1">
                          {customToolEntries.map(([name, tool]) => (
                            <div key={name} className="flex flex-wrap items-baseline gap-x-2 text-xs">
                              <span className="font-mono font-semibold">{name}</span>
                              <span className="font-mono text-(--wapp-muted)">{tool.module}</span>
                              {tool.description && <span className="text-(--wapp-muted)">{tool.description}</span>}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {(definition.inheritInstructions === false || definition.inheritSkills === false) && (
                      <TagRow
                        label="Inheritance"
                        items={[
                          ...(definition.inheritInstructions === false ? ["Workspace instructions off"] : []),
                          ...(definition.inheritSkills === false ? ["Workspace skills off"] : []),
                        ]}
                      />
                    )}
                  </div>
                </section>
              )}
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--wapp-border) px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold">{selectedStep.name}</h2>
                  <span className="rounded-md bg-(--wapp-surface) px-2 py-0.5 text-xs text-(--wapp-muted)">
                    {selectedStep.kind === "agent" ? "Agent" : "Code"}
                  </span>
                  {selectedStep.each && (
                    <span className="rounded-md bg-(--wapp-surface) px-2 py-0.5 text-xs text-(--wapp-muted)">
                      Per {selectedStep.each.key}
                    </span>
                  )}
                  <span className="font-mono text-xs text-(--wapp-muted)">
                    {selectedStep.kind === "code" ? selectedStep.module : (selectedStep.model ?? config.model).modelID}
                  </span>
                </div>
                <FormatToggle raw={rawJson} onChange={setRawJson} />
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <section aria-label="Step inputs" className="min-w-0 space-y-3 rounded-xl border border-(--wapp-border) p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Inputs</h3>
                  {!selectedStep.each && selectedBindingEntries.length === 0 && !selectedStep.input ? (
                    <p className="text-sm text-(--wapp-muted)">No inputs</p>
                  ) : (
                    <div className="space-y-3">
                      {selectedStep.each && (
                        <div className="rounded-lg bg-(--wapp-surface) px-3 py-2 text-xs">
                          <span className="font-medium text-(--wapp-muted)">For each </span>
                          <span className="font-mono text-(--wapp-primary)">{selectedStep.each.from}</span>
                          <span className="font-medium text-(--wapp-muted)"> by </span>
                          <span className="font-mono font-semibold">{selectedStep.each.key}</span>
                        </div>
                      )}
                      {rawJson ? (
                        <>
                          {selectedBindingEntries.length > 0 && <DataValue label="Bindings" value={selectedStep.in} raw />}
                          {selectedStep.input && (
                            <div className={selectedBindingEntries.length > 0 ? "space-y-2 border-t border-(--wapp-border) pt-3" : "space-y-2"}>
                              {selectedBindingEntries.length > 0 && (
                                <div className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Schema</div>
                              )}
                              <SchemaFields schema={selectedStep.input} raw />
                            </div>
                          )}
                        </>
                      ) : (
                        <>
                          {standaloneBindings.length > 0 && (
                            <div className="space-y-2">
                              {standaloneBindings.map(([field, expr]) => (
                                <div key={field} className="rounded-lg bg-(--wapp-surface) px-3 py-2 text-xs">
                                  <span className="font-semibold [overflow-wrap:anywhere]">{field}</span>
                                  <span className="ml-2 font-mono text-(--wapp-primary) [overflow-wrap:anywhere]">← {expr}</span>
                                </div>
                              ))}
                            </div>
                          )}
                          {selectedStep.input && (
                            <SchemaFields schema={selectedStep.input} bindings={selectedStep.in} />
                          )}
                        </>
                      )}
                    </div>
                  )}
                </section>

                <section aria-label="Step output" className="min-w-0 space-y-2 rounded-xl border border-(--wapp-border) p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Output</h3>
                  <SchemaFields schema={selectedStep.output} raw={rawJson} emptyText="No output schema" />
                </section>
              </div>

              {selectedStep.prompt && (
                <section aria-label="Step prompt" className="min-w-0 space-y-2 rounded-xl border border-(--wapp-border) p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Prompt</h3>
                  <div className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-(--wapp-surface) p-3 text-sm leading-relaxed [overflow-wrap:anywhere]">
                    {selectedStep.prompt}
                  </div>
                </section>
              )}

              {hasSelectedConfig && (
                <section aria-label="Step configuration" className="min-w-0 space-y-2 rounded-xl border border-(--wapp-border) p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Configuration</h3>
                  <div className="space-y-2">
                    {upstreamSteps.length > 0 && (
                      <div className="rounded-lg bg-(--wapp-surface) px-3 py-2">
                        <div className="mb-1 text-xs font-medium text-(--wapp-muted)">After</div>
                        <div className="flex flex-wrap gap-1.5">
                          {upstreamSteps.map((dep) => (
                            <button
                              key={dep.id}
                              type="button"
                              onClick={() => setSelected(dep.id)}
                              className="cursor-pointer rounded-md border border-(--wapp-border) bg-(--wapp-surface-pill) px-2 py-0.5 text-xs transition-colors hover:border-(--wapp-primary)"
                            >
                              {dep.name}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {downstreamSteps.length > 0 && (
                      <div className="rounded-lg bg-(--wapp-surface) px-3 py-2">
                        <div className="mb-1 text-xs font-medium text-(--wapp-muted)">Feeds</div>
                        <div className="flex flex-wrap gap-1.5">
                          {downstreamSteps.map((next) => (
                            <button
                              key={next.id}
                              type="button"
                              onClick={() => setSelected(next.id)}
                              className="cursor-pointer rounded-md border border-(--wapp-border) bg-(--wapp-surface-pill) px-2 py-0.5 text-xs transition-colors hover:border-(--wapp-primary)"
                            >
                              {next.name}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {selectedStep.module && <TagRow label="Module" items={[selectedStep.module]} mono />}
                    {selectedStep.agent && <TagRow label="Agent" items={[selectedStep.agent]} mono />}
                    {selectedStep.contextFiles && <TagRow label="Context files" items={selectedStep.contextFiles} mono />}
                    {selectedStep.contextModule && <TagRow label="Context module" items={[selectedStep.contextModule]} mono />}
                    {selectedStep.skills && <TagRow label="Skills" items={selectedStep.skills} mono />}
                    {selectedStep.tools && <ToolPolicyRows tools={selectedStep.tools} />}
                    {(selectedStep.inheritInstructions === false || selectedStep.inheritSkills === false) && (
                      <TagRow
                        label="Inheritance"
                        items={[
                          ...(selectedStep.inheritInstructions === false ? ["Workspace instructions off"] : []),
                          ...(selectedStep.inheritSkills === false ? ["Workspace skills off"] : []),
                        ]}
                      />
                    )}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>

      <RunHistory automation={automation} history={history} onNavigate={onNavigate} />

      {showRun && !readOnly && !config.issue && !config.retired && (
        <AutomationRunForm key={source.revision} automation={automation} onNavigate={onNavigate}
          onClose={() => onNavigate({ view: "automation", automationId: config.id })} />
      )}
    </div>
  );
}

export function AutomationsView({
  catalog, chats, workspaces, history, showPrivateItems, route, navigateWithinShell,
}: {
  catalog: UseAutomationsResult;
  chats: readonly Chat[];
  workspaces: Workspace[];
  history: AutomationHistory;
  showPrivateItems: boolean;
  route: WebAppRoute;
  navigateWithinShell: Navigate;
}) {
  const { routeItems: automations, loading, error, issues } = catalog;
  const workspaceId = getRouteString(route, "workspaceId");
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  const scoped = Boolean(route["branch"] || route["contextChatId"]);
  const onNavigate: Navigate = next => navigateWithinShell({ ...automationContextFields(route), ...next });
  if (route.view !== "automations") {
    const id = getRouteString(route, "automationId");
    const automation = automations.find(({ config }) => config.id === id);
    if (!automation || (workspaceId && automation.config.workspaceId !== workspaceId)) return loading ? <LoadingState title="Loading automation" routePending />
      : <>
          {workspace && <DestinationBack label="Workspace automations" onBack={() => onNavigate({ view: "automations" })} />}
          <ErrorState title="Automation not found" description={error ?? issues[0]} />
        </>;
    if (route.view === "automation-run") {
      const runId = getRouteString(route, "runId");
      return runId ? <AutomationRunDetail key={runId} automation={automation} runId={runId}
        history={history} historyOnly={catalog.historyOnly} initialStep={getRouteString(route, "step")} onNavigate={onNavigate} />
        : <ErrorState title="Run not found" />;
    }
    return <AutomationDetail key={id} automation={automation} history={history}
      showRun={route["action"] === "run"} onNavigate={onNavigate} />;
  }

  if (!workspace) return <ErrorState title="Workspace unavailable" />;
  const items = automations.filter(({ config }) => config.workspaceId === workspace.id);
  return (
    <div className="mx-auto max-w-[960px] space-y-5">
      <DestinationBack label="Back to workspace" onBack={() => navigateWithinShell({ view: "workspace", workspaceId: workspace.id })} />
      {workspace.workspaceType !== "directory" && <ContextPicker key={workspace.id} workspace={workspace} chats={chats} route={route}
        onNavigate={navigateWithinShell} showPrivateItems={showPrivateItems} />}
      {scoped && <Button icon={<RefreshIcon />} disabled={catalog.refreshingContext} onClick={() => void catalog.refreshContext()}>Refresh</Button>}
      {!scoped && workspace.access !== "read" && !getPrivateHidden(workspace, [], showPrivateItems)
        && <AutomationSettings key={workspace.id} workspace={workspace} />}
      {issues.map((issue, i) => <ErrorState key={i} description={issue} />)}
      {error && <ErrorState title="Unable to load automations" description={error} />}
      {loading && <LoadingState title="Loading automations" routePending />}
      {!error && !loading && !issues.length && !items.length && <EmptyState title="No automations yet" />}
      <DataList>
        {items.map(automation => <AutomationRow key={automation.config.id} automation={automation} workspace={workspace}
          privateHidden={getPrivateHidden(automation.config, [workspace], showPrivateItems)} onNavigate={onNavigate} actions />)}
      </DataList>
    </div>
  );
}
