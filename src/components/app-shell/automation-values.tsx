import type { ReactNode } from "react";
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function truncateText(text: string, max = 96): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
}

export function summarizeValue(value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value === "string") return truncateText(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "Empty list";
    if (value.every(isScalar) && value.length <= 4) {
      return truncateText(value.map((item) => String(item)).join(", "));
    }
    return `${value.length} ${value.length === 1 ? "item" : "items"}`;
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return "Empty";
    const parts: string[] = [];
    for (const [key, entryValue] of entries) {
      if (parts.length >= 2) break;
      if (entryValue === undefined) continue;
      if (typeof entryValue === "string" && entryValue.trim()) {
        parts.push(entries.length === 1 ? truncateText(entryValue, 88) : `${key}: ${truncateText(entryValue, 48)}`);
      } else if (typeof entryValue === "number" || typeof entryValue === "boolean") {
        parts.push(`${key}: ${String(entryValue)}`);
      } else if (Array.isArray(entryValue)) {
        parts.push(`${key}: ${entryValue.length} ${entryValue.length === 1 ? "item" : "items"}`);
      }
    }
    if (parts.length > 0) return truncateText(parts.join(" · "), 96);
    return `${entries.length} ${entries.length === 1 ? "field" : "fields"}`;
  }
  return truncateText(String(value));
}

export function stepOutcomeSummary(step: AutomationStepRun): string | undefined {
  if (step.error) return truncateText(step.error.split("\n")[0] ?? step.error, 88);
  if (step.output !== undefined) return summarizeValue(step.output);
  if (step.submitted !== undefined) return summarizeValue(step.submitted);
  if (step.reusedFrom) return "Reused from previous run";
  return undefined;
}

function RawJsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-(--wapp-surface) p-3 font-mono text-base [overflow-wrap:anywhere]">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function FormattedScalar({ value }: { value: string | number | boolean | null }) {
  if (value === null) return <span className="text-sm text-(--wapp-muted)">null</span>;
  if (typeof value === "boolean") {
    return (
      <span className="inline-flex rounded-md border border-(--wapp-border) bg-(--wapp-surface-pill) px-2 py-0.5 font-mono text-xs">
        {value ? "true" : "false"}
      </span>
    );
  }
  if (typeof value === "number") return <span className="font-mono text-sm tabular-nums">{value}</span>;
  if (value === "") return <span className="text-sm text-(--wapp-muted)">Empty</span>;
  const multiline = value.includes("\n") || value.length > 180;
  return (
    <div className={multiline
      ? "max-h-64 overflow-auto whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]"
      : "whitespace-pre-wrap text-sm [overflow-wrap:anywhere]"}>
      {value}
    </div>
  );
}

function FormattedValue({ value, depth = 0 }: { value: unknown; depth?: number }): ReactNode {
  if (isScalar(value)) return <FormattedScalar value={value} />;

  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-sm text-(--wapp-muted)">Empty list</span>;
    if (value.every(isScalar)) {
      return (
        <div className="flex flex-wrap gap-1.5">
          {value.map((item, index) => (
            <span key={index} className="rounded-md border border-(--wapp-border) bg-(--wapp-surface) px-2 py-0.5 text-xs [overflow-wrap:anywhere]">
              {item === null ? "null" : String(item)}
            </span>
          ))}
        </div>
      );
    }
    const previewCount = 4;
    const renderItem = (item: unknown, index: number) => (
      <div key={index} className="rounded-lg border border-(--wapp-border) bg-(--wapp-surface) px-2.5 py-2">
        <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-(--wapp-muted)">Item {index + 1}</div>
        {depth >= 4 ? <RawJsonBlock value={item} /> : <FormattedValue value={item} depth={depth + 1} />}
      </div>
    );
    return (
      <div className="space-y-1.5">
        {value.slice(0, previewCount).map(renderItem)}
        {value.length > previewCount && (
          <details className="text-sm">
            <summary className="cursor-pointer py-1 text-xs font-medium text-(--wapp-muted)">
              Show {value.length - previewCount} more
            </summary>
            <div className="mt-1.5 space-y-1.5">
              {value.slice(previewCount).map((item, index) => renderItem(item, index + previewCount))}
            </div>
          </details>
        )}
      </div>
    );
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return <span className="text-sm text-(--wapp-muted)">Empty</span>;
    if (depth >= 4) return <RawJsonBlock value={value} />;
    if (depth >= 1) {
      return (
        <dl className="space-y-1">
          {entries.map(([key, entryValue]) => (
            <div key={key} className={isScalar(entryValue) ? "flex flex-wrap items-baseline gap-x-2 gap-y-0.5" : "space-y-1 pt-0.5"}>
              <dt className="shrink-0 text-xs font-medium text-(--wapp-muted) [overflow-wrap:anywhere]">{key}</dt>
              <dd className="min-w-0">
                <FormattedValue value={entryValue} depth={depth + 1} />
              </dd>
            </div>
          ))}
        </dl>
      );
    }
    return (
      <div className="space-y-2">
        {entries.map(([key, entryValue]) => (
          <div key={key} className="rounded-lg bg-(--wapp-surface) px-3 py-2">
            <div className="mb-0.5 text-xs font-medium text-(--wapp-muted) [overflow-wrap:anywhere]">{key}</div>
            <FormattedValue value={entryValue} depth={depth + 1} />
          </div>
        ))}
      </div>
    );
  }

  return <span className="text-sm [overflow-wrap:anywhere]">{String(value)}</span>;
}

export interface StructuredFieldEntry {
  key: string;
  label: string;
  lineage?: string;
  value: unknown;
}

export function StructuredFields({ entries, raw = false, rawPayload, emptyText = "None" }: {
  entries: StructuredFieldEntry[];
  raw?: boolean;
  rawPayload?: unknown;
  emptyText?: string;
}) {
  if (raw) {
    return <RawJsonBlock value={rawPayload !== undefined ? rawPayload : Object.fromEntries(entries.map((entry) => [entry.label, entry.value]))} />;
  }
  if (entries.length === 0) {
    return <p className="text-sm text-(--wapp-muted)">{emptyText}</p>;
  }
  return (
    <div className="space-y-2">
      {entries.map((entry) => (
        <div key={entry.key} className="rounded-lg bg-(--wapp-surface) px-3 py-2">
          <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
            <span className="font-semibold [overflow-wrap:anywhere]">{entry.label}</span>
            {entry.lineage && <span className="font-mono text-(--wapp-primary) [overflow-wrap:anywhere]">← {entry.lineage}</span>}
          </div>
          <FormattedValue value={entry.value} />
        </div>
      ))}
    </div>
  );
}

export function FormatToggle({ raw, onChange }: { raw: boolean; onChange: (raw: boolean) => void }) {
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

function describeSchemaType(node: Record<string, unknown>): string {
  const type = node["type"];
  if (type === "array") {
    const items = node["items"];
    if (isPlainObject(items)) {
      const itemType = describeSchemaType(items);
      return `array<${itemType}>`;
    }
    return "array";
  }
  if (typeof type === "string") return type;
  if (Array.isArray(type)) return type.map(String).join(" | ");
  if (Array.isArray(node["enum"])) return "enum";
  if (isPlainObject(node["properties"])) return "object";
  return "any";
}

function SchemaPropertyList({
  properties,
  required,
  bindings,
  depth = 0,
  seen = new Set<object>(),
}: {
  properties: Record<string, unknown>;
  required: ReadonlySet<string>;
  bindings?: Readonly<Record<string, string>>;
  depth?: number;
  seen?: ReadonlySet<object>;
}) {
  const entries = Object.entries(properties);
  if (entries.length === 0) return <p className="text-sm text-(--wapp-muted)">No fields</p>;
  const nextSeen = new Set(seen);
  nextSeen.add(properties);
  return (
    <div className={depth === 0 ? "space-y-2" : "mt-2 space-y-1.5 border-l border-(--wapp-border) pl-3"}>
      {entries.map(([name, rawProp]) => {
        const prop = isPlainObject(rawProp) ? rawProp : undefined;
        const typeLabel = prop ? describeSchemaType(prop) : "any";
        const isRequired = required.has(name);
        const lineage = depth === 0 ? bindings?.[name] : undefined;
        const description = prop && typeof prop["description"] === "string" ? prop["description"] : undefined;
        const enumValues = prop && Array.isArray(prop["enum"]) ? prop["enum"] : undefined;
        const hasDefault = prop !== undefined && Object.prototype.hasOwnProperty.call(prop, "default");
        const nestedObject = prop && isPlainObject(prop["properties"])
          ? {
              properties: prop["properties"] as Record<string, unknown>,
              required: new Set(Array.isArray(prop["required"]) ? prop["required"].map(String) : []),
            }
          : prop && prop["type"] === "array" && isPlainObject(prop["items"]) && isPlainObject(prop["items"]["properties"])
            ? {
                properties: prop["items"]["properties"] as Record<string, unknown>,
                required: new Set(Array.isArray(prop["items"]["required"]) ? prop["items"]["required"].map(String) : []),
              }
            : undefined;
        return (
          <div
            key={name}
            className={depth === 0
              ? "rounded-lg bg-(--wapp-surface) px-3 py-2"
              : "rounded-md border border-(--wapp-border)/60 bg-(--wapp-surface) px-2.5 py-1.5"}
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="font-semibold [overflow-wrap:anywhere]">{name}</span>
              <span className="rounded border border-(--wapp-border) bg-(--wapp-surface-pill) px-1.5 py-0.5 font-mono text-[11px] text-(--wapp-muted)">
                {typeLabel}
              </span>
              {isRequired && (
                <span className="text-[11px] font-medium text-(--wapp-primary)">required</span>
              )}
              {hasDefault && (
                <span className="font-mono text-[11px] text-(--wapp-muted)">
                  default: {summarizeValue(prop!["default"])}
                </span>
              )}
              {lineage && (
                <span className="font-mono text-[11px] text-(--wapp-primary) [overflow-wrap:anywhere]">
                  ← {lineage}
                </span>
              )}
            </div>
            {description && (
              <p className="mt-1 text-xs text-(--wapp-muted) [overflow-wrap:anywhere]">{description}</p>
            )}
            {enumValues && enumValues.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {enumValues.map((val, idx) => (
                  <span key={idx} className="rounded border border-(--wapp-border) px-1.5 py-0.5 font-mono text-[11px]">
                    {String(val)}
                  </span>
                ))}
              </div>
            )}
            {nestedObject && !nextSeen.has(nestedObject.properties) && (
              <SchemaPropertyList
                properties={nestedObject.properties}
                required={nestedObject.required}
                depth={depth + 1}
                seen={nextSeen}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function SchemaFields({
  schema,
  bindings,
  raw = false,
  emptyText = "None",
}: {
  schema?: Record<string, unknown>;
  bindings?: Readonly<Record<string, string>>;
  raw?: boolean;
  emptyText?: string;
}) {
  if (!schema || Object.keys(schema).length === 0) {
    return <p className="text-sm text-(--wapp-muted)">{emptyText}</p>;
  }
  if (raw) {
    return <RawJsonBlock value={schema} />;
  }
  const properties = isPlainObject(schema["properties"]) ? (schema["properties"] as Record<string, unknown>) : undefined;
  if (properties && Object.keys(properties).length > 0) {
    const required = new Set(Array.isArray(schema["required"]) ? schema["required"].map(String) : []);
    return <SchemaPropertyList properties={properties} required={required} bindings={bindings} />;
  }
  if (schema["type"] === "array" && isPlainObject(schema["items"]) && isPlainObject(schema["items"]["properties"])) {
    const required = new Set(Array.isArray(schema["items"]["required"]) ? schema["items"]["required"].map(String) : []);
    return (
      <div className="space-y-1.5">
        <span className="inline-block rounded border border-(--wapp-border) bg-(--wapp-surface-pill) px-1.5 py-0.5 font-mono text-[11px] text-(--wapp-muted)">
          {describeSchemaType(schema)}
        </span>
        <SchemaPropertyList properties={schema["items"]["properties"] as Record<string, unknown>} required={required} />
      </div>
    );
  }
  if (typeof schema["type"] === "string" || Array.isArray(schema["enum"])) {
    const description = typeof schema["description"] === "string" ? schema["description"] : undefined;
    const enumValues = Array.isArray(schema["enum"]) ? schema["enum"] : undefined;
    return (
      <div className="rounded-lg bg-(--wapp-surface) px-3 py-2">
        <span className="rounded border border-(--wapp-border) bg-(--wapp-surface-pill) px-1.5 py-0.5 font-mono text-[11px] text-(--wapp-muted)">
          {describeSchemaType(schema)}
        </span>
        {description && <p className="mt-1 text-xs text-(--wapp-muted)">{description}</p>}
        {enumValues && enumValues.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {enumValues.map((val, idx) => (
              <span key={idx} className="rounded border border-(--wapp-border) px-1.5 py-0.5 font-mono text-[11px]">
                {String(val)}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }
  return <RawJsonBlock value={schema} />;
}

export function DataValue({ label, value, raw = false, lineage }: {
  label?: string;
  value: unknown;
  raw?: boolean;
  lineage?: string;
}) {
  return (
    <div className="min-w-0">
      {(label || lineage) && (
        <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {label && <h3 className="text-sm font-medium">{label}</h3>}
          {lineage && <span className="font-mono text-xs text-(--wapp-primary) [overflow-wrap:anywhere]">← {lineage}</span>}
        </div>
      )}
      {raw ? <RawJsonBlock value={value} /> : <FormattedValue value={value} />}
    </div>
  );
}

export function StepContract({ step, config }: { step: AutomationStep; config: AutomationConfigSnapshot }) {
  const names = new Map(config.definition.steps.map(item => [item.id, item.name]));
  return <>
    {step.module && <p className="font-mono text-sm">{step.module}</p>}
    {step.kind === "agent" && <p className="font-mono text-sm">{(step.model ?? config.model).modelID}</p>}
    {step.prompt && <p className="whitespace-pre-wrap text-sm">{step.prompt}</p>}
    {!!step.dependsOn.length && <p className="text-sm">After {step.dependsOn.map(id => names.get(id)).join(", ")}</p>}
    {step.each && <p className="text-sm">For each <code>{step.each.from}</code> by <code>{step.each.key}</code></p>}
    {step.in && <DataValue label="Input bindings" value={step.in} />}
    {step.input && <DataValue label="Input schema" value={step.input} raw />}
    {step.output && <DataValue label="Output schema" value={step.output} raw />}
  </>;
}

export function StepValues({ result, step, raw = false }: { result: AutomationStepRun; step?: AutomationStep; raw?: boolean }) {
  const hasMappedInputs = result.input !== undefined && step?.in && Object.keys(step.in).length > 0;
  return <>
    {result.input !== undefined && (hasMappedInputs
      ? <StructuredFields
          raw={raw}
          rawPayload={result.input}
          entries={Object.entries(result.input).map(([field, value]) => ({
            key: field,
            label: field,
            lineage: step.in?.[field],
            value,
          }))}
        />
      : <DataValue label="Input" value={result.input} raw={raw} />)}
    {result.output !== undefined ? <DataValue label="Output" value={result.output} raw={raw} />
      : result.submitted ? <DataValue label="Submitted, not finalized" value={result.submitted} raw={raw} />
        : (step?.output || step?.kind === "code") && <p className="text-sm text-(--wapp-muted)">No recorded output</p>}
  </>;
}
