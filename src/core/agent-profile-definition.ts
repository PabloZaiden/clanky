import { z } from "zod";
import { ModelConfigSchema } from "@/contracts/schemas/model";
import { AutomationToolPolicySchema } from "@/contracts/schemas/automation";
import {
  referencedTools,
  type AutomationDefinition,
  type AutomationObject,
  type AutomationTool,
  type AutomationToolPolicy,
} from "@/shared/automation-workflow";
import type { AgentConfigDefinition } from "@/shared/agent-profile";
import { compileAutomation, normalizeSchema } from "./automation-definition";

const nonEmpty = z.string().trim().min(1);
const identifier = nonEmpty.regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
const jsonObject = z.record(z.string(), z.json());
const schemaRef = z.union([nonEmpty, jsonObject]);

const customToolManifestSchema = z.strictObject({
  module: nonEmpty,
  description: nonEmpty.max(30_000),
  input: schemaRef,
  output: schemaRef,
});

export const agentManifestSchema = z.strictObject({
  id: identifier.optional(),
  name: nonEmpty.max(200).optional(),
  description: nonEmpty.max(2_000).optional(),
  prompt: nonEmpty.optional(),
  promptFile: nonEmpty.optional(),
  contextFiles: z.array(nonEmpty).optional(),
  contextModule: nonEmpty.optional(),
  skills: z.array(nonEmpty).optional(),
  customTools: z.record(identifier.max(57), customToolManifestSchema).optional(),
  tools: AutomationToolPolicySchema.optional(),
  model: ModelConfigSchema.optional(),
  inheritInstructions: z.boolean().optional(),
  inheritSkills: z.boolean().optional(),
});

export interface CompiledAgentConfig {
  definition: AgentConfigDefinition;
  /** Package files for TypeScript modules (customTools / contextModule). */
  packageFiles: Record<string, string>;
  /** Optional nested agent reference (from an automation manifest). */
  nestedAgentRef?: string;
  /** Preserved explicit inherit flags before defaults are applied, used when overlaying a base agent. */
  explicitInheritInstructions?: boolean;
  explicitInheritSkills?: boolean;
}

export function sanitizeAgentId(raw: string): string {
  const cleaned = raw
    .replace(/\.json$/i, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[^a-zA-Z]+/, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "agent";
}

function readPackageFile(files: Record<string, string>, file: string): string {
  const key = file.replace(/^\.\//, "");
  if (key.split(/[\\/]/).some((part) => !part || part === "." || part === "..") || !Object.hasOwn(files, key)) {
    throw new Error(`Missing agent package file: ${file}`);
  }
  return files[key]!;
}

function resolveBoundary(
  files: Record<string, string>,
  ref: string | AutomationObject,
  kind: "input" | "output",
): AutomationObject {
  const raw = typeof ref === "string"
    ? jsonObject.parse(JSON.parse(readPackageFile(files, ref)))
    : ref;
  const schema = normalizeSchema(raw, kind);
  z.fromJSONSchema(schema);
  return schema;
}

/**
 * Compile an `agent.json` (or standalone `<name>.json`) manifest and its
 * package files into a validated `AgentConfigDefinition`.
 */
export function compileAgentManifest(
  files: Record<string, string>,
  options: { manifestFile?: string; fallbackId: string; fallbackName?: string },
): CompiledAgentConfig {
  const manifestFile = (options.manifestFile ?? "agent.json").replace(/^\.\//, "");
  const rawText = readPackageFile(files, manifestFile);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${manifestFile}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const spec = agentManifestSchema.parse(parsedJson);
  if (spec.prompt && spec.promptFile) {
    throw new Error(`${manifestFile}: use either prompt or promptFile, not both`);
  }

  const customTools: Record<string, AutomationTool> | undefined = spec.customTools
    ? Object.fromEntries(
        Object.entries(spec.customTools).map(([id, tool]) => {
          const module = tool.module.replace(/^\.\//, "");
          if (!module.endsWith(".ts") || module.endsWith(".d.ts") || !readPackageFile(files, module).trim()) {
            throw new Error(`custom:${id}: expected a TypeScript module`);
          }
          const input = resolveBoundary(files, tool.input, "input");
          if (input["type"] !== "object") {
            throw new Error(`custom:${id}: expected an object input`);
          }
          const output = resolveBoundary(files, tool.output, "output");
          return [id, { module, description: tool.description, input, output }];
        }),
      )
    : undefined;

  if (spec.tools) {
    for (const id of referencedTools(spec.tools)) {
      if (id.startsWith("custom:") && !Object.hasOwn(customTools ?? {}, id.slice(7))) {
        throw new Error(`Unknown custom tool referenced in tools policy: ${id}`);
      }
    }
  }

  const contextModule = spec.contextModule?.replace(/^\.\//, "");
  if (contextModule) {
    if (!contextModule.endsWith(".ts") || contextModule.endsWith(".d.ts") || !readPackageFile(files, contextModule).trim()) {
      throw new Error(`contextModule must reference a non-empty TypeScript file (${contextModule})`);
    }
  }

  const prompt = spec.promptFile ? nonEmpty.parse(readPackageFile(files, spec.promptFile)) : spec.prompt;
  const id = spec.id ?? sanitizeAgentId(options.fallbackId);
  const name = spec.name ?? options.fallbackName ?? id;

  return {
    definition: {
      id,
      name,
      description: spec.description,
      prompt,
      contextFiles: spec.contextFiles,
      contextModule,
      skills: spec.skills,
      customTools,
      tools: spec.tools,
      model: spec.model,
      inheritInstructions: spec.inheritInstructions ?? true,
      inheritSkills: spec.inheritSkills ?? true,
      files,
      staticContextSections: [],
      skillBundles: [],
    },
    packageFiles: files,
    explicitInheritInstructions: spec.inheritInstructions,
    explicitInheritSkills: spec.inheritSkills,
  };
}

/**
 * Merge tool policies when combining an automation/step policy with a base agent policy
 * or chat overlay. An explicit `allow` narrows or replaces; `add` and `deny` union cleanly.
 */
export function mergeToolPolicies(
  base?: AutomationToolPolicy,
  override?: AutomationToolPolicy,
): AutomationToolPolicy | undefined {
  if (!base) return override;
  if (!override) return base;
  if (override.allow) {
    return {
      allow: [...new Set(override.allow)],
      ...(override.deny || base.deny
        ? { deny: [...new Set([...(base.deny ?? []), ...(override.deny ?? [])])] }
        : {}),
    };
  }
  const allow = base.allow
    ? [...new Set([...base.allow, ...(override.add ?? [])])]
    : undefined;
  const add = !allow && (base.add || override.add)
    ? [...new Set([...(base.add ?? []), ...(override.add ?? [])])]
    : undefined;
  const deny = (base.deny || override.deny)
    ? [...new Set([...(base.deny ?? []), ...(override.deny ?? [])])]
    : undefined;
  return {
    ...(allow ? { allow } : {}),
    ...(add ? { add } : {}),
    ...(deny ? { deny } : {}),
  };
}

/**
 * Union tool policies across sibling agent steps for a run-level interactive chat.
 * Computes the union of effective permissions so any tool permitted by at least one
 * agent step remains permitted, while tools forbidden by every step stay forbidden.
 */
function unionStepToolPolicies(
  policies: Array<AutomationToolPolicy | undefined>,
): AutomationToolPolicy | undefined {
  if (policies.length === 0 || policies.every((policy) => !policy)) return undefined;

  const openPolicies: AutomationToolPolicy[] = [];
  const restrictedAllowed = new Set<string>();

  for (const raw of policies) {
    const policy = raw ?? {};
    if (policy.allow) {
      const denied = new Set(policy.deny ?? []);
      for (const tool of policy.allow) {
        if (!denied.has(tool)) {
          restrictedAllowed.add(tool);
        }
      }
    } else {
      openPolicies.push(policy);
    }
  }

  if (openPolicies.length === 0) {
    return { allow: [...restrictedAllowed] };
  }

  // Non-custom tools are denied only when every open policy denies them and no restricted policy permits them.
  const openDenySets = openPolicies.map((policy) => new Set(policy.deny ?? []));
  const firstOpenDeny = openDenySets[0]!;
  const effectiveNonCustomDeny = [...firstOpenDeny].filter(
    (tool) => !tool.startsWith("custom:")
      && openDenySets.every((set) => set.has(tool))
      && !restrictedAllowed.has(tool),
  );

  // Custom tools are permitted when any restricted policy allows them or any open policy adds them (without denying).
  const allowedCustomTools = new Set<string>();
  for (const tool of restrictedAllowed) {
    if (tool.startsWith("custom:")) {
      allowedCustomTools.add(tool);
    }
  }
  for (const policy of openPolicies) {
    const denied = new Set(policy.deny ?? []);
    for (const tool of policy.add ?? []) {
      if (tool.startsWith("custom:") && !denied.has(tool)) {
        allowedCustomTools.add(tool);
      }
    }
  }

  const add = [...allowedCustomTools];
  if (add.length === 0 && effectiveNonCustomDeny.length === 0) return undefined;
  return {
    ...(add.length > 0 ? { add } : {}),
    ...(effectiveNonCustomDeny.length > 0 ? { deny: effectiveNonCustomDeny } : {}),
  };
}

export function buildAutomationRunFollowUpPrompt(options: {
  automationName: string;
  focusedStep?: { id: string; name: string };
}): string {
  const scope = options.focusedStep
    ? `focused on step "${options.focusedStep.name}" (${options.focusedStep.id}) from an existing run of the "${options.automationName}" automation`
    : `continuing from an existing run of the "${options.automationName}" automation`;
  return [
    `You are in an interactive follow-up conversation ${scope}.`,
    "Treat this chat as a new interactive step in that automation's execution context: you share its workspace, tools, custom tools, and skills, and you can build on the run's results or execute follow-up actions with the user.",
    "Use `clanky_inspect_automation_run` whenever you need full run inputs, any step's inputs/outputs/prompt/definition/logs, an agent step's conversation transcript, or files from the run's frozen automation snapshot.",
  ].join(" ");
}

/**
 * Derive an interactive `CompiledAgentConfig` from an `automation.json` package,
 * optionally scoped to a specific step and applying any `chat` overlay.
 */
export function compileAutomationAsAgent(
  files: Record<string, string>,
  options?: { stepId?: string; forRunFollowUp?: boolean },
): CompiledAgentConfig {
  const automation: AutomationDefinition = compileAutomation(files);
  const selectedStep = options?.stepId
    ? automation.steps.find((step) => step.id === options.stepId)
    : undefined;
  if (options?.stepId && !selectedStep) {
    throw new Error(`Unknown automation step "${options.stepId}" in "${automation.id}"`);
  }
  const agentSteps = automation.steps.filter((step) => step.kind === "agent");
  const primaryStep = selectedStep
    ? (selectedStep.kind === "agent" ? selectedStep : undefined)
    : agentSteps.length === 1
      ? agentSteps[0]
      : undefined;

  const promptParts: string[] = [];
  if (options?.forRunFollowUp) {
    promptParts.push(buildAutomationRunFollowUpPrompt({
      automationName: automation.name,
      focusedStep: selectedStep ? { id: selectedStep.id, name: selectedStep.name } : undefined,
    }));
  } else if (primaryStep?.prompt) {
    promptParts.push(primaryStep.prompt);
  } else if (!selectedStep && agentSteps.length > 1) {
    promptParts.push(
      `You are an interactive assistant for the "${automation.name}" automation.`,
      ...agentSteps
        .filter((step) => step.prompt)
        .map((step) => `### Step: ${step.name} (${step.id})\n\n${step.prompt}`),
    );
  }
  if (automation.chat?.prompt) {
    promptParts.push(automation.chat.prompt);
  }

  // Derive effective tool policy: selected step -> single agent step -> union of agent steps -> chat overlay.
  let policy: AutomationToolPolicy | undefined;
  if (primaryStep?.tools) {
    policy = primaryStep.tools;
  } else if (!selectedStep && agentSteps.length > 1) {
    policy = unionStepToolPolicies(agentSteps.map((step) => step.tools));
  }
  if (automation.chat?.tools) {
    policy = mergeToolPolicies(policy, automation.chat.tools);
  }

  const stepContextFiles = primaryStep
    ? (primaryStep.contextFiles ?? [])
    : (!selectedStep ? agentSteps.flatMap((step) => step.contextFiles ?? []) : []);
  const stepSkills = primaryStep
    ? (primaryStep.skills ?? [])
    : (!selectedStep ? agentSteps.flatMap((step) => step.skills ?? []) : []);

  const contextFiles = [...new Set([
    ...(automation.contextFiles ?? []),
    ...stepContextFiles,
    ...(automation.chat?.contextFiles ?? []),
  ])];
  const skills = [...new Set([
    ...(automation.skills ?? []),
    ...stepSkills,
    ...(automation.chat?.skills ?? []),
  ])];

  const contextModule = (automation.chat?.contextModule ?? primaryStep?.contextModule ?? automation.contextModule)
    ?.replace(/^\.\//, "");

  const explicitInheritInstructions =
    automation.chat?.inheritInstructions
    ?? primaryStep?.inheritInstructions
    ?? automation.inheritInstructions;
  const explicitInheritSkills =
    automation.chat?.inheritSkills
    ?? primaryStep?.inheritSkills
    ?? automation.inheritSkills;

  return {
    definition: {
      id: automation.id,
      name: automation.name,
      description: automation.description,
      prompt: promptParts.length > 0 ? promptParts.join("\n\n") : undefined,
      contextFiles: contextFiles.length > 0 ? [...new Set(contextFiles)] : undefined,
      contextModule,
      skills: skills.length > 0 ? [...new Set(skills)] : undefined,
      customTools: automation.customTools,
      tools: policy,
      model: automation.chat?.model ?? primaryStep?.model ?? automation.model,
      inheritInstructions: explicitInheritInstructions ?? true,
      inheritSkills: explicitInheritSkills ?? true,
      files,
      staticContextSections: [],
      skillBundles: [],
    },
    packageFiles: files,
    nestedAgentRef: primaryStep?.agent ?? automation.agent,
    explicitInheritInstructions,
    explicitInheritSkills,
  };
}
