import { z } from "zod";
import { createHash } from "node:crypto";
import { ModelConfigSchema } from "@/contracts/schemas/model";
import { RepositoryNameSchema } from "@/contracts/schemas/repository-group";
import { AutomationScheduleSchema, AutomationToolPolicySchema } from "@/contracts/schemas/automation";
import { permitsTool, referencedTools } from "@/shared/automation-workflow";
import type { AutomationDefinition, AutomationObject, AutomationStep, AutomationValue } from "@/shared/automation-workflow";
import { calculateNextRunAt } from "./automation-schedule";

const name = z.string().trim().min(1);
const identifier = name.regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
const jsonObject = z.record(z.string(), z.json());
const schemaRef = z.union([name, jsonObject]);
const executable = {
  module: name.optional(),
  agent: name.optional(),
  prompt: name.optional(),
  promptFile: name.optional(),
  contextFiles: z.array(name).optional(),
  contextModule: name.optional(),
  skills: z.array(name).optional(),
  inheritInstructions: z.boolean().optional(),
  inheritSkills: z.boolean().optional(),
  tools: AutomationToolPolicySchema.optional(),
  model: ModelConfigSchema.optional(),
  input: schemaRef.optional(),
  output: schemaRef.optional(),
};
const chatOverlaySchema = z.strictObject({
  prompt: name.optional(),
  promptFile: name.optional(),
  contextFiles: z.array(name).optional(),
  contextModule: name.optional(),
  skills: z.array(name).optional(),
  tools: AutomationToolPolicySchema.optional(),
  model: ModelConfigSchema.optional(),
  inheritInstructions: z.boolean().optional(),
  inheritSkills: z.boolean().optional(),
});
const stepSchema = z.strictObject({
  ...executable,
  id: identifier,
  name: name.optional(),
  dependsOn: z.array(identifier).optional(),
  in: z.record(identifier, name).optional(),
  each: z.strictObject({ from: name, key: identifier }).optional(),
});
export const automationManifestSchema = z.strictObject({
  ...executable,
  id: identifier,
  name,
  description: name.max(2_000).optional(),
  repositories: z.array(RepositoryNameSchema).optional(),
  chat: chatOverlaySchema.optional(),
  customTools: z.record(identifier.max(57), z.strictObject({
    module: name, description: name.max(30_000), input: schemaRef, output: schemaRef,
  })).optional(),
  steps: z.array(stepSchema).nonempty().optional(),
  schedule: AutomationScheduleSchema.omit({ nextRunAt: true }).extend({
    inputs: jsonObject.optional(),
  }).strict().optional(),
});

export function automationDigest(value: unknown): string {
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash("sha256").update(json).digest("hex");
}

export function objectValue(value: AutomationValue | undefined): value is AutomationObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const keywords = new Map<string, string[]>([
  ["object", ["properties", "required", "additionalProperties"]],
  ["array", ["items", "minItems", "maxItems"]],
  ["string", ["enum", "format", "minLength", "maxLength"]],
  ["number", ["enum", "minimum", "maximum"]],
  ["integer", ["enum", "minimum", "maximum"]],
  ["boolean", ["enum"]], ["null", []],
]);

export function normalizeSchema(value: AutomationValue, boundary: "input" | "output", path: string = boundary): AutomationObject {
  if (!objectValue(value)) throw new Error(`${path}: expected a JSON Schema object`);
  const type = value["type"];
  const fields = typeof type === "string" && keywords.get(type);
  if (!fields) throw new Error(`${path}: unsupported schema type`);
  for (const [key, field] of Object.entries(value)) {
    if (!["type", "title", "description", "default", ...fields].includes(key)) throw new Error(`${path}: unsupported schema keyword ${key}`);
    if (key === "title" || key === "description") z.string().parse(field);
    if (["minimum", "maximum"].includes(key)) z.number().parse(field);
    if (["minLength", "maxLength", "minItems", "maxItems"].includes(key)) z.int().nonnegative().parse(field);
  }
  if (value["enum"] !== undefined) {
    const { enum: choices, default: _default, ...base } = value;
    for (const choice of z.array(z.json()).nonempty().parse(choices)) validateAutomationValue(base, choice);
  }
  if (Object.hasOwn(value, "default")) {
    const { default: fallback, ...base } = value;
    const schema = normalizeSchema(base, boundary, path);
    const validated = validateAutomationValue(schema, fallback);
    // A result must come from the producer, never from a schema default.
    return boundary === "input" ? { ...schema, default: validated } : schema;
  }
  if (type === "object") {
    const properties = value["properties"] ?? {};
    if (!objectValue(properties)) throw new Error(`${path}: invalid properties`);
    const required = z.array(name).parse(value["required"] ?? []);
    if (required.some(key => !Object.hasOwn(properties, key))) throw new Error(`${path}: unknown required field`);
    if (value["additionalProperties"] !== undefined && value["additionalProperties"] !== false) {
      throw new Error(`${path}: use declared fields instead of additional properties`);
    }
    return {
      ...value, required, additionalProperties: false,
      properties: Object.fromEntries(Object.entries(properties).map(([key, field]) =>
        [key, normalizeSchema(field, boundary, `${path}.${key}`)])),
    };
  }
  if (type === "array") {
    if (!value["items"]) throw new Error(`${path}: array requires items`);
    return { ...value, items: normalizeSchema(value["items"], boundary, `${path}[]`) };
  }
  if (value["format"] !== undefined && !["date", "date-time", "time", "email", "uuid"].includes(String(value["format"]))) {
    throw new Error(`${path}: unsupported format`);
  }
  return value;
}

export function validateAutomationValue(schema: AutomationObject, value: unknown): AutomationValue {
  const result = z.fromJSONSchema(schema).safeParse(value);
  if (!result.success) {
    throw new Error(result.error.issues.map(issue => `${issue.path.join(".") || "Value"}: ${issue.message}`).join("; "));
  }
  return z.json().parse(result.data);
}

export function automationInputs(schema: AutomationObject | undefined, value: unknown): AutomationObject {
  return jsonObject.parse(schema ? validateAutomationValue(schema, value) : value);
}

function bindingSchema(
  binding: string, input: AutomationObject | undefined, predecessors: AutomationStep[], item?: AutomationObject,
): AutomationObject | undefined {
  const [root, ...path] = binding.slice(1).split(".");
  const upstream = predecessors.find(step => step.id === root);
  if (upstream && !upstream.output) throw new Error(`${root}: declare an output for downstream steps`);
  let schema = root === "input" ? input : root === "item" ? item : upstream?.output;
  if (upstream?.each && schema) schema = { type: "array", items: schema };
  for (const key of path) {
    if (!schema) break;
    const fields = schema["properties"];
    if (!objectValue(fields) || !objectValue(fields[key])) throw new Error(`Unknown field: ${binding}`);
    schema = fields[key];
  }
  return schema;
}

function deriveInput(step: AutomationStep, input: AutomationObject | undefined, predecessors: AutomationStep[]) {
  let item: AutomationObject | undefined;
  if (step.each) {
    const source = bindingSchema(step.each.from, input, predecessors);
    if (source) {
      const items = source["items"];
      if (!objectValue(items) || items["type"] !== "object") throw new Error(`${step.each.from}: expected an array of objects`);
      item = items;
      const key = bindingSchema(`$item.${step.each.key}`, input, predecessors, item);
      if (!key || !["string", "number", "integer"].includes(String(key["type"]))) {
        throw new Error(`${step.id}: item keys must be strings or numbers`);
      }
    }
  }
  if (!step.in) return step.each ? item : input;
  const properties: AutomationObject = {};
  for (const [field, path] of Object.entries(step.in)) {
    properties[field] = bindingSchema(path, input, predecessors, item) ?? {};
  }
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

export function compileAutomation(files: Record<string, string>): AutomationDefinition {
  function read(file: string) {
    const key = file.replace(/^\.\//, "");
    if (key.split(/[\\/]/).some(part => !part || part === "." || part === "..") || !Object.hasOwn(files, key)) {
      throw new Error(`Missing package file: ${file}`);
    }
    return files[key]!;
  }
  function boundary(ref: string | AutomationObject | undefined, kind: "input" | "output") {
    if (!ref) return undefined;
    const schema = normalizeSchema(typeof ref === "string" ? jsonObject.parse(JSON.parse(read(ref))) : ref, kind);
    z.fromJSONSchema(schema);
    return schema;
  }
  const spec = automationManifestSchema.parse(JSON.parse(read("automation.json")));
  const customTools = spec.customTools && Object.fromEntries(Object.entries(spec.customTools).map(([id, tool]) => {
    const module = tool.module.replace(/^\.\//, "");
    if (!module.endsWith(".ts") || module.endsWith(".d.ts") || !read(module).trim()) {
      throw new Error(`custom:${id}: expected a TypeScript module`);
    }
    const input = boundary(tool.input, "input")!;
    if (input["type"] !== "object") throw new Error(`custom:${id}: expected an object input`);
    return [id, { module, description: tool.description, input, output: boundary(tool.output, "output")! }];
  }));
  const input = boundary(spec.input, "input");
  if (input && input["type"] !== "object") throw new Error("Automation input must be an object");
  if (spec.schedule) calculateNextRunAt(spec.schedule);
  if (spec.steps && spec.tools) throw new Error("Set tools on individual prompt steps");
  if (spec.steps && (spec.module || spec.prompt || spec.promptFile || spec.output)) {
    throw new Error("Use either steps or a single module or prompt");
  }
  const entries: z.infer<typeof stepSchema>[] = spec.steps ?? [{ ...spec, id: "run" }];
  const ids = new Set(entries.map(entry => entry.id));
  if (ids.size !== entries.length || ids.has("input") || ids.has("item")) {
    throw new Error("Step IDs must be unique; input and item are reserved");
  }
  const steps = entries.map((entry): AutomationStep => {
    const agent = entry.agent ?? (!entry.module ? spec.agent : undefined);
    const hasPromptSource = Boolean(entry.promptFile || entry.prompt || agent);
    if (entry.module && (entry.promptFile || entry.prompt || entry.agent)) {
      throw new Error(`${entry.id}: expected either a module or a prompt/agent`);
    }
    if (entry.promptFile && entry.prompt) {
      throw new Error(`${entry.id}: use either prompt or promptFile`);
    }
    if (!entry.module && !hasPromptSource) {
      throw new Error(`${entry.id}: expected one module, prompt, promptFile, or agent`);
    }
    const module = entry.module?.replace(/^\.\//, "");
    if (entry.tools) {
      if (module) throw new Error(`${entry.id}: only prompt steps accept tools`);
      for (const id of referencedTools(entry.tools)) {
        if (id.startsWith("custom:") && !Object.hasOwn(customTools ?? {}, id.slice(7)) && !agent) {
          throw new Error(`${entry.id}: unknown tool ${id}`);
        }
      }
    }
    if (module && (!module.endsWith(".ts") || !read(module).trim())) throw new Error(`${entry.id}: expected a TypeScript module`);
    const prompt = entry.promptFile ? name.parse(read(entry.promptFile)) : entry.prompt;
    const contextModule = entry.contextModule ?? (!module ? spec.contextModule : undefined);
    const contextFiles = entry.contextFiles ?? (!module ? spec.contextFiles : undefined);
    const skills = entry.skills ?? (!module ? spec.skills : undefined);
    const inheritInstructions = entry.inheritInstructions ?? (!module ? spec.inheritInstructions : undefined);
    const inheritSkills = entry.inheritSkills ?? (!module ? spec.inheritSkills : undefined);
    const dependsOn = new Set(entry.dependsOn);
    for (const binding of [...Object.values(entry.in ?? {}), ...(entry.each ? [entry.each.from] : [])]) {
      if (!/^\$[a-zA-Z][\w-]*(?:\.[\w-]+)*$/.test(binding)) throw new Error(`Invalid reference: ${binding}`);
      const root = binding.slice(1).split(".")[0]!;
      if (root === "item" && (!entry.each || binding === entry.each.from)) throw new Error(`Invalid item binding: ${binding}`);
      if (root !== "input" && root !== "item") dependsOn.add(root);
    }
    const output = boundary(entry.output, "output");
    if (!module && output && output["type"] !== "object") throw new Error(`${entry.id}: return_result requires an object`);
    const stepInput = boundary(entry.input, "input");
    if (stepInput && stepInput["type"] !== "object") throw new Error(`${entry.id}: expected an object input`);
    const step = {
      id: entry.id, name: entry.name ?? entry.id, module, agent, prompt,
      contextFiles, contextModule, skills, inheritInstructions, inheritSkills,
      model: entry.model ?? spec.model, dependsOn: [...dependsOn], in: entry.in, each: entry.each,
      input: stepInput, output, tools: entry.tools,
    };
    return { ...step, kind: module ? "code" : "agent", fingerprint: "" };
  });
  const modules = automationDigest(Object.keys(files).filter(k => /\.(?:[mc]?ts|json)$/i.test(k)).sort().map(k => [k, files[k]]));
  const allPackageFiles = automationDigest(Object.keys(files).sort().map(k => [k, files[k]]));
  const ordered: AutomationStep[] = [];
  const remaining = new Map(steps.map(s => [s.id, s]));
  while (remaining.size) {
    const ready = [...remaining.values()].filter(s => s.dependsOn.every(id => ids.has(id) && !remaining.has(id)));
    if (!ready.length) throw new Error(`Unknown dependency or cycle at ${[...remaining.keys()].join(", ")}`);
    for (const step of ready) {
      const derived = deriveInput(step, input, ordered);
      step.input ??= derived;
      const policy = step.tools;
      const used = policy && Object.entries(customTools ?? {}).filter(([id]) => permitsTool(policy, `custom:${id}`));
      const usesPackageContext = Boolean(step.contextModule || step.contextFiles?.length || step.skills?.length);
      step.fingerprint = automationDigest([
        step,
        used?.length ? [modules, used] : step.module && modules,
        usesPackageContext ? allPackageFiles : undefined,
      ]);
      ordered.push(step);
      remaining.delete(step.id);
    }
  }
  const chat = spec.chat ? (() => {
    const { promptFile, ...rest } = spec.chat;
    return {
      ...rest,
      prompt: promptFile ? name.parse(read(promptFile)) : rest.prompt,
    };
  })() : undefined;
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    repositories: spec.repositories,
    agent: spec.agent,
    contextFiles: spec.contextFiles,
    contextModule: spec.contextModule,
    skills: spec.skills,
    inheritInstructions: spec.inheritInstructions,
    inheritSkills: spec.inheritSkills,
    chat,
    input,
    model: spec.model,
    schedule: spec.schedule,
    steps: ordered,
    customTools,
  };
}
