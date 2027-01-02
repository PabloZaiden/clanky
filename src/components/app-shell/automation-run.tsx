import { useEffect, useMemo, useRef, useState } from "react";
import { Button, ErrorState, LoadingState, SelectField, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { Automation, AutomationRun, ChatSnapshot, ChatTranscript, ConversationLogEntry } from "@/shared";
import { shouldIncludeConversationTranscriptLog } from "@/shared";
import { isAutomationRunActiveStatus } from "@/shared/automation";
import type { AutomationStepRun } from "@/shared/automation-workflow";
import { useMarkdownPreference, useTranscriptResource } from "../../hooks";
import { automationRunPath, interruptAutomation, useAutomationTrace, type AutomationHistory } from "../../hooks/useAutomations";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";
import { ConversationViewer } from "../log-viewer";
import { ActivityIcon, ChatIcon, PlayIcon, StopCircleIcon, formatStatusLabel } from "../common";
import { AutomationStatusPill, formatDate, sourceLabel } from "../ConfiguredAutomationsSection";
import { DestinationBack } from "./destination-section";
import { AutomationRunForm, stepName } from "./automation-run-form";
import { automationChatRoute } from "./shell-sidebar-automation";
import { AutomationGraph } from "./automation-graph";
import {
  DataValue,
  StepContract,
  StructuredFields,
  elapsed,
  runLabel,
  stepOutcomeSummary,
} from "./automation-values";
import { RunComparison } from "./automation-comparison";

function statusColorClass(status: string): string {
  switch (status) {
    case "completed":
    case "reused":
      return "bg-(--wapp-toast-success)";
    case "failed":
    case "error":
      return "bg-(--wapp-danger)";
    case "running":
    case "starting":
      return "bg-(--wapp-primary)";
    case "skipped":
    case "interrupted":
    case "unconfirmed":
      return "bg-(--wapp-toast-warning)";
    default:
      return "bg-(--wapp-muted)";
  }
}

function StatusDot({ status }: { status: string }) {
  return <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${statusColorClass(status)}`} />;
}

function isStreamLogEntry(entry: ConversationLogEntry): boolean {
  const stream = entry.details?.["stream"];
  return stream === "stdout" || stream === "stderr";
}

function formatLogTime(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function StepLogStream({ logs, onSelectStep }: {
  logs: readonly ConversationLogEntry[];
  onSelectStep?: (stepKey: string) => void;
}) {
  return (
    <div className="max-h-96 overflow-auto rounded-lg bg-(--wapp-surface) p-2.5 font-mono text-base">
      {logs.map((entry) => {
        const isStderr = entry.details?.["stream"] === "stderr" || entry.level === "error";
        const stepKey = typeof entry.details?.["stepKey"] === "string" ? entry.details["stepKey"] : undefined;
        const message = entry.message.replace(/\n$/u, "");
        return (
          <div key={entry.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-(--wapp-border)/50 py-1.5 last:border-b-0">
            <time dateTime={entry.timestamp} className="shrink-0 text-xs tabular-nums text-(--wapp-muted)">
              {formatLogTime(entry.timestamp)}
            </time>
            {onSelectStep && stepKey && (
              <button
                type="button"
                onClick={() => onSelectStep(stepKey)}
                className="shrink-0 cursor-pointer rounded border border-(--wapp-border) bg-(--wapp-surface-pill) px-1.5 py-0.5 text-xs text-(--wapp-muted) transition-colors hover:border-(--wapp-primary) hover:text-(--wapp-text)"
              >
                {stepKey}
              </button>
            )}
            {isStderr && (
              <span className="shrink-0 rounded bg-[color-mix(in_srgb,var(--wapp-danger)_15%,transparent)] px-1.5 py-0.5 text-xs text-(--wapp-danger)">
                stderr
              </span>
            )}
            <span className={`min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] ${isStderr ? "text-(--wapp-danger)" : ""}`}>
              {message}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function TranscriptHistoryControls({
  hasOlder,
  loading,
  onLoadMore,
  onLoadFull,
}: {
  hasOlder?: boolean;
  loading: boolean;
  onLoadMore: () => Promise<void>;
  onLoadFull: () => Promise<void>;
}) {
  if (!hasOlder) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--wapp-border) bg-(--wapp-surface) px-3 py-2 text-xs text-(--wapp-muted)">
      <span>Older activity available</span>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={loading} onClick={() => void onLoadMore()}>
          {loading ? "Loading…" : "Load older"}
        </Button>
        <Button size="sm" disabled={loading} onClick={() => void onLoadFull()}>
          Load all
        </Button>
      </div>
    </div>
  );
}

function StepConversation({ chatId, active }: { chatId: string; active: boolean }) {
  const { enabled: markdownEnabled } = useMarkdownPreference();
  const resource = useTranscriptResource<ChatSnapshot["config"], ChatSnapshot>({
    resourceId: chatId, resourceLabel: "step conversation", stream: "chat",
    baseUrl: `/api/chats/${encodeURIComponent(chatId)}`,
    decodeSnapshot: (snapshot) => ({ resource: snapshot.config, transcript: snapshot.transcript }),
  });
  const githubReferenceScope = useMemo(
    () => ({ chatId, workspaceId: resource.resource?.workspaceId }),
    [chatId, resource.resource?.workspaceId],
  );
  if (resource.error || resource.notFound) return <ErrorState title="Conversation unavailable" description={resource.error ?? undefined} />;
  if (resource.loading && !resource.resource) return <LoadingState title="Loading conversation" />;
  const { transcript } = resource;
  return <ConversationViewer id="automation-step-conversation" maxHeight="32rem"
    messages={transcript.messages} logs={transcript.logs} toolCalls={transcript.toolCalls}
    isActive={active} markdownEnabled={markdownEnabled} githubReferenceScope={githubReferenceScope}
    onLoadToolDetails={resource.loadToolDetails}
    hasOlderTranscript={transcript.hasOlder} onLoadMoreTranscript={resource.loadMoreTranscript}
    onLoadFullTranscript={resource.loadFullTranscript} loadingTranscript={resource.loadingTranscript}
    isResyncing={resource.isResyncing} resyncVersion={resource.resyncVersion} />;
}

function StepTiming({ step, run, now }: { step: AutomationStepRun; run: AutomationRun; now: number }) {
  if (!step.startedAt || !run.startedAt) return null;
  const origin = Date.parse(run.startedAt);
  const finish = run.completedAt ? Date.parse(run.completedAt) : now;
  const span = Math.max(1, finish - origin);
  const start = Date.parse(step.startedAt);
  const offset = Math.min(100, Math.max(0, 100 * (start - origin) / span));
  const end = step.completedAt ? Date.parse(step.completedAt) : finish;
  return <span aria-hidden className="mt-1.5 block h-1 overflow-hidden rounded-full bg-(--wapp-border)">
    <span className={`block h-full min-w-1 rounded-full ${statusColorClass(step.status)}`}
      style={{ marginLeft: `${offset}%`, width: `${Math.max(0, 100 * (end - start) / span)}%` }} />
  </span>;
}

function FormatToggle({ raw, onChange }: { raw: boolean; onChange: (raw: boolean) => void }) {
  return (
    <div role="group" aria-label="Data format" className="inline-flex rounded-lg border border-(--wapp-border) bg-(--wapp-surface) p-0.5 text-xs">
      <button
        type="button"
        aria-pressed={!raw}
        onClick={() => onChange(false)}
        className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
          !raw ? "bg-(--wapp-surface-pill) text-(--wapp-text)" : "text-(--wapp-muted) hover:text-(--wapp-text)"
        }`}
      >
        Formatted
      </button>
      <button
        type="button"
        aria-pressed={raw}
        onClick={() => onChange(true)}
        className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
          raw ? "bg-(--wapp-surface-pill) text-(--wapp-text)" : "text-(--wapp-muted) hover:text-(--wapp-text)"
        }`}
      >
        JSON
      </button>
    </div>
  );
}

type RunSnapshot = { run: AutomationRun; transcript: ChatTranscript };

export function AutomationRunDetail({ automation, runId, history, historyOnly, initialStep, onNavigate }: {
  automation: Automation;
  runId: string;
  history: AutomationHistory;
  historyOnly: boolean;
  initialStep?: string;
  onNavigate: (route: WebAppRoute) => void;
}) {
  const { config } = automation;
  const readOnly = useWorkspaceReadOnly();
  const { enabled: markdownEnabled } = useMarkdownPreference();
  const [selected, setSelected] = useState(initialStep);
  const [showGraph, setShowGraph] = useState(true);
  const [rawJson, setRawJson] = useState(false);
  const [compare, setCompare] = useState(false);
  const [restart, setRestart] = useState<string>();
  const [stopError, setStopError] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const [now, setNow] = useState(Date.now);
  const stopController = useRef<AbortController | null>(null);
  const focus = useRef<HTMLDivElement>(null);
  const restore = useRef(initialStep);
  const summary = history.runs?.find((run) => run.id === runId && run.automationId === config.id);
  const stream = useTranscriptResource<AutomationRun, RunSnapshot>({
    resourceId: runId, resourceLabel: "automation run", stream: "automation.run",
    baseUrl: automationRunPath(runId), initialResource: summary,
    decodeSnapshot: (snapshot) => ({ resource: snapshot.run, transcript: snapshot.transcript }),
  });
  const { transcript } = stream;
  const run = summary && (!stream.resource || summary.updatedAt > stream.resource.updatedAt) ? summary : stream.resource;
  const active = Boolean(run && isAutomationRunActiveStatus(run.status));
  const detail = useAutomationTrace(runId, true);
  const trace = detail.data;
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  useEffect(() => () => stopController.current?.abort(), []);
  useEffect(() => {
    if (restore.current && focus.current) {
      focus.current.scrollIntoView({ block: "nearest" });
      restore.current = undefined;
    }
  }, [run, selected]);

  if (stream.notFound || (run && run.automationId !== config.id)) return <ErrorState title="Run not found" />;
  if (!run) return stream.error ? <ErrorState description={stream.error} /> : <LoadingState title="Loading run" routePending />;
  const { steps, previousRunId } = run.trace;
  const traceStepsByKey = new Map(trace?.steps.map((item) => [item.key, item]));
  const hasGraph = run.configSnapshot.definition.steps.length > 1;
  const origin = run.configSnapshot.source.chatId;
  const completed = steps.filter((step) => step.status === "completed" || step.status === "reused").length;
  const canStart = !readOnly && !historyOnly && !config.issue && !config.retired;
  const observed = stream.realtimeStatus === "open";
  const clock = active && observed ? now : Date.parse(run.updatedAt);
  const selectedStep = selected ? steps.find((step) => step.key === selected) : undefined;
  const selectedKey = selectedStep?.key;
  const selectedFull = selectedKey ? traceStepsByKey.get(selectedKey) : undefined;
  const selectedDefinition = selectedStep
    ? run.configSnapshot.definition.steps.find((item) => item.id === selectedStep.stepId)
    : undefined;
  const selectedWaiting = selectedStep?.status === "waiting"
    ? selectedDefinition?.dependsOn.flatMap((id) => steps
        .filter((item) => item.stepId === id && !["completed", "reused"].includes(item.status))
        .map(stepName))
    : undefined;
  const runStreamLogs = transcript.logs.filter(isStreamLogEntry);
  const conversationLogs = transcript.logs.filter((entry) => !isStreamLogEntry(entry));
  const hasConversationEntries = transcript.messages.length > 0
    || transcript.toolCalls.length > 0
    || conversationLogs.some(shouldIncludeConversationTranscriptLog);
  const selectedLogs = selectedKey
    ? transcript.logs.filter((entry) => {
        const key = entry.details?.["stepKey"];
        return key === selectedKey || key === `${selectedKey}:contextModule`;
      })
    : [];
  const toggleStep = (key: string) => {
    const next = key === selectedKey ? undefined : key;
    restore.current = next;
    setSelected(next);
  };
  const inspect = (id: string, step = selectedKey) => onNavigate({
    view: "automation-run", automationId: config.id, runId: id, ...(step ? { step } : {}),
  });
  const pendingStop = stopping || run.trace.stopping;
  async function stop() {
    if (stopController.current) return;
    const { signal } = stopController.current = new AbortController();
    setStopping(true);
    setStopError(undefined);
    try {
      const result = await interruptAutomation(runId, signal);
      if (!signal.aborted) stream.setResource((current) => !current || result.updatedAt >= current.updatedAt ? result : current);
    } catch (error) {
      if (!signal.aborted) setStopError(String(error));
    } finally {
      stopController.current = null;
      setStopping(false);
    }
  }

  const runInputEntries = trace
    ? Object.entries(trace.inputs).map(([key, value]) => ({ key, label: key, value }))
    : [];

  const stepInputEntries = selectedFull?.input !== undefined
    ? Object.entries(selectedFull.input).map(([field, value]) => ({
        key: field,
        label: field,
        lineage: selectedDefinition?.in?.[field],
        value,
      }))
    : [];

  return (
    <div className="mx-auto max-w-[1200px] space-y-4 [overflow-wrap:anywhere]">
      {historyOnly
        ? <DestinationBack label="Workspace automations" onBack={() => onNavigate({ view: "automations" })} />
        : <DestinationBack label="Back to automation" onBack={() => onNavigate({ view: "automation", automationId: config.id })} />}
      {(history.runs?.length ?? 0) > 1 && summary && (
        <SelectField label="Run" fieldWidth="full" value={runId} onChange={(event) => inspect(event.target.value)}>
          {history.runs?.map((item) => <option key={item.id} value={item.id}>{runLabel(item)} · {item.status}</option>)}
        </SelectField>
      )}
      <div className="space-y-2 border-b border-(--wapp-border) pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <AutomationStatusPill status={run.status} label={pendingStop ? "Stopping" : undefined} />
            <span className="font-medium">{runLabel(run)}</span>
            <span className="text-sm tabular-nums text-(--wapp-muted)">{elapsed(run, active ? clock : undefined)}</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {!readOnly && active && <Button size="sm" disabled={pendingStop} onClick={() => void stop()} icon={<StopCircleIcon />}>Stop run</Button>}
            {canStart && <Button size="sm" icon={<PlayIcon />} onClick={() => setRestart("")}>Start over</Button>}
            {!readOnly && <Button size="sm" icon={<ChatIcon />} onClick={() => onNavigate(automationChatRoute(automation, runId))}>Work on this automation</Button>}
            {!readOnly && <Button size="sm" icon={<ChatIcon />} onClick={() => onNavigate({ ...automationChatRoute(automation, runId), agentRun: "1" })}>Work on this run</Button>}
            {origin && <Button size="sm" onClick={() => onNavigate({ view: "chat", chatId: origin, automationId: config.id, runId,
              ...(selectedKey ? { step: selectedKey } : {}) })}>Originating chat</Button>}
            {previousRunId && <Button size="sm" onClick={() => inspect(previousRunId)}>Previous run</Button>}
            {(previousRunId || history.runs?.some(item => item.id !== runId)) &&
              <Button size="sm" aria-expanded={compare} onClick={() => setCompare(!compare)}>{compare ? "Close comparison" : "Compare runs"}</Button>}
          </div>
        </div>
        <p className="text-sm text-(--wapp-muted)">{sourceLabel(run.configSnapshot.source)}</p>
        {active && !observed && <p role="status" className="text-sm text-(--wapp-muted)">Last observed {formatDate(run.updatedAt)} · Reconnecting…</p>}
        {stopError && <ErrorState description={stopError} />}
        {detail.error && <ErrorState title="Unable to load run data" description={detail.error.message} />}
      </div>

      {compare && <RunComparison run={run} trace={trace} onInspect={inspect} />}

      {hasGraph && (
        <section aria-label="Execution graph" className="rounded-xl border border-(--wapp-border) p-3">
          <div className={`flex flex-wrap items-center justify-between gap-2 ${showGraph ? "mb-2" : ""}`}>
            <h2 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">
              <span className="text-(--wapp-primary) [&_svg]:size-4"><ActivityIcon /></span>
              Graph · {completed}/{steps.length} complete
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {selectedKey && (
                <Button size="sm" onClick={() => setSelected(undefined)}>Show entire run</Button>
              )}
              <Button size="sm" aria-expanded={showGraph} onClick={() => setShowGraph(!showGraph)}>
                {showGraph ? "Hide graph" : "Show graph"}
              </Button>
            </div>
          </div>
          {showGraph && (
            <AutomationGraph
              definition={run.configSnapshot.definition}
              steps={steps}
              selected={selectedKey}
              onSelect={toggleStep}
              timing={(step) => <>
                {step.startedAt && run.startedAt && <span className="block tabular-nums">
                  +{elapsed({ startedAt: run.startedAt, completedAt: step.startedAt })} · {elapsed(step, clock)}
                </span>}
                <StepTiming step={step} run={run} now={clock} />
              </>}
            />
          )}
        </section>
      )}

      {stream.error && <ErrorState title="Unable to update run" description={stream.error} />}

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        <nav aria-label="Run steps" className="space-y-1 rounded-xl border border-(--wapp-border) p-1.5">
          <button
            type="button"
            aria-current={!selectedKey ? "true" : undefined}
            onClick={() => setSelected(undefined)}
            className={`block w-full cursor-pointer rounded-lg border px-2.5 py-2 text-left transition-colors ${
              !selectedKey
                ? "border-(--wapp-primary) bg-(--wapp-surface-pill)"
                : "border-transparent hover:bg-(--wapp-surface)"
            }`}
          >
            <span className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2 font-semibold text-sm">
                <StatusDot status={run.status} />
                <span className="truncate">Run overview</span>
              </span>
              <span className="shrink-0 text-xs tabular-nums text-(--wapp-muted)">
                {elapsed(run, active ? clock : undefined)}
              </span>
            </span>
            <span className="mt-0.5 block text-xs text-(--wapp-muted)">
              {pendingStop ? "Stopping" : formatStatusLabel(run.status)} · {completed}/{steps.length} complete
            </span>
          </button>

          <div className="my-1 border-t border-(--wapp-border)" />

          {steps.map((step) => {
            const isSelected = selectedKey === step.key;
            const full = traceStepsByKey.get(step.key);
            const outcome = stepOutcomeSummary(full ?? step);
            const indented = step.key !== step.stepId;
            return (
              <button
                key={step.key}
                type="button"
                aria-current={isSelected ? "true" : undefined}
                onClick={() => toggleStep(step.key)}
                className={`block w-full cursor-pointer rounded-lg border py-2 pr-2.5 text-left transition-colors ${
                  indented ? "pl-5" : "pl-2.5"
                } ${
                  isSelected
                    ? "border-(--wapp-primary) bg-(--wapp-surface-pill)"
                    : "border-transparent hover:bg-(--wapp-surface)"
                }`}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
                    <StatusDot status={step.status} />
                    <span className="truncate">{stepName(step)}</span>
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-(--wapp-muted)">
                    {elapsed(step, step.status === "running" ? clock : undefined)}
                  </span>
                </span>
                <span className="mt-0.5 block text-xs text-(--wapp-muted)">
                  {formatStatusLabel(step.status)}
                </span>
                <StepTiming step={step} run={run} now={clock} />
                {outcome && (
                  <span className={`mt-1 block truncate text-xs ${step.error ? "text-(--wapp-danger)" : "text-(--wapp-muted)"}`}>
                    {outcome}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div ref={focus} className="min-w-0 scroll-mt-4 space-y-4">
          {!selectedStep ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--wapp-border) px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold">Run overview</h2>
                  <AutomationStatusPill status={run.status} label={pendingStop ? "Stopping" : undefined} />
                  <span className="text-sm text-(--wapp-muted)">{completed}/{steps.length} complete</span>
                </div>
                <FormatToggle raw={rawJson} onChange={setRawJson} />
              </div>

              {(run.error || run.skipReason) && (
                <div role="alert" className="rounded-xl border border-(--wapp-danger) bg-[color-mix(in_srgb,var(--wapp-danger)_8%,transparent)] px-4 py-3 text-sm text-(--wapp-danger)">
                  {run.error?.message ?? run.skipReason}
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <section aria-label="Run inputs" className="min-w-0 space-y-2 rounded-xl border border-(--wapp-border) p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Run inputs</h3>
                  {!trace && !detail.error && detail.loading ? (
                    <LoadingState title="Loading inputs" />
                  ) : (
                    <>
                      <StructuredFields
                        entries={runInputEntries}
                        raw={rawJson}
                        rawPayload={trace?.inputs ?? {}}
                        emptyText="No inputs"
                      />
                      {!!trace?.attachments?.length && (
                        <div className="pt-1">
                          <div className="mb-1 text-xs font-medium text-(--wapp-muted)">Attachments</div>
                          <div className="flex flex-wrap gap-1.5">
                            {trace.attachments.map((file) => (
                              <span key={file.id} className="rounded-md border border-(--wapp-border) bg-(--wapp-surface) px-2 py-0.5 text-xs">
                                {file.filename}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </section>

                <section aria-label="Step outcomes" className="min-w-0 space-y-2 rounded-xl border border-(--wapp-border) p-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Step outcomes</h3>
                  <div className="space-y-1.5">
                    {steps.map((step) => {
                      const full = traceStepsByKey.get(step.key);
                      const outcome = stepOutcomeSummary(full ?? step);
                      return (
                        <button
                          key={step.key}
                          type="button"
                          onClick={() => toggleStep(step.key)}
                          className="block w-full cursor-pointer rounded-lg border border-(--wapp-border) bg-(--wapp-surface) px-3 py-2 text-left transition-colors hover:border-(--wapp-primary)"
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
                              <StatusDot status={step.status} />
                              <span className="truncate">{stepName(step)}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-2">
                              <AutomationStatusPill status={step.status} />
                              <span className="text-xs tabular-nums text-(--wapp-muted)">
                                {elapsed(step, step.status === "running" ? clock : undefined)}
                              </span>
                            </span>
                          </span>
                          {outcome && (
                            <span className={`mt-0.5 block truncate text-xs ${step.error ? "text-(--wapp-danger)" : "text-(--wapp-muted)"}`}>
                              {outcome}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </section>
              </div>

              <section aria-label="Run activity" className="min-w-0 space-y-3 rounded-xl border border-(--wapp-border) p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">
                    <span className="text-(--wapp-primary) [&_svg]:size-4"><ActivityIcon /></span>
                    Activity · Entire run
                  </h3>
                  <span className="text-xs tabular-nums text-(--wapp-muted)">
                    {transcript.totalEntries} {transcript.totalEntries === 1 ? "entry" : "entries"}
                  </span>
                </div>
                {!hasConversationEntries && (
                  <TranscriptHistoryControls
                    hasOlder={transcript.hasOlder}
                    loading={stream.loadingTranscript}
                    onLoadMore={stream.loadMoreTranscript}
                    onLoadFull={stream.loadFullTranscript}
                  />
                )}
                {runStreamLogs.length > 0 && (
                  <StepLogStream logs={runStreamLogs} onSelectStep={toggleStep} />
                )}
                {hasConversationEntries && (
                  <ConversationViewer id="automation-run-transcript" maxHeight="32rem" messages={transcript.messages}
                    logs={conversationLogs} toolCalls={transcript.toolCalls} isActive={active} markdownEnabled={markdownEnabled}
                    onLoadToolDetails={stream.loadToolDetails} hasOlderTranscript={transcript.hasOlder}
                    onLoadMoreTranscript={stream.loadMoreTranscript} onLoadFullTranscript={stream.loadFullTranscript}
                    loadingTranscript={stream.loadingTranscript} />
                )}
                {runStreamLogs.length === 0 && !hasConversationEntries && !transcript.hasOlder && (
                  <p className="text-sm text-(--wapp-muted)">No activity recorded</p>
                )}
              </section>
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--wapp-border) px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold">{stepName(selectedStep)}</h2>
                  <AutomationStatusPill status={selectedStep.status} />
                  {selectedDefinition && (
                    <span className="rounded-md bg-(--wapp-surface) px-2 py-0.5 text-xs text-(--wapp-muted)">
                      {selectedDefinition.kind === "agent" ? "Agent" : "Code"}
                    </span>
                  )}
                  {selectedStep.startedAt && run.startedAt && (
                    <span className="text-xs tabular-nums text-(--wapp-muted)">
                      +{elapsed({ startedAt: run.startedAt, completedAt: selectedStep.startedAt })} · {elapsed(selectedStep, selectedStep.status === "running" ? clock : undefined)}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canStart && <Button size="sm" onClick={() => setRestart(selectedStep.key)}>Run from here</Button>}
                  {!readOnly && <Button size="sm" onClick={() => onNavigate(automationChatRoute(automation, runId, selectedStep.key))}>Work on this automation</Button>}
                  {!readOnly && <Button size="sm" onClick={() => onNavigate({ ...automationChatRoute(automation, runId, selectedStep.key), agentRun: "1" })}>Work on this step</Button>}
                  {selectedStep.reusedFrom && <Button size="sm" onClick={() => inspect(selectedStep.reusedFrom!, selectedStep.key)}>View original result</Button>}
                  <FormatToggle raw={rawJson} onChange={setRawJson} />
                </div>
              </div>

              {selectedStep.error && (
                <div role="alert" className="rounded-xl border border-(--wapp-danger) bg-[color-mix(in_srgb,var(--wapp-danger)_8%,transparent)] px-4 py-3 text-sm text-(--wapp-danger)">
                  {selectedStep.error}
                </div>
              )}

              {!!selectedWaiting?.length && (
                <p className="text-sm text-(--wapp-muted)">Waiting for {selectedWaiting.join(", ")}</p>
              )}

              {!selectedFull && !detail.error && detail.loading ? (
                <LoadingState title="Loading step data" />
              ) : (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <section aria-label="Step inputs" className="min-w-0 space-y-2 rounded-xl border border-(--wapp-border) p-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Inputs</h3>
                    {selectedFull?.input !== undefined ? (
                      <StructuredFields
                        entries={stepInputEntries}
                        raw={rawJson}
                        rawPayload={selectedFull.input}
                        emptyText="No inputs"
                      />
                    ) : (
                      <p className="text-sm text-(--wapp-muted)">No inputs</p>
                    )}
                  </section>

                  <section aria-label="Step output" className="min-w-0 space-y-2 rounded-xl border border-(--wapp-border) p-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">Output</h3>
                    {selectedFull?.output !== undefined ? (
                      <DataValue value={selectedFull.output} raw={rawJson} />
                    ) : selectedFull?.submitted !== undefined ? (
                      <DataValue label="Submitted, not finalized" value={selectedFull.submitted} raw={rawJson} />
                    ) : (
                      <p className="text-sm text-(--wapp-muted)">No recorded output</p>
                    )}
                  </section>
                </div>
              )}

              {selectedDefinition && (
                <details className="rounded-xl border border-(--wapp-border) px-4 py-2.5">
                  <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">
                    Step contract
                  </summary>
                  <div className="mt-3 space-y-2.5">
                    <StepContract step={selectedDefinition} config={run.configSnapshot} />
                  </div>
                </details>
              )}

              <section aria-label="Step activity" className="min-w-0 space-y-3 rounded-xl border border-(--wapp-border) p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-(--wapp-muted)">
                    <span className="text-(--wapp-primary) [&_svg]:size-4"><ActivityIcon /></span>
                    Activity · {stepName(selectedStep)}
                  </h3>
                </div>
                <TranscriptHistoryControls
                  hasOlder={transcript.hasOlder}
                  loading={stream.loadingTranscript}
                  onLoadMore={stream.loadMoreTranscript}
                  onLoadFull={stream.loadFullTranscript}
                />
                {selectedLogs.length > 0 && (
                  <StepLogStream logs={selectedLogs} />
                )}
                {selectedStep.chatId && (
                  <StepConversation key={selectedStep.chatId} chatId={selectedStep.chatId} active={selectedStep.status === "running"} />
                )}
                {selectedLogs.length === 0 && !selectedStep.chatId && (
                  <p className="text-sm text-(--wapp-muted)">
                    {selectedStep.reusedFrom
                      ? "Reused from previous run"
                      : transcript.hasOlder
                        ? "No activity in loaded pages"
                        : "No activity recorded"}
                  </p>
                )}
              </section>
            </>
          )}
        </div>
      </div>

      {restart !== undefined && trace && canStart && (
        <AutomationRunForm key={config.source.revision} automation={automation} previous={{ ...run, trace, attachments: trace.attachments }}
          initialStep={restart} onClose={() => setRestart(undefined)} onNavigate={onNavigate} />
      )}
    </div>
  );
}
