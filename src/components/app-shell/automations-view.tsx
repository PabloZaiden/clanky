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
import { AutomationIcon } from "../common/Icons";
import { AutomationRow, AutomationStatusPill, formatDate, scheduleText, sourceLabel } from "../ConfiguredAutomationsSection";
import { DestinationBack, DestinationIcon, DestinationSection } from "./destination-section";
import { automationContextFields, getRouteString } from "./route-fields";
import { getPrivateHidden } from "./shell-sidebar-utils";
import { automationChatRoute } from "./shell-sidebar-automation";
import { AutomationSettings } from "./automation-settings";
import { AutomationRunForm } from "./automation-run-form";
import { AutomationRunDetail } from "./automation-run";
import { AutomationGraph } from "./automation-graph";
import { elapsed, runLabel, StepContract } from "./automation-values";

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
    <DestinationSection title="Run history" icon={<ActivityIcon />}>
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
    </DestinationSection>
  );
}

function revealContract(node: HTMLHeadingElement | null) {
  node?.scrollIntoView({ block: "nearest" });
}

function AutomationDetail({ automation, history, onNavigate, showRun }: {
  automation: Automation;
  history: AutomationHistory;
  onNavigate: Navigate;
  showRun: boolean;
}) {
  const readOnly = useWorkspaceReadOnly();
  const { config } = automation;
  const { definition, source } = config;
  const [list, setList] = useState(false);
  const [selected, setSelected] = useState<string>();
  const graph = !list && definition.steps.length > 1;
  const names = new Map(definition.steps.map(({ id, name }) => [id, name]));
  return (
    <div className="mx-auto max-w-[960px] space-y-5 [overflow-wrap:anywhere]">
      <DestinationBack label="Workspace automations" onBack={() => onNavigate({ view: "automations", workspaceId: config.workspaceId })} />
      <DestinationSection title={sourceLabel(source)}
        icon={<DestinationIcon name="branch" />}
        actions={!readOnly && <div className="flex flex-wrap">
          {isManualSource(source) && !config.retired && <Button size="sm" icon={<PlayIcon />} disabled={Boolean(config.issue)}
            onClick={() => onNavigate({ view: "automation", automationId: config.id, action: "run" })}>Run</Button>}
          <Button size="sm" icon={<EditIcon />} onClick={() => onNavigate(automationChatRoute(automation))}>Edit in chat</Button>
        </div>}>
        <p>{scheduleText(automation)}</p>
        {config.issue && <ErrorState description={config.issue} />}
      </DestinationSection>
      <DestinationSection title="Steps" icon={<AutomationIcon />} actions={definition.steps.length > 1 &&
        <Button size="sm" onClick={() => setList(!list)}>{graph ? "List" : "Graph"}</Button>}>
        {graph && <AutomationGraph definition={definition} selected={selected}
          onSelect={key => setSelected(key === selected ? undefined : key)} />}
        {definition.steps.map((step) => graph ? selected === step.id &&
          <div key={step.id} className="mt-3 space-y-2">
            <h3 className="scroll-mb-36 font-semibold" ref={revealContract}>{step.name}</h3>
            <StepContract step={step} config={config} />
          </div> : (
          <details key={step.id} className="border-b border-(--wapp-border) py-2">
            <summary className="min-h-11 cursor-pointer">
              <span className="font-medium">{step.name}</span>
              <span className="ml-2 text-sm text-(--wapp-muted)">
                {step.kind === "code" ? "Code" : "Agent"}{step.each && " · Per item"}
              </span>
              <span className="block text-sm text-(--wapp-muted)">
                {step.dependsOn.length ? `After ${step.dependsOn.map((key) => names.get(key)).join(", ")}` : "Independent"}
              </span>
            </summary>
            <div className="mt-2 space-y-2">
              <StepContract step={step} config={config} />
            </div>
          </details>
        ))}
      </DestinationSection>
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
