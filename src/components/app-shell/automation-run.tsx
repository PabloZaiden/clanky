import { useEffect, useMemo, useRef, useState } from "react";
import { Button, ErrorState, LoadingState, SelectField, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { Automation, AutomationRun, ChatSnapshot, ChatTranscript } from "@/shared";
import { isAutomationRunActiveStatus } from "@/shared/automation";
import type { AutomationStepRun } from "@/shared/automation-workflow";
import { useMarkdownPreference, useTranscriptResource } from "../../hooks";
import { automationRunPath, interruptAutomation, useAutomationTrace, type AutomationHistory } from "../../hooks/useAutomations";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";
import { ConversationViewer } from "../log-viewer";
import { ActivityIcon, ChatIcon, PlayIcon, StopCircleIcon } from "../common";
import { AutomationStatusPill, formatDate, sourceLabel } from "../ConfiguredAutomationsSection";
import { DestinationBack, DestinationSection } from "./destination-section";
import { AutomationRunForm, stepName } from "./automation-run-form";
import { automationChatRoute } from "./shell-sidebar-automation";
import { AutomationGraph } from "./automation-graph";
import { DataValue, StepContract, StepValues, elapsed, runLabel } from "./automation-values";
import { RunComparison } from "./automation-comparison";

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
  return <span aria-hidden className="mt-2 block h-1 overflow-hidden rounded-full bg-(--wapp-border)">
    <span className="block h-full min-w-1 rounded-full bg-(--wapp-primary)"
      style={{ marginLeft: `${offset}%`, width: `${Math.max(0, 100 * (end - start) / span)}%` }} />
  </span>;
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
  const [list, setList] = useState(false);
  const [compare, setCompare] = useState(false);
  const [showInputs, setShowInputs] = useState(false);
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
  const detail = useAutomationTrace(runId, Boolean(compare || showInputs || selected || restart !== undefined));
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
  const graph = !list && run.configSnapshot.definition.steps.length > 1;
  const origin = run.configSnapshot.source.chatId;
  const completed = steps.filter((step) => step.status === "completed" || step.status === "reused").length;
  const canStart = !readOnly && !historyOnly && !config.issue && !config.retired;
  const observed = stream.realtimeStatus === "open";
  const clock = active && observed ? now : Date.parse(run.updatedAt);
  const inspect = (id: string, step = selected) => onNavigate({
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
  return (
    <div className="mx-auto max-w-[900px] space-y-5 [overflow-wrap:anywhere]">
      {historyOnly
        ? <DestinationBack label="Workspace automations" onBack={() => onNavigate({ view: "automations" })} />
        : <DestinationBack label="Back to automation" onBack={() => onNavigate({ view: "automation", automationId: config.id })} />}
      {(history.runs?.length ?? 0) > 1 && summary && (
        <SelectField label="Run" fieldWidth="full" value={runId} onChange={(event) => inspect(event.target.value)}>
          {history.runs?.map((item) => <option key={item.id} value={item.id}>{runLabel(item)} · {item.status}</option>)}
        </SelectField>
      )}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <AutomationStatusPill status={run.status} label={pendingStop ? "Stopping" : undefined} />
          <span>{runLabel(run)}</span>
          <span className="tabular-nums">{elapsed(run, active ? clock : undefined)}</span>
        </div>
        <p className="text-sm text-(--wapp-muted)">{sourceLabel(run.configSnapshot.source)}</p>
        {active && !observed && <p role="status">Last observed {formatDate(run.updatedAt)} · Reconnecting…</p>}
        {(run.error || run.skipReason) && <p className="text-(--wapp-danger)">{run.error?.message ?? run.skipReason}</p>}
        {stopError && <ErrorState description={stopError} />}
        <div className="flex flex-wrap gap-2">
          {!readOnly && active && <Button disabled={pendingStop} onClick={() => void stop()} icon={<StopCircleIcon />}>Stop run</Button>}
          {canStart && <Button icon={<PlayIcon />} onClick={() => setRestart("")}>Start over</Button>}
          {!readOnly && <Button icon={<ChatIcon />} onClick={() => onNavigate(automationChatRoute(automation, runId))}>Open in chat</Button>}
          {!readOnly && <Button icon={<ChatIcon />} onClick={() => onNavigate({ ...automationChatRoute(automation, runId), agentRun: "1" })}>Chat with context</Button>}
          {origin && <Button onClick={() => onNavigate({ view: "chat", chatId: origin, automationId: config.id, runId,
            ...(selected ? { step: selected } : {}) })}>Originating chat</Button>}
          {previousRunId && <Button onClick={() => inspect(previousRunId)}>Previous run</Button>}
          {(previousRunId || history.runs?.some(item => item.id !== runId)) &&
            <Button aria-expanded={compare} onClick={() => setCompare(!compare)}>{compare ? "Close comparison" : "Compare runs"}</Button>}
          <Button aria-expanded={showInputs} onClick={() => setShowInputs(!showInputs)}>Run inputs</Button>
        </div>
        {detail.error && <ErrorState title="Unable to load run data" description={detail.error.message} />}
        {showInputs && trace && <DataValue label="Run inputs" value={trace.inputs} />}
        {showInputs && trace?.attachments?.map((file) => <p key={file.id}>{file.filename}</p>)}
        {(showInputs || restart !== undefined) && !trace && !detail.error && <LoadingState title="Loading run data" />}
      </div>
      {compare && <RunComparison run={run} trace={trace} onInspect={inspect} />}
      <DestinationSection title={`Steps · ${completed}/${steps.length} complete`} icon={<ActivityIcon />}
        actions={run.configSnapshot.definition.steps.length > 1 &&
          <Button size="sm" onClick={() => setList(!list)}>{graph ? "List" : "Graph"}</Button>}>
        {graph && <AutomationGraph definition={run.configSnapshot.definition} steps={steps}
          selected={selected} onSelect={key => {
            restore.current = key === selected ? undefined : key;
            setSelected(restore.current);
          }}
          timing={step => <>
            {step.startedAt && run.startedAt && <span className="block tabular-nums">
              +{elapsed({ startedAt: run.startedAt, completedAt: step.startedAt })} · {elapsed(step, clock)}
            </span>}
            <StepTiming step={step} run={run} now={clock} />
          </>} />}
        {steps.map((step) => {
          const open = selected === step.key;
          if (graph && !open) return null;
          const full = open ? trace?.steps.find((item) => item.key === step.key) : undefined;
          const definition = run.configSnapshot.definition.steps.find((item) => item.id === step.stepId);
          const waiting = step.status === "waiting" ? definition?.dependsOn.flatMap((id) => steps
            .filter((item) => item.stepId === id && !["completed", "reused"].includes(item.status)).map(stepName)) : undefined;
          const logs = open ? transcript.logs.filter((entry) => entry.details?.["stepKey"] === step.key) : [];
          return <div key={step.key} className="min-w-0 border-b border-(--wapp-border) py-2">
            <button type="button" className="block min-h-11 w-full cursor-pointer py-2 text-left"
              aria-expanded={open} onClick={() => setSelected(open ? undefined : step.key)}>
              <span className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 font-medium">{stepName(step)}</span>
                <span className="text-sm tabular-nums text-(--wapp-muted)">{elapsed(step, step.status === "running" ? clock : undefined)}</span>
                <AutomationStatusPill status={step.status} />
              </span>
              {!!waiting?.length && <span className="text-sm">Waiting for {waiting.join(", ")}</span>}
              <StepTiming step={step} run={run} now={clock} />
            </button>
            {step.error && <p className="text-sm text-(--wapp-danger)">{step.error}</p>}
            {open && <div className="mt-2 min-w-0 space-y-3">
              <div ref={focus} className="flex scroll-mb-24 flex-wrap gap-2">
                {canStart && <Button size="sm" onClick={() => setRestart(step.key)}>Run from here</Button>}
                {!readOnly && <Button size="sm" onClick={() => onNavigate(automationChatRoute(automation, runId, step.key))}>Open in chat</Button>}
                {!readOnly && <Button size="sm" onClick={() => onNavigate({ ...automationChatRoute(automation, runId, step.key), agentRun: "1" })}>Chat with context</Button>}
                {step.reusedFrom && <Button size="sm" onClick={() => inspect(step.reusedFrom!, step.key)}>View original result</Button>}
              </div>
              {!full && !detail.error && detail.loading && <LoadingState title="Loading step data" />}
              {definition && <details>
                <summary className="cursor-pointer py-2">Step contract</summary>
                <div className="space-y-2"><StepContract step={definition} config={run.configSnapshot} /></div>
              </details>}
              {full && <StepValues result={full} step={definition} />}
              {logs.length > 0 && <pre className="max-h-72 overflow-auto whitespace-pre-wrap text-base [overflow-wrap:anywhere]">
                {logs.map(({ message }) => message).join("")}
              </pre>}
              {step.chatId && <StepConversation key={step.chatId} chatId={step.chatId} active={step.status === "running"} />}
            </div>}
          </div>;
        })}
      </DestinationSection>
      {stream.error && <ErrorState title="Unable to update run" description={stream.error} />}
      {transcript.totalEntries > 0 && (
        <DestinationSection title="Activity" icon={<ActivityIcon />}>
          <ConversationViewer id="automation-run-transcript" maxHeight="32rem" messages={transcript.messages}
            logs={transcript.logs} toolCalls={transcript.toolCalls} isActive={active} markdownEnabled={markdownEnabled}
            onLoadToolDetails={stream.loadToolDetails} hasOlderTranscript={transcript.hasOlder}
            onLoadMoreTranscript={stream.loadMoreTranscript} onLoadFullTranscript={stream.loadFullTranscript}
            loadingTranscript={stream.loadingTranscript} />
        </DestinationSection>
      )}
      {restart !== undefined && trace && canStart && (
        <AutomationRunForm key={config.source.revision} automation={automation} previous={{ ...run, trace, attachments: trace.attachments }}
          initialStep={restart} onClose={() => setRestart(undefined)} onNavigate={onNavigate} />
      )}
    </div>
  );
}
