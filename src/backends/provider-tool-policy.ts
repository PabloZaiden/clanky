/**
 * Shared workspace MCP and secret-tool filtering for native harness adapters.
 */

import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { permitsTool, referencedTools, type AutomationToolPolicy } from "@/shared/automation-workflow";
import type { HarnessMcpProxyEndpoint } from "@/shared/workspace-mcp";
import { HarnessError } from "./harness-errors";

export interface ScopedWorkspaceMcpServer {
  endpoint: HarnessMcpProxyEndpoint;
  tools: "*" | string[];
}

export function permitsSecretTool(
  secretFilesEnabled: boolean,
  toolName: string,
  scoped?: AutomationProviderTools,
): boolean {
  return secretFilesEnabled && (!scoped || permitsTool(scoped.policy, `clanky:${toolName}`));
}

export function validateWorkspaceMcpReferences(
  scoped: AutomationProviderTools,
  mcpServers: readonly HarnessMcpProxyEndpoint[],
): void {
  const { policy, mcp } = scoped;
  for (const id of referencedTools(policy)) {
    if (!id.startsWith("mcp:")) continue;
    const [, serverKey, toolName] = id.split(":");
    const matches = mcpServers.filter((endpoint) => endpoint.serverKey === serverKey);
    if (
      matches.length !== 1
      || !mcp.find((server) => server.serverId === matches[0]!.serverId)?.tools.includes(toolName!)
    ) {
      throw new HarnessError("harness_unsupported_feature", `Verify the workspace MCP server before using ${id}.`);
    }
  }
}

export function selectWorkspaceMcpServers(
  mcpServers: readonly HarnessMcpProxyEndpoint[],
  scoped?: AutomationProviderTools,
): ScopedWorkspaceMcpServer[] {
  return mcpServers.flatMap<ScopedWorkspaceMcpServer>((endpoint) => {
    const prefix = `mcp:${endpoint.serverKey}:`;
    const policy = scoped?.policy;
    if (!policy || (!policy.allow && !policy.deny?.some((id) => id.startsWith(prefix)))) {
      return [{ endpoint, tools: "*" }];
    }
    const verified = scoped.mcp.find((server) => server.serverId === endpoint.serverId);
    const tools = verified?.tools.filter((name) => name !== "*" && permitsTool(policy, prefix + name));
    return tools?.length ? [{ endpoint, tools }] : [];
  });
}

export function allowedNativeToolNames(policy: AutomationToolPolicy): string[] {
  return (policy.allow ?? [])
    .filter((id) => id.startsWith("native:") && permitsTool(policy, id))
    .map((id) => id.slice("native:".length));
}

export function deniedNativeToolNames(policy: AutomationToolPolicy): string[] {
  return (policy.deny ?? [])
    .filter((id) => id.startsWith("native:"))
    .map((id) => id.slice("native:".length));
}

export function requiredPolicyTools(policy: AutomationToolPolicy, prefix: "native:" | "mcp:"): string[] {
  return (policy.allow ?? policy.add ?? []).filter((id) => id.startsWith(prefix) && permitsTool(policy, id));
}
