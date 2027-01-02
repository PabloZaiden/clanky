import { z } from "zod";
import type { RouteCatalogEntry } from "@/platform/server";
import type { AutomationDefinition } from "@/shared/automation-workflow";
import { isReadRecord } from "@/shared/record";
import { CommandExecResultSchema } from "@/contracts/schemas/command-execution";
import { ControlConfirmationSchema, ControlFailureSchema } from "@/contracts/schemas/control";
import { ControlToolFailureSchema } from "@/contracts/schemas/control-tool-transport";
import { controlResult, controlToolSchemas, toolMethod } from "./control-tool-contracts";
import { executionContracts } from "./clanky-operation-service";

function typeName(schema: unknown, refs = new Map<string, string>()): string {
  if (!isReadRecord(schema)) return schema === false ? "never" : "unknown";
  const ref = schema["$ref"];
  if (typeof ref === "string") {
    const name = refs.get(ref);
    if (!name) throw new Error(`Unresolved automation SDK reference: ${ref}`);
    return name;
  }
  if (isReadRecord(schema["not"]) && !Object.keys(schema["not"]).length) return "never";
  if (Object.hasOwn(schema, "const")) return JSON.stringify(schema["const"]);
  const choices = schema["enum"];
  if (Array.isArray(choices)) return choices.map(value => JSON.stringify(value)).join(" | ");
  const union = schema["anyOf"] ?? schema["oneOf"];
  if (Array.isArray(union)) return [...new Set(union.map(item => typeName(item, refs)))].join(" | ");
  const type = schema["type"];
  if (Array.isArray(type)) return type.map(item => typeName({ ...schema, type: item }, refs)).join(" | ");
  switch (type) {
    case "string": case "boolean": case "number": case "null": return type;
    case "integer": return "number";
    case "array": return `Array<${typeName(schema["items"], refs)}>`;
    case "object": {
      const fields = schema["properties"], required = schema["required"], extra = schema["additionalProperties"];
      const members = isReadRecord(fields) ? Object.entries(fields).map(([key, field]) => {
        const optional = Array.isArray(required) && required.includes(key) ? "" : "?";
        return `${JSON.stringify(key)}${optional}: ${typeName(field, refs)}`;
      }) : [];
      if (isReadRecord(extra)) members.push(`[key: string]: ${typeName(extra, refs)}`);
      if (!members.length) return extra === false ? "Record<string, never>" : "Record<string, unknown>";
      return `{ ${members.join("; ")} }`;
    }
    default: return "unknown";
  }
}

function output(schema: z.ZodType) {
  return typeName(z.toJSONSchema(schema, { io: "output" }));
}

function documentation(text: string) {
  return `  /** ${text.replaceAll("*/", "* /").replaceAll(/\s+/g, " ")} */`;
}

function camelCase(value: string) {
  return value.replace(/[^a-zA-Z0-9]+([a-zA-Z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

function operationMethod(verb: string, path: string) {
  const [resource, ...segments] = path.replace(/^\/api\//, "").split("/");
  const collection = !segments.length;
  if (segments[0] === ":id") segments.shift();
  const action = segments.map(part => part.startsWith(":") ? `by-${part.slice(1)}` : part);
  if (verb === "GET") action.unshift(collection ? "list" : "get");
  else if (verb === "POST") {
    if (!action.length) action.push("create");
  } else action.unshift(collection && verb === "DELETE" ? "deleteAll" : verb.toLowerCase());
  return { group: camelCase(resource!), method: camelCase(action.join("-")) };
}

function generateSdk(catalog: readonly RouteCatalogEntry[]) {
  const aliases: string[] = [];
  const queries = new Map<string, string>();
  function contractType(schema: Record<string, unknown>) {
    const defs = schema["$defs"];
    if (!isReadRecord(defs)) return typeName(schema);
    const refs = new Map(Object.keys(defs).map((key, i) => [`#/$defs/${key}`, `Schema${aliases.length + i}`]));
    for (const [key, def] of Object.entries(defs)) {
      aliases.push(`type ${refs.get(`#/$defs/${key}`)} = ${typeName(def, refs)};`);
    }
    return typeName(schema, refs);
  }
  const operations: string[] = [];
  const groups = new Map<string, Map<string, string>>();
  for (const op of executionContracts(catalog)) {
    const { group, method } = operationMethod(op.method, op.path);
    const bindings = groups.get(group) ?? new Map<string, string>();
    if (bindings.has(method)) throw new Error(`Duplicate automation SDK method: ${group}.${method}`);
    bindings.set(method, op.operationId);
    groups.set(group, bindings);
    const fields: string[] = [];
    if (op.parameters.length) fields.push(`parameters: { ${op.parameters.map(p => `${JSON.stringify(p)}: string`).join("; ")} }`);
    if (op.querySchema) {
      const query = contractType(op.querySchema);
      const required = op.querySchema["required"];
      if (!queries.has(query)) queries.set(query, `Query${queries.size}`);
      fields.push(`query${Array.isArray(required) && required.length ? "" : "?"}: ${queries.get(query)}`);
    }
    if (op.policy === "confirm") fields.push("confirmationDescription: string");
    if (op.requestHeaders) fields.push('headersFile?: FileInputs["headersFile"]');
    if (op.bodyFileRequired) fields.push('bodyFile: FileInputs["bodyFile"]');
    if (op.responseFileRequired) fields.push('responseFile: FileInputs["responseFile"]');
    let input = fields.length ? `{ ${fields.join("; ")} }` : "{}";
    if (op.requestSchema && !op.bodyFileRequired) {
      input += ` & Body<${contractType(op.requestSchema)}, ${!!op.bodyOptional}>`;
    } else if (!fields.length) input = "Record<string, never>";
    const data = op.responseFileRequired ? "SavedFile" : op.responseSchema ? contractType(op.responseSchema) : "unknown";
    const pending = op.policy === "confirm" ? " | ConfirmationRequired" : "";
    operations.push(documentation(`${op.policy}: ${op.description ?? op.operationId}`),
      `  ${JSON.stringify(op.operationId)}: { input: ${input}; result: OperationResult<${data}, "${op.completion}">${pending} };`);
  }
  const tools: string[] = [], methods: string[] = [];
  for (const [name, schema] of Object.entries(controlToolSchemas)) {
    const result = controlResult(schema);
    const data = result ? output(result.schema) : "unknown";
    const response = result?.envelope === "operation"
      ? `OperationResult<${data}> | ConfirmationRequired` : `${data} | ControlFailure`;
    const shape = typeName(z.toJSONSchema(schema, { io: "input" }));
    const input = "operationId" in schema.shape ? `${shape} & { operationId: keyof ClankyOperations }` : shape;
    const key = JSON.stringify(name);
    tools.push(`  ${key}: { input: ${input}; result: ${response} };`);
    methods.push(`  ${toolMethod(name)}(input: ClankyTools[${key}]["input"]): Promise<ClankyTools[${key}]["result"]>;`);
  }
  const namespaces = Array.from(groups, ([group, bindings]) => [group, [...bindings]] as const);
  const declarations = [
    "// Generated by Clanky. Types describe contracts, not permissions.",
    ...aliases,
    ...Array.from(queries, ([query, name]) => `type ${name} = ${query};`),
    `export type ControlFailure = ${output(ControlFailureSchema)} | ${output(ControlToolFailureSchema)};`,
    `export type ConfirmationRequired = ${output(ControlConfirmationSchema)};`,
    `type OperationResult<T, C extends "completed" | "admission" = "completed" | "admission"> =`,
    `  | ControlFailure | { ok: true; completion: C; operationId: string; status?: number; data: T };`,
    'type FileInputs = { [K in "bodyFile" | "headersFile" | "responseFile"]: NonNullable<ClankyTools["clanky_execute_operation"]["input"][K]> };',
    'type SavedFile = { file: { path: string; bytes: number; contentType: string | null } };',
    'type Body<T, Optional> = { bodyFile: FileInputs["bodyFile"]; body?: never } |',
    '  ({ bodyFile?: never } & (Optional extends true ? { body?: T } : { body: T }));',
    "export interface ClankyTools {", ...tools, "}",
    "export interface ClankyOperations {", ...operations, "}",
    'type Invoke<K extends keyof ClankyOperations> = (input: ClankyOperations[K]["input"]) => Promise<ClankyOperations[K]["result"]>;',
    "export interface Clanky {",
    "  /** Calls a control tool under the current run's grant. */",
    '  call<K extends keyof ClankyOperations>(name: "clanky_execute_operation", input: ClankyTools["clanky_execute_operation"]["input"] & { operationId: K; responseFile: null }): Promise<ClankyOperations[K]["result"]>;',
    '  call<K extends keyof ClankyTools>(name: K, input: ClankyTools[K]["input"]): Promise<ClankyTools[K]["result"]>;',
    "  /** Uses the catalog contract. Admission is not completion; never retry an uncertain mutation. */",
    '  execute<K extends keyof ClankyOperations>(id: K, input: ClankyOperations[K]["input"]): Promise<ClankyOperations[K]["result"]>;',
    ...methods,
    ...namespaces.flatMap(([group, bindings]) => [
      `  readonly ${JSON.stringify(group)}: {`,
      ...bindings.map(([method, id]) => `    ${JSON.stringify(method)}: Invoke<${JSON.stringify(id)}>;`),
      "  };",
    ]),
    "}",
    "export interface AutomationContext {",
    "  readonly signal: AbortSignal;",
    "  readonly stepKey: string;",
    "  readonly stepInput?: Record<string, unknown>;",
    '  readonly run: { id: string; directory: string; trigger: "manual" | "schedule"; scheduledFor: string };',
    "  readonly stdout: { write(text: string): void };",
    "  readonly stderr: { write(text: string): void };",
    `  readonly workspace: { exec(command: string, args?: readonly string[], options?: { cwd?: string; timeout?: number }): Promise<${output(CommandExecResultSchema)}> };`,
    "  readonly clanky: Clanky;",
    "}", "",
  ].join("\n");
  return { declarations, namespaces };
}

let sdk: (() => ReturnType<typeof generateSdk>) | undefined;
export function configureAutomationSdk(catalog: () => readonly RouteCatalogEntry[]) {
  let generated: ReturnType<typeof generateSdk> | undefined;
  sdk = () => generated ??= generateSdk(catalog());
}

export function automationSdk() {
  if (!sdk) throw new Error("Automation SDK requires the application route catalog.");
  return sdk();
}

export function automationTypes(definition: AutomationDefinition, stepsOnly = false) {
  return [
    `export type AutomationInput = ${typeName(definition.input)};`,
    "export type AutomationSteps = {",
    ...definition.steps.map(step =>
      `  ${JSON.stringify(step.id)}: { input: ${typeName(step.input)}; output: ${typeName(step.output)} };`),
    "};",
    "export type AutomationTools = {",
    ...Object.entries(definition.customTools ?? {}).map(([id, tool]) =>
      `  ${JSON.stringify(id)}: { input: ${typeName(tool.input)}; output: ${typeName(tool.output)} };`),
    "};",
    stepsOnly ? "" : automationSdk().declarations,
  ].join("\n");
}
