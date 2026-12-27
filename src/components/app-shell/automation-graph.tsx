import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { AutomationDefinition, AutomationPlan, AutomationStep, AutomationStepRun } from "@/shared/automation-workflow";
import { AutomationStatusPill } from "../ConfiguredAutomationsSection";

function sources(step: AutomationStep) {
  return new Set([...Object.values(step.in ?? {}), step.each?.from].flatMap(path =>
    path ? [path.slice(1).split(".")[0]] : []));
}

function layers(steps: AutomationStep[]) {
  const depths = new Map<string, number>();
  const rows: AutomationStep[][] = [];
  // Compiled definitions, including historical snapshots, are topologically ordered.
  for (const step of steps) {
    const depth = step.dependsOn.reduce((max, id) => Math.max(max, depths.get(id)! + 1), 0);
    depths.set(step.id, depth);
    (rows[depth] ??= []).push(step);
  }
  return rows;
}

function Connections({ steps, selected }: { steps: AutomationStep[]; selected?: string }) {
  const svg = useRef<SVGSVGElement>(null);
  const marker = useId();
  const [lines, setLines] = useState<Array<{ from: string; to: string; data: boolean; d: string }>>([]);
  useLayoutEffect(() => {
    const root = svg.current!.parentElement!;
    const nodes = Array.from(root.querySelectorAll<HTMLElement>("[data-step]"));
    function measure() {
      const origin = root.getBoundingClientRect();
      const boxes = new Map(nodes.map(node => [node.dataset["step"], node.getBoundingClientRect()]));
      const leftToRight = (a: string, b: string) => boxes.get(a)!.left - boxes.get(b)!.left;
      const targets = new Map<string, string[]>();
      for (const step of steps) for (const from of step.dependsOn) {
        if (!targets.has(from)) targets.set(from, []);
        targets.get(from)!.push(step.id);
      }
      for (const children of targets.values()) children.sort(leftToRight);
      let bypass = 0;
      setLines(steps.flatMap(step => {
        const end = boxes.get(step.id)!;
        const data = sources(step);
        const y = end.top - origin.top;
        return step.dependsOn.toSorted(leftToRight).map((from, index) => {
          const start = boxes.get(from)!;
          const children = targets.get(from)!;
          const a = start.left - origin.left + start.width * (children.indexOf(step.id) + 1) / (children.length + 1);
          const x = end.left - origin.left + end.width * (index + 1) / (step.dependsOn.length + 1);
          const b = start.bottom - origin.top;
          const mid = (b + y) / 2;
          // Bypass intermediate rows instead of drawing through unrelated steps.
          const d = y - b > 48
            ? `M${a} ${b}v12H${bypass++ % 2 ? origin.width - 6 : 6}V${y - 12}H${x}V${y - 2}`
            : `M${a} ${b}C${a} ${mid + 6} ${x} ${mid - 6} ${x} ${y - 2}`;
          return { from, to: step.id, data: data.has(from), d };
        });
      }));
    }
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    for (const node of nodes) observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [steps]);
  return <svg ref={svg} aria-hidden className="pointer-events-none absolute inset-0 size-full text-(--wapp-primary)">
    <defs>
      <marker id={marker} markerWidth="6" markerHeight="6" refX="4" refY="3" orient="auto">
        <path d="M0 0L5 3L0 6Z" fill="currentColor" />
      </marker>
    </defs>
    {lines.map(({ from, to, data, d }) => <path key={`${from}:${to}`} d={d} fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeDasharray={data ? undefined : "4 3"}
      opacity={!selected || selected === from || selected === to ? 1 : 0.25} markerEnd={`url(#${marker})`} />)}
  </svg>;
}

type Props = {
  definition: AutomationDefinition;
  steps?: AutomationStepRun[];
  timing?: (step: AutomationStepRun) => ReactNode;
  plan?: AutomationPlan;
  selected?: string;
  onSelect?: (key: string) => void;
};

export function AutomationGraph({ definition, steps, timing, plan, selected, onSelect }: Props) {
  const rows = layers(definition.steps);
  const names = new Map(definition.steps.map(step => [step.id, step.name]));
  const items = new Map<string, string[]>();
  const results = new Map(steps?.map(step => [step.key, step]));
  const decisions = new Map<string, string>();
  if (plan) {
    for (const key of plan.reuse) decisions.set(key, "Reuse");
    for (const key of plan.execute) decisions.set(key, "Run again");
    for (const key of plan.changed) decisions.set(key, "Confirm reuse");
    for (const key of plan.unavailable) decisions.set(key, "Unavailable");
  }
  for (const key of (plan ? decisions : results).keys()) {
    const id = key.split(":")[0]!;
    if (!items.has(id)) items.set(id, []);
    items.get(id)!.push(key);
  }
  function status(key: string) {
    const decision = decisions.get(key);
    const result = results.get(key);
    if (decision) return <span className={decision === "Unavailable" ? "text-(--wapp-danger)"
      : decision === "Confirm reuse" ? "text-(--wapp-toast-warning)" : "text-(--wapp-primary)"}>{decision}</span>;
    return result && <span className="block min-w-0 flex-1 text-center text-xs">
      <AutomationStatusPill status={result.status} /> {timing?.(result)}
    </span>;
  }
  const hasOrder = definition.steps.some(step => step.dependsOn.some(id => !sources(step).has(id)));
  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-xs text-(--wapp-muted)">
      {rows.some(row => row.length > 1) && <span>Same row: can run in parallel</span>}
      {hasOrder && <><span>━━ Data</span><span>┅┅ Order only</span></>}
      {timing && <span>Bars: time within run</span>}
    </div>
    <div className="overflow-x-auto" role="group" aria-label="Step dependencies">
      <div className="relative flex flex-col gap-9 px-3 py-1" style={{ minWidth: Math.max(...rows.map(row => row.length)) * 138 + 16 }}>
        {rows.map((row, index) => <div className="flex items-stretch justify-center gap-2" key={index}>
          {row.map(step => {
            const keys = items.get(step.id) ?? [];
            const grouped = keys.some(key => key !== step.id);
            const active = selected === step.id || keys.includes(selected ?? "");
            const label = <div className="space-y-1 p-2">
              <div className="text-xs text-(--wapp-muted)">{step.kind === "agent" ? "Agent" : "Code"}
                {step.each && ` · ${grouped ? `${keys.length} items` : `Per ${step.each.key}`}`}</div>
              <div className="font-semibold">{step.name}</div>
              <span className="sr-only">{step.dependsOn.length ? `After ${step.dependsOn.map(id => names.get(id)).join(", ")}` : "Independent"}</span>
              {!grouped && status(step.id)}
            </div>;
            return <div data-step={step.id} key={step.id}
              className={`min-w-0 max-w-64 flex-1 rounded-xl border bg-(--wapp-surface) text-center text-sm [overflow-wrap:anywhere] ${
                active ? "border-(--wapp-primary)" : "border-(--wapp-border)"}`}>
              {!grouped && onSelect && (!steps || results.has(step.id)) ? <button type="button" className="size-full cursor-pointer rounded-xl hover:bg-(--wapp-surface-pill)"
                aria-pressed={active} onClick={() => onSelect(step.id)}>{label}</button> : label}
              {grouped && <details className="border-t border-(--wapp-border)" open={keys.length <= 3 || active}>
                <summary className="cursor-pointer py-2">{keys.some(key => results.get(key)?.status === "failed")
                  ? "Items with failures" : keys.length > 3
                    ? [...new Set(keys.map(key => decisions.get(key) ?? results.get(key)?.status))].join(" · ")
                    : "Items"}</summary>
                <div className="max-h-60 overflow-y-auto">
                  {keys.map(key => {
                    const content = <><span>{key.slice(step.id.length + 1)}</span>{status(key)}</>;
                    const style = "flex min-h-11 w-full flex-wrap items-center justify-between gap-1 px-2 py-1";
                    return onSelect ? <button type="button" key={key} aria-pressed={key === selected}
                      className={`${style} cursor-pointer hover:bg-(--wapp-surface-pill) aria-pressed:bg-(--wapp-surface-pill)`}
                      onClick={() => onSelect(key)}>{content}</button> : <div className={style} key={key}>{content}</div>;
                  })}
                </div>
              </details>}
            </div>;
          })}
        </div>)}
        <Connections steps={definition.steps} selected={selected?.split(":")[0]} />
      </div>
    </div>
  </div>;
}
