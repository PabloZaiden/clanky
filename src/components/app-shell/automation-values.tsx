import type { AutomationConfigSnapshot, AutomationRun } from "@/shared/automation";
import type { AutomationStep, AutomationStepRun } from "@/shared/automation-workflow";

export function runLabel(run: AutomationRun) {
  const date = new Date(run.scheduledFor).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
  return `${run.trigger === "schedule" ? "Scheduled" : "Manual"} · ${date}`;
}

export function elapsed(item: { startedAt?: string; completedAt?: string }, now?: number) {
  const end = item.completedAt ? Date.parse(item.completedAt) : now;
  if (!item.startedAt || end === undefined) return;
  const ms = Math.max(0, end - Date.parse(item.startedAt));
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1000);
  return [seconds >= 3600 && `${Math.floor(seconds / 3600)}h`, seconds >= 60 && `${Math.floor(seconds / 60) % 60}m`,
    `${seconds % 60}s`].filter(Boolean).join(" ");
}

export function DataValue({ label, value }: { label: string; value: unknown }) {
  return <div className="min-w-0">
    <h3 className="mb-1 text-sm font-medium">{label}</h3>
    <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-(--wapp-surface) p-3 text-base [overflow-wrap:anywhere]">
      {JSON.stringify(value, null, 2)}
    </pre>
  </div>;
}

export function StepContract({ step, config }: { step: AutomationStep; config: AutomationConfigSnapshot }) {
  const names = new Map(config.definition.steps.map(item => [item.id, item.name]));
  return <>
    {step.module && <p>{step.module}</p>}
    {step.kind === "agent" && <p>{(step.model ?? config.model).modelID}</p>}
    {step.prompt && <p className="whitespace-pre-wrap">{step.prompt}</p>}
    {!!step.dependsOn.length && <p>After {step.dependsOn.map(id => names.get(id)).join(", ")}</p>}
    {step.each && <p>For each <code>{step.each.from}</code> by <code>{step.each.key}</code></p>}
    {step.in && <DataValue label="Input bindings" value={step.in} />}
    {step.input && <DataValue label="Input schema" value={step.input} />}
    {step.output && <DataValue label="Output schema" value={step.output} />}
  </>;
}

export function StepValues({ result, step }: { result: AutomationStepRun; step?: AutomationStep }) {
  return <>
    {result.input !== undefined && (step?.in && Object.keys(step.in).length
      ? Object.entries(result.input).map(([field, value]) => <DataValue key={field}
        label={step.in?.[field] ? `${field} ← ${step.in[field]}` : field} value={value} />)
      : <DataValue label="Input" value={result.input} />)}
    {result.output !== undefined ? <DataValue label="Output" value={result.output} />
      : result.submitted ? <DataValue label="Submitted, not finalized" value={result.submitted} />
        : (step?.output || step?.kind === "code") && <p className="text-sm text-(--wapp-muted)">No recorded output</p>}
  </>;
}
