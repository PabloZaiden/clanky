import type { Automation, AutomationRun } from "@/shared/automation";
import type {
  AutomationObject, AutomationPlan, AutomationStep, AutomationStepRun, AutomationValue,
} from "@/shared/automation-workflow";
import type { RunAutomationRequest } from "@/contracts/schemas/automation";
import { DomainError } from "../domain/domain-error";
import { automationDigest, automationInputs, objectValue, validateAutomationValue } from "./automation-definition";

type Values = Map<string, AutomationValue>;

export class UnconfirmedExecution extends Error {}

function resolve(path: string, values: Values, item?: AutomationObject): AutomationValue {
  const [root, ...fields] = path.slice(1).split(".");
  let value = root === "item" ? item : values.get(root!);
  for (const field of fields) {
    if (!objectValue(value) || !Object.hasOwn(value, field)) throw new Error(`Missing input: ${path}`);
    value = value[field];
  }
  if (value === undefined) throw new Error(`Missing input: ${path}`);
  return value;
}

function instances(step: AutomationStep, values: Values) {
  if (!step.each) return [{ key: step.id, item: undefined }];
  const items = resolve(step.each.from, values);
  if (!Array.isArray(items)) throw new Error(`${step.each.from}: expected an array`);
  const seen = new Set<string>();
  const field = step.each.key;
  return items.map(item => {
    const id = objectValue(item) ? item[field] : undefined;
    if (!objectValue(item) || !(typeof id === "string" && id.length || typeof id === "number")) {
      throw new Error(`${step.id}: expected an item key in ${field}`);
    }
    const key = `${step.id}:${id}`;
    if (seen.has(key)) throw new Error(`Duplicate item key: ${key}`);
    seen.add(key);
    return { key, item };
  });
}

function bind(step: AutomationStep, values: Values, item?: AutomationObject) {
  const input = step.in
    ? Object.fromEntries(Object.entries(step.in).map(([name, path]) => [name, resolve(path, values, item)]))
    : item ?? values.get("input");
  return automationInputs(step.input, input);
}

export function planGraph(automation: Automation, request: RunAutomationRequest, previous?: AutomationRun) {
  const { definition, source, model } = automation.config;
  const { restart } = request;
  if (restart && (!previous || previous.automationId !== automation.config.id)) {
    throw new DomainError("automation_run_not_found", "Select a previous run of this automation.");
  }
  const inputs = automationInputs(definition.input, request.inputs ?? previous?.trace.inputs ?? {});
  const execute: string[] = [], changed: string[] = [], unavailable: string[] = [];
  const reuse = new Map<string, AutomationStepRun>();
  const values: Values = new Map([["input", inputs]]);
  const prior = new Map(previous?.trace.steps.map(s => [s.key, s]));
  const repositoriesChanged = !Bun.deepEquals(source.dependencies, previous?.configSnapshot.source.dependencies);
  const rerun = new Set<string>();
  let found = !restart;
  for (const step of definition.steps) {
    const selected = restart?.step === step.id;
    if (selected) found = true;
    if (!restart || selected || step.dependsOn.some(id => rerun.has(id))) {
      rerun.add(step.id);
      execute.push(step.id);
      continue;
    }
    const old = previous?.configSnapshot.definition.steps.find(s => s.id === step.id);
    const outputs: AutomationValue[] = [];
    for (const { key, item } of instances(step, values)) {
      if (key === restart.step) {
        found = true;
        rerun.add(step.id);
        execute.push(key);
        continue;
      }
      const result = prior.get(key);
      if (!result && step.each) {
        execute.push(key);
        rerun.add(step.id);
        continue;
      }
      if (!result || !["completed", "reused"].includes(result.status) || result.output === undefined) {
        unavailable.push(key);
        rerun.add(step.id);
        continue;
      }
      let output: AutomationValue;
      try {
        output = step.output ? validateAutomationValue(step.output, result.output) : result.output;
      } catch {
        unavailable.push(key);
        rerun.add(step.id);
        continue;
      }
      const isExternalRef = (ref: string) =>
        ref.startsWith("/") || ref.startsWith("..") || ref.split(/[\\/]/).includes("..");
      const hasUncomparedAgentContext = step.kind === "agent" && Boolean(
        step.agent
        || definition.agent
        || step.contextModule
        || step.contextFiles?.some(isExternalRef)
        || step.skills?.some(isExternalRef)
      );
      if (repositoriesChanged || hasUncomparedAgentContext || step.fingerprint !== old?.fingerprint || automationDigest(bind(step, values, item)) !== automationDigest(result.input ?? {})
        || step.kind === "agent" && automationDigest(step.model ?? model) !== automationDigest(old?.model ?? previous?.configSnapshot.model)
        || request.attachments.length || previous?.attachments?.length) changed.push(key);
      outputs.push(output);
      reuse.set(key, {
        key, stepId: step.id, name: step.name, status: "reused", input: result.input, output,
        reusedFrom: result.reusedFrom ?? restart.runId,
      });
    }
    if (!rerun.has(step.id)) values.set(step.id, step.each ? outputs : outputs[0]!);
  }
  if (!found) throw new Error(`Unknown restart step: ${restart?.step}`);
  const plan: AutomationPlan = {
    revision: source.revision, execute, reuse: [...reuse.keys()], changed, unavailable,
    token: automationDigest([automation.config.id, source, model, inputs, request.attachments, restart?.runId,
      restart?.step, execute, [...reuse], changed, unavailable]),
  };
  return { plan, inputs, reuse };
}

export function checkPlan(request: RunAutomationRequest, plan: AutomationPlan) {
  if ((request.restart || request.planToken) && request.planToken !== plan.token) {
    throw new DomainError("automation_plan_stale", "Review the current run plan before starting.");
  }
  if (plan.unavailable.length) throw new Error(`Start earlier. Missing results: ${plan.unavailable.join(", ")}`);
  if (plan.changed.some(key => !request.restart?.reuseChanged?.includes(key))) {
    throw new Error(`Confirm previous results for: ${plan.changed.join(", ")}`);
  }
}

export async function executeGraph(
  run: AutomationRun,
  signal: AbortSignal,
  save: () => Promise<void>,
  dispatch: (step: AutomationStep, row: AutomationStepRun, input: AutomationObject) => Promise<AutomationValue | undefined>,
) {
  const { trace, configSnapshot: { definition } } = run;
  const values: Values = new Map([["input", trace.inputs]]);
  const tasks = new Map<string, Promise<boolean>>();
  const now = () => new Date().toISOString();
  async function execute(step: AutomationStep) {
    const ready = await Promise.all(step.dependsOn.map(id => tasks.get(id)!));
    const rows = trace.steps.filter(row => row.stepId === step.id);
    const placeholder = rows[0]!;
    const blocked = step.dependsOn.filter((_, i) => !ready[i]);
    if (blocked.length || signal.aborted) {
      for (const row of rows) {
        if (row.status !== "waiting" && row.status !== "running") continue;
        row.status = signal.aborted ? "interrupted" : "skipped";
        row.error = signal.aborted ? "Stopped" : `Blocked by ${blocked.join(", ")}`;
      }
      await save();
      return false;
    }
    let items;
    try {
      items = instances(step, values);
    } catch (error) {
      placeholder.status = "failed";
      placeholder.error = String(error);
      await save();
      return false;
    }
    const expanded = items.map(({ key }) => rows.find(r => r.key === key) ?? {
      stepId: step.id, key, name: step.name, status: "waiting" as const,
    });
    if (step.each && expanded.length) trace.steps.splice(trace.steps.indexOf(placeholder), rows.length, ...expanded);
    if (!expanded.length) {
      placeholder.status = "completed";
      placeholder.output = [];
      placeholder.completedAt = now();
      await save();
    }
    const outcomes = await Promise.allSettled(items.map(async ({ item }, i) => {
      const row: AutomationStepRun = expanded[i]!;
      if (row.status !== "waiting" && row.status !== "running") return;
      try {
        row.input = bind(step, values, item);
        row.status = "running";
        row.startedAt ??= now();
        await save();
        signal.throwIfAborted();
        const result = await dispatch(step, row, row.input);
        signal.throwIfAborted();
        row.output = step.output ? validateAutomationValue(step.output, result) : result;
        row.status = "completed";
      } catch (error) {
        row.status = error instanceof UnconfirmedExecution ? "unconfirmed" : signal.aborted ? "interrupted" : "failed";
        row.error = error instanceof Error ? error.message : String(error);
      }
      row.completedAt = now();
      await save();
    }));
    const rejected = outcomes.find(o => o.status === "rejected");
    if (rejected) throw rejected.reason;
    if (expanded.some(r => r.status !== "completed" && r.status !== "reused")) return false;
    if (step.each) values.set(step.id, expanded.map(row => row.output!));
    else if (placeholder.output !== undefined) values.set(step.id, placeholder.output);
    return true;
  }
  for (const step of definition.steps) tasks.set(step.id, execute(step));
  const results = await Promise.allSettled(tasks.values());
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}
