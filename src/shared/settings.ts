/**
 * Server settings types for Clanky.
 * Defines workspace settings for agent and deterministic execution channels.
 */

import type { ExecutionHostDescriptor, ExecutionHostRef } from "./execution-host";
import { HARNESS_ADAPTER_IDS, type HarnessAdapter } from "./harness-events";
export { HARNESS_ADAPTER_IDS, type HarnessAdapter } from "./harness-events";
const NATIVE_HARNESS_PROVIDERS = { copilot: "copilot", codex: "codex", opencode2: "opencode", claude: "claude", grok: "grok" } as const;

export const AGENT_PROVIDER_IDS = ["opencode", "copilot", "codex", "claude", "grok"] as const;

export type AgentProvider = typeof AGENT_PROVIDER_IDS[number];
export type AgentTransport = "stdio";
export const DEFAULT_SERVER_AGENT_PROVIDER: AgentProvider = "opencode";
export const DEFAULT_EXECUTION_AGENT_PROVIDER: AgentProvider = "copilot";

export function isAgentProvider(value: unknown): value is AgentProvider {
  return typeof value === "string"
    && AGENT_PROVIDER_IDS.includes(value as AgentProvider);
}

export interface AgentSettings {
  adapter: HarnessAdapter;
  provider: AgentProvider;
}

export type RuntimeAgentSettings = AgentSettings & {
  transport: AgentTransport;
};

export function getHarnessAdapterForProvider(provider: AgentProvider): HarnessAdapter {
  return provider === "opencode" ? "opencode2" : provider;
}

export function createAgentSettings(adapter: HarnessAdapter): AgentSettings {
  return { adapter, provider: NATIVE_HARNESS_PROVIDERS[adapter] };
}

export function isAgentSettings(value: unknown): value is AgentSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const adapter = record["adapter"];
  return HARNESS_ADAPTER_IDS.includes(adapter as HarnessAdapter)
    && isAgentProvider(record["provider"])
    && NATIVE_HARNESS_PROVIDERS[adapter as HarnessAdapter] === record["provider"];
}

export interface ServerSettings {
  agent: AgentSettings;
  agents?: AgentSettings[];
}

export interface RuntimeServerSettings {
  agent: RuntimeAgentSettings;
}

export function getWorkspaceAgents(settings: Pick<ServerSettings, "agent" | "agents">): AgentSettings[] {
  const result: AgentSettings[] = [];
  const seen = new Set<HarnessAdapter>();
  const source = settings.agents && settings.agents.length > 0 ? settings.agents : [settings.agent];
  for (const entry of source) {
    if (seen.has(entry.adapter)) continue;
    seen.add(entry.adapter);
    result.push({ adapter: entry.adapter, provider: entry.provider });
  }
  if (!seen.has(settings.agent.adapter)) {
    result.unshift({ adapter: settings.agent.adapter, provider: settings.agent.provider });
  }
  return result;
}

export function hasWorkspaceAdapter(
  settings: Pick<ServerSettings, "agent" | "agents">,
  adapter: HarnessAdapter,
): boolean {
  return getWorkspaceAgents(settings).some((entry) => entry.adapter === adapter);
}

export function createServerSettingsForAdapter(adapter: HarnessAdapter): ServerSettings {
  return { agent: createAgentSettings(adapter) };
}

export function normalizeServerSettings(settings: ServerSettings): ServerSettings {
  const agents = getWorkspaceAgents(settings);
  const agent: AgentSettings = {
    adapter: settings.agent.adapter,
    provider: settings.agent.provider,
  };
  return agents.length > 1 ? { agent, agents } : { agent };
}

export function getDefaultServerSettings(): ServerSettings {
  return {
    agent: {
      adapter: "opencode2",
      provider: DEFAULT_SERVER_AGENT_PROVIDER,
    },
  };
}

export function getCreateWorkspaceDefaultServerSettings(): ServerSettings {
  return {
    agent: {
      adapter: "copilot",
      provider: DEFAULT_EXECUTION_AGENT_PROVIDER,
    },
  };
}

/** Parse persisted server settings in the current canonical shape. */
export function parseServerSettings(jsonString: string | null): ServerSettings {
  if (!jsonString) {
    throw new Error("Persisted server settings are missing");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch (error) {
    throw new Error("Persisted server settings contain invalid JSON", { cause: error });
  }

  if (!isServerSettings(parsed)) {
    throw new Error("Persisted server settings do not match the current shape");
  }
  return normalizeServerSettings(parsed);
}

function isServerSettings(value: unknown): value is ServerSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const agent = record["agent"];
  if (!isAgentSettings(agent)) {
    return false;
  }
  const agents = record["agents"];
  if (agents === undefined) {
    return true;
  }
  if (!Array.isArray(agents) || agents.length === 0) {
    return false;
  }
  const seen = new Set<HarnessAdapter>();
  for (const entry of agents) {
    if (!isAgentSettings(entry) || seen.has(entry.adapter)) {
      return false;
    }
    seen.add(entry.adapter);
  }
  return seen.has(agent.adapter);
}

export function areServerSettingsEqual(left: ServerSettings, right: ServerSettings): boolean {
  if (left.agent.adapter !== right.agent.adapter || left.agent.provider !== right.agent.provider) {
    return false;
  }
  const leftAgents = getWorkspaceAgents(left);
  const rightAgents = getWorkspaceAgents(right);
  if (leftAgents.length !== rightAgents.length) {
    return false;
  }
  return leftAgents.every((entry, index) => (
    entry.adapter === rightAgents[index]?.adapter && entry.provider === rightAgents[index]?.provider
  ));
}

/**
 * Human-readable server label for disambiguating workspace lists.
 */
export function getServerLabel(
  settings: ServerSettings,
  executionHost?: Pick<ExecutionHostDescriptor, "name" | "ref"> | null,
): string {
  const hostLabel = executionHost?.name.trim()
    || (executionHost?.ref.kind === "local" ? "local" : "execution host");
  const agents = getWorkspaceAgents(settings);
  const providerLabel = agents.map((entry) => entry.provider).join(", ");
  return `${providerLabel} on ${hostLabel}`;
}

/**
 * Unified workspace connection status.
 * Deterministic execution checks are derived from the selected transport.
 */
export interface ConnectionStatus {
  /** Whether workspace connection is healthy */
  connected: boolean;
  provider: AgentProvider;
  adapter: HarnessAdapter;
  transport: ExecutionHostRef["kind"];
  /** Provider capability list */
  capabilities: string[];
  /** Connected server URL, when applicable */
  serverUrl?: string;
  directoryExists?: boolean;
  isGitRepo?: boolean;
  /** Error message if connection check failed */
  error?: string;
  /** Derived availability of the workspace execution host. */
  executionAvailability?: "local" | "remote-connected" | "remote-unavailable" | "unsupported";
}
