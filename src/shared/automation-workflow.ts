import type { ModelConfig } from "./model";
import type { AutomationSchedule } from "./automation";
import type { ExecutionHostBinding } from "./execution-host";

export type AutomationValue = null | boolean | number | string | AutomationValue[] | { [key: string]: AutomationValue };
export type AutomationObject = Record<string, AutomationValue>;

export interface AutomationSource {
  kind: "git" | "folder" | "chat" | "branch";
  repository: string;
  folder: string;
  revision: string;
  executionTargetRevision: number;
  chatId?: string;
  chatName?: string;
  ref?: string;
  commit?: string;
  dependencies?: Array<{ repository: string; ref: string; commit: string }>;
}

export function isManualSource(source: AutomationSource) {
  return source.kind === "chat" || source.kind === "branch";
}

export interface AutomationToolPolicy {
  add?: string[];
  allow?: string[];
  deny?: string[];
}

export interface AutomationTool {
  description: string;
  module: string;
  input: AutomationObject;
  output: AutomationObject;
}

export function referencedTools(policy: AutomationToolPolicy): string[] {
  return [...new Set([...(policy.allow ?? policy.add ?? []), ...(policy.deny ?? [])])];
}

export function permitsTool(policy: AutomationToolPolicy, id: string): boolean {
  const included = policy.allow?.includes(id) ?? (!id.startsWith("custom:") || !!policy.add?.includes(id));
  return included && !policy.deny?.includes(id);
}

export interface AutomationChatOverlay {
  prompt?: string;
  promptFile?: string;
  contextFiles?: string[];
  contextModule?: string;
  skills?: string[];
  tools?: AutomationToolPolicy;
  model?: ModelConfig;
  inheritInstructions?: boolean;
  inheritSkills?: boolean;
}

export interface AutomationStep {
  id: string;
  name: string;
  kind: "code" | "agent";
  module?: string;
  agent?: string;
  prompt?: string;
  contextFiles?: string[];
  contextModule?: string;
  skills?: string[];
  inheritInstructions?: boolean;
  inheritSkills?: boolean;
  tools?: AutomationToolPolicy;
  model?: ModelConfig;
  dependsOn: string[];
  in?: Record<string, string>;
  each?: { from: string; key: string };
  input?: AutomationObject;
  output?: AutomationObject;
  fingerprint: string;
}

export interface AutomationDefinition {
  id: string;
  name: string;
  description?: string;
  repositories?: string[];
  agent?: string;
  contextFiles?: string[];
  contextModule?: string;
  skills?: string[];
  inheritInstructions?: boolean;
  inheritSkills?: boolean;
  chat?: AutomationChatOverlay;
  customTools?: Record<string, AutomationTool>;
  model?: ModelConfig;
  input?: AutomationObject;
  schedule?: Omit<AutomationSchedule, "nextRunAt"> & { inputs?: AutomationObject };
  steps: AutomationStep[];
}

export interface AutomationStepRun {
  key: string;
  stepId: string;
  name: string;
  status: "waiting" | "running" | "completed" | "failed" | "skipped" | "interrupted" | "unconfirmed" | "reused";
  startedAt?: string;
  completedAt?: string;
  input?: AutomationObject;
  output?: AutomationValue;
  submitted?: AutomationObject;
  chatId?: string;
  error?: string;
  reusedFrom?: string;
}

export interface AutomationRunArtifactLocation {
  directory: string;
  workspaceDirectory: string;
  executionHost: ExecutionHostBinding;
}

export interface AutomationTrace {
  inputs: AutomationObject;
  steps: AutomationStepRun[];
  previousRunId?: string;
  requestKey?: string;
  requestDigest?: string;
  stopping?: boolean;
  artifactLocation?: AutomationRunArtifactLocation;
}

export interface AutomationRestart {
  runId: string;
  step: string;
  reuseChanged?: string[];
}

export interface AutomationPlan {
  revision: string;
  execute: string[];
  reuse: string[];
  changed: string[];
  unavailable: string[];
  token: string;
}
