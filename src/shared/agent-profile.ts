/**
 * Shared types for reusable agent configurations across interactive chats and automations.
 */

import type { AutomationObject, AutomationTool, AutomationToolPolicy } from "./automation-workflow";
import type { ModelConfig } from "./model";

export interface AgentSkillBundle {
  name: string;
  files: Record<string, string>;
}

export interface AgentContextSection {
  label: string;
  content: string;
}

export interface ChatAgentConfigInput {
  /** Path to an agent config file (e.g. agent.json or automation.json) or directory on the execution host. */
  path?: string;
  /** Automation run ID whose agent config and analysis context should be inherited into this chat. */
  automationRunId?: string;
  /** Optional step key or step ID within automationRunId to focus context and step-specific config. */
  automationStep?: string;
}

export type ChatAgentProfileSourceKind = "agent" | "automation" | "automation_run";

/** Compact persisted summary stored on ChatConfig for UI, API, and control-tool inspection. */
export interface ChatAgentProfile {
  id?: string;
  name: string;
  description?: string;
  sourceKind: ChatAgentProfileSourceKind;
  sourcePath?: string;
  automationId?: string;
  automationRunId?: string;
  automationStep?: string;
  tools?: AutomationToolPolicy;
  customToolNames?: string[];
  skillNames?: string[];
  inheritInstructions: boolean;
  inheritSkills: boolean;
}

/** Full persisted runtime snapshot stored in chat_agent_bundles for durable turns and restarts. */
export interface ChatAgentBundle {
  prompt?: string;
  contextSections?: AgentContextSection[];
  tools?: AutomationToolPolicy;
  customTools?: Record<string, AutomationTool>;
  files?: Record<string, string>;
  skills?: AgentSkillBundle[];
  inheritInstructions: boolean;
  inheritSkills: boolean;
}

/** Normalized reusable agent definition loaded from an agent.json (or compatible manifest). */
export interface AgentConfigDefinition {
  id: string;
  name: string;
  description?: string;
  model?: ModelConfig;
  prompt?: string;
  tools?: AutomationToolPolicy;
  customTools?: Record<string, AutomationTool>;
  contextFiles?: string[];
  contextModule?: string;
  skills?: string[];
  inheritInstructions: boolean;
  inheritSkills: boolean;
  /** Source files relative to the package root needed to run customTools or contextModule. */
  files: Record<string, string>;
  /** Resolved static context sections from contextFiles. */
  staticContextSections: AgentContextSection[];
  /** Resolved skill bundles ready to stage for any harness provider. */
  skillBundles: AgentSkillBundle[];
}

export interface DiscoveredAgentConfig {
  id: string;
  name: string;
  description?: string;
  path: string;
  kind: "agent" | "automation";
  repository?: string;
  model?: ModelConfig;
  skillNames: string[];
  customToolNames: string[];
  hasToolPolicy: boolean;
  inheritInstructions: boolean;
  inheritSkills: boolean;
  issue?: string;
}

export type AgentSkillInventory = {
  inheritBase: boolean;
  bundles: AgentSkillBundle[];
};

export type AgentContextModuleInput = AutomationObject;
