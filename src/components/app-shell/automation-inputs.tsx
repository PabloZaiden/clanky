import { useId } from "react";
import { Button, CheckboxField, SelectField, TextField } from "@pablozaiden/webapp/web";
import type { AutomationObject, AutomationValue } from "@/shared/automation-workflow";

function record(value?: AutomationValue): value is AutomationObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function properties(schema: AutomationObject) {
  const fields = schema["properties"];
  return Object.entries(record(fields) ? fields : {}).filter((entry): entry is [string, AutomationObject] => record(entry[1]));
}

function isRequired(schema: AutomationObject, key: string) {
  return Array.isArray(schema["required"]) && schema["required"].includes(key);
}

function initialValue(schema: AutomationObject, required: boolean): AutomationValue | undefined {
  if (schema["default"] !== undefined) return schema["default"];
  if (!required) return undefined;
  switch (schema["type"]) {
    case "object": return initialInputs(schema);
    case "array": return [];
    case "boolean": return false;
    case "null": return null;
  }
}

export function initialInputs(schema?: AutomationObject, previous?: AutomationObject): AutomationObject {
  if (!schema) return previous ?? {};
  return Object.fromEntries(properties(schema).flatMap(([key, field]) => {
    const value = previous && Object.hasOwn(previous, key) ? previous[key] : initialValue(field, isRequired(schema, key));
    return value === undefined ? [] : [[key, value]];
  }));
}

export function AutomationInputs({ schema, value, onChange }: {
  schema: AutomationObject;
  value: AutomationObject;
  onChange: (next: AutomationObject) => void;
}) {
  return properties(schema).map(([key, field]) => (
    <InputField key={key} name={String(field["title"] ?? key)} schema={field} required={isRequired(schema, key)}
      value={Object.hasOwn(value, key) ? value[key] : undefined}
      onChange={(next) => {
        if (next !== undefined) return onChange({ ...value, [key]: next });
        const values = { ...value };
        delete values[key];
        onChange(values);
      }} />
  ));
}

function InputField({ name, schema, required, value, onChange }: {
  name: string;
  schema: AutomationObject;
  required: boolean;
  value?: AutomationValue;
  onChange: (value?: AutomationValue) => void;
}) {
  const id = useId();
  const type = schema["type"];
  const label = required ? name : `${name} (optional)`;
  const hint = typeof schema["description"] === "string" ? schema["description"] : undefined;
  const options = schema["enum"];
  if (Array.isArray(options)) {
    return <SelectField id={id} label={label} hint={hint} fieldWidth="full" required={required}
      value={value === undefined ? "" : JSON.stringify(value)}
      onChange={(event) => onChange(options.find((item) => JSON.stringify(item) === event.target.value))}>
      <option value="">Select…</option>
      {options.map((item) => <option key={JSON.stringify(item)} value={JSON.stringify(item)}>{String(item)}</option>)}
    </SelectField>;
  }
  if (type === "boolean" && (required || schema["default"] !== undefined)) {
    return <CheckboxField id={id} label={name} hint={hint} checked={value === true}
      onChange={(event) => onChange(event.target.checked)} />;
  }
  if (type === "boolean" || type === "null") {
    return <SelectField id={id} label={label} hint={hint} required={required}
      value={value === undefined ? "" : String(value)} onChange={(event) => {
        const choice = event.target.value;
        onChange(!choice ? undefined : choice === "null" ? null : choice === "true");
      }}>
      <option value="">Not set</option>
      {type === "boolean" ? <><option value="true">Yes</option><option value="false">No</option></> : <option value="null">Null</option>}
    </SelectField>;
  }
  if (type === "object" || type === "array") {
    const items = schema["items"];
    const rows = Array.isArray(value) ? value : [];
    return <fieldset className="min-w-0 space-y-3 rounded-lg border border-(--wapp-border) p-3">
      <legend className="px-1 font-medium">{label}</legend>
      {hint && <p className="text-sm text-(--wapp-muted)">{hint}</p>}
      {value === undefined ? <Button type="button" onClick={() => onChange(initialValue(schema, true))}>Add {name}</Button>
        : <>
          {type === "object" ? (
            <AutomationInputs schema={schema} value={record(value) ? value : {}} onChange={onChange} />
          ) : record(items) && <>
            {rows.map((row, index) => <div key={index} className="space-y-1">
              <InputField name={`${name} ${index + 1}`} schema={items} value={row} required
                onChange={(next) => onChange(rows.with(index, next === undefined ? "" : next))} />
              <Button type="button" size="sm" onClick={() => onChange(rows.filter((_, i) => index !== i))}>
                Remove item {index + 1}
              </Button>
            </div>)}
            <Button type="button" disabled={typeof schema["maxItems"] === "number" && rows.length >= schema["maxItems"]}
              onClick={() => onChange([...rows, initialValue(items, true) ?? (items["type"] === "null" ? null : "")])}>
              Add item
            </Button>
          </>}
          {!required && <Button type="button" size="sm" onClick={() => onChange(undefined)}>Remove {name}</Button>}
        </>}
    </fieldset>;
  }
  const numeric = type === "integer" || type === "number";
  const format = schema["format"];
  return <TextField id={id} label={label} hint={hint} fieldWidth="full" required={required}
    type={numeric ? "number" : format === "date" || format === "email" ? format : "text"}
    step={numeric ? type === "integer" ? 1 : "any" : undefined}
    min={typeof schema["minimum"] === "number" ? schema["minimum"] : undefined}
    max={typeof schema["maximum"] === "number" ? schema["maximum"] : undefined}
    minLength={typeof schema["minLength"] === "number" ? schema["minLength"] : undefined}
    maxLength={typeof schema["maxLength"] === "number" ? schema["maxLength"] : undefined}
    value={typeof value === "string" || typeof value === "number" ? value : ""}
    onChange={(event) => {
      const text = event.target.value;
      onChange(!text ? undefined : numeric ? event.target.valueAsNumber : text);
    }} />;
}
