import { useState } from "react";
import { Button, ErrorState, LoadingState, SelectField, useLiveQuery } from "@pablozaiden/webapp/web";
import type { AutomationRun } from "@/shared";
import type { AutomationStepRun, AutomationTrace } from "@/shared/automation-workflow";
import { automationRunPath, useAutomationHistory, useAutomationTrace } from "../../hooks/useAutomations";
import { apiRequest } from "../../lib/api-client";
import { AutomationStatusPill, sourceLabel } from "../ConfiguredAutomationsSection";
import { stepName } from "./automation-run-form";
import { DataValue, elapsed, runLabel, StepValues } from "./automation-values";

interface ComparisonProps {
  run: AutomationRun;
  trace?: AutomationTrace;
  onInspect: (runId: string, key: string) => void;
}

function Outcome({ step }: { step?: AutomationStepRun }) {
  return step ? <span className="flex flex-wrap items-center gap-2 text-sm">
    <AutomationStatusPill status={step.status} /> {elapsed(step)}
  </span> : <span className="text-sm text-(--wapp-muted)">Not in run</span>;
}

function ComparisonRows({ run, trace, other, onInspect }: ComparisonProps & { other: AutomationRun }) {
  const reference = useAutomationTrace(other.id, true);
  if (reference.error) return <ErrorState description={reference.error.message} />;
  if (!reference.data || !trace) return <LoadingState title="Loading results" />;
  const left = new Map(reference.data.steps.map(step => [step.key, step]));
  const right = new Map(trace.steps.map(step => [step.key, step]));
  const columns = "grid grid-cols-2 gap-3";
  return <>
    <div className={columns}>
      {[other, run].map((item, index) => <div key={item.id} className="min-w-0 text-sm">
        <strong>{index ? "Current" : "Reference"} · {sourceLabel(item.configSnapshot.source)}</strong>
        <p>{runLabel(item)}</p>
        <AutomationStatusPill status={item.status} /> {elapsed(item)}
      </div>)}
    </div>
    <details>
      <summary className="cursor-pointer py-2">Run inputs</summary>
      <div className={columns}>
        <DataValue label="Reference" value={reference.data.inputs} />
        <DataValue label="Current" value={trace.inputs} />
      </div>
    </details>
    {Array.from(new Set([...right.keys(), ...left.keys()])).map(key => {
      const before = left.get(key);
      const after = right.get(key);
      const original = other.configSnapshot.definition.steps.find(s => s.id === before?.stepId);
      const current = run.configSnapshot.definition.steps.find(s => s.id === after?.stepId);
      const change = !before ? "Added" : !after ? "Removed"
        : original?.fingerprint !== current?.fingerprint ? "Step changed" : undefined;
      return <details key={key} className="border-t border-(--wapp-border) py-2">
        <summary className="cursor-pointer font-medium">
          {stepName(after ?? before!)}
          {change && <span className="text-sm text-(--wapp-muted)"> · {change}</span>}
          <span className={`${columns} mt-1`}>
            <Outcome step={before} /><Outcome step={after} />
          </span>
        </summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {[before, after].map((step, index) => <div key={index} className="min-w-0 space-y-2">
            <h4 className="text-sm font-medium">{index ? "Current" : "Reference"}</h4>
            {step ? <>
              {step.error && <p className="text-(--wapp-danger)">{step.error}</p>}
              {step.reusedFrom && <Button size="sm" onClick={() => onInspect(step.reusedFrom!, key)}>View original result</Button>}
              <StepValues result={step} step={index ? current : original} />
            </> : "Not in run"}
          </div>)}
        </div>
      </details>;
    })}
  </>;
}

export function RunComparison(props: ComparisonProps) {
  const { run } = props;
  const history = useAutomationHistory(run.automationId);
  const [choice, setChoice] = useState(run.trace.previousRunId);
  const options = history.runs?.filter(item => item.id !== run.id);
  const selected = choice ? options?.find(item => item.id === choice) : options?.[0];
  const missing = options && !selected ? choice : undefined;
  const reference = useLiveQuery({
    enabled: Boolean(missing),
    deps: [missing],
    load: signal => apiRequest<AutomationRun>(automationRunPath(missing!), { signal, action: "Read reference run" }),
    realtime: { resources: ["automation-runs"], ids: missing ? [missing] : undefined },
  });
  const other = selected ?? (missing && reference.data?.id === missing ? reference.data : undefined);
  if (other && !selected) options?.unshift(other);
  return <section className="space-y-2" aria-label="Compare runs">
    {history.error && <ErrorState description={history.error} />}
    {!history.runs && !history.error && <LoadingState title="Loading history" />}
    {missing && reference.error && <ErrorState description={reference.error.message} />}
    {missing && !other && !reference.error && <LoadingState title="Loading reference run" />}
    {!!options?.length && <SelectField label="Compare with" fieldWidth="full" value={other?.id ?? ""} onChange={event => setChoice(event.target.value)}>
      {!other && <option value="" disabled>Select a run</option>}
      {options?.map(item => <option key={item.id} value={item.id}>
        {runLabel(item)} · {sourceLabel(item.configSnapshot.source)} · {item.status}
      </option>)}
    </SelectField>}
    {(history.newer || history.older) && <div className="flex justify-end gap-2">
      {history.newer && <Button size="sm" onClick={() => { setChoice(undefined); history.newer?.(); }}>Newer runs</Button>}
      {history.older && <Button size="sm" onClick={() => { setChoice(undefined); history.older?.(); }}>Older runs</Button>}
    </div>}
    {options && !options.length && <p>No other runs on this page</p>}
    {other && <ComparisonRows key={other.id} {...props} other={other} />}
  </section>;
}
