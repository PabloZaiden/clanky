/**
 * Wire protocol types and durable ownership-binding persistence for Grok Build
 * (`@xai-official/grok` ACP + `_x.ai/*` extensions over stdio).
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HarnessConversationBinding } from "@/shared/harness-control";

export const GROK_ACP_PROTOCOL_VERSION = 1;

export interface GrokReasoningEffortOptionWire {
  id?: string;
  value?: string;
  label?: string;
  description?: string;
  default?: boolean;
}

export interface GrokModelMetaWire {
  totalContextTokens?: number;
  contextWindow?: number;
  contextWindows?: number[];
  maxOutputTokens?: number;
  supportsReasoningEffort?: boolean;
  reasoningEffort?: string;
  defaultReasoningEffort?: string;
  reasoningEfforts?: Array<string | GrokReasoningEffortOptionWire>;
  [key: string]: unknown;
}

export interface GrokModelInfoWire {
  modelId: string;
  name?: string;
  description?: string;
  reasoningEfforts?: Array<string | GrokReasoningEffortOptionWire>;
  defaultReasoningEffort?: string;
  contextWindow?: number;
  contextWindows?: number[];
  maxOutputTokens?: number;
  _meta?: GrokModelMetaWire;
}

export interface GrokModelStateWire {
  currentModelId?: string;
  availableModels?: GrokModelInfoWire[];
}

export interface GrokAuthMethodWire {
  id: string;
  name?: string;
  description?: string;
}

export interface GrokInitializeResult {
  protocolVersion?: number;
  agentInfo?: { name?: string; version?: string; title?: string };
  agentCapabilities?: Record<string, unknown>;
  authMethods?: GrokAuthMethodWire[];
  _meta?: {
    modelState?: GrokModelStateWire;
    [key: string]: unknown;
  };
}

export interface GrokAuthInfoResponse {
  authenticated?: boolean;
  method?: string;
  methodId?: string;
  authType?: string;
  email?: string;
  userEmail?: string;
  teamId?: string;
  teamName?: string;
  account?: string;
  apiKeyConfigured?: boolean;
  subscriptionTier?: string;
  subscription_tier?: string;
  [key: string]: unknown;
}

export interface GrokBillingPeriodWire {
  type?: string;
  start?: string;
  end?: string;
}

export interface GrokBillingAmountWire {
  val?: number | string;
  currency?: string;
}

export interface GrokBillingConfigWire {
  creditUsagePercent?: number;
  currentPeriod?: GrokBillingPeriodWire;
  prepaidBalance?: GrokBillingAmountWire | null;
  monthlyLimit?: number;
  used?: number;
  [key: string]: unknown;
}

export interface GrokBillingResponse {
  subscription_tier?: string;
  subscriptionTier?: string;
  billing_type?: string;
  billingType?: string;
  config?: GrokBillingConfigWire | null;
  creditUsagePercent?: number;
  currentPeriod?: GrokBillingPeriodWire;
  prepaidBalance?: GrokBillingAmountWire | null;
  [key: string]: unknown;
}

export interface GrokConfigOptionValueWire {
  value: string;
  name?: string;
  description?: string;
}

export interface GrokConfigOptionWire {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: GrokConfigOptionValueWire[];
}

export interface GrokMcpHttpHeaderWire {
  name: string;
  value: string;
}

export interface GrokMcpEnvVarWire {
  name: string;
  value: string;
}

export type GrokMcpServerWire =
  | {
      type: "http";
      name: string;
      url: string;
      headers: GrokMcpHttpHeaderWire[];
    }
  | {
      name: string;
      command: string;
      args: string[];
      env: GrokMcpEnvVarWire[];
    };

export interface GrokSessionNewResult {
  sessionId: string;
  configOptions?: GrokConfigOptionWire[];
  models?: GrokModelStateWire;
  _meta?: Record<string, unknown>;
}

export interface GrokSessionLoadResult {
  sessionId?: string;
  configOptions?: GrokConfigOptionWire[];
  models?: GrokModelStateWire;
  _meta?: Record<string, unknown>;
}

export interface GrokContentBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface GrokPromptResult {
  stopReason?: string;
  _meta?: Record<string, unknown>;
}

export interface GrokUsageCountersWire {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  modelCalls?: number;
  costUsdTicks?: number;
  modelUsage?: Record<string, GrokUsageCountersWire>;
}

export interface GrokSessionStateSummaryWire {
  info?: { id?: string; cwd?: string };
  session_summary?: string;
  created_at?: string;
  updated_at?: string;
  current_model_id?: string;
  [key: string]: unknown;
}

export interface GrokSessionStateResponse {
  sessionId?: string;
  parentSessionId?: string;
  cwd?: string;
  title?: string;
  model?: string;
  currentModelId?: string;
  reasoningEffort?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  summary?: GrokSessionStateSummaryWire;
  usage?: {
    session?: GrokUsageCountersWire;
    turns?: Array<GrokUsageCountersWire & { turnId?: string }>;
  };
  [key: string]: unknown;
}

export interface GrokSessionUpdateEnvelope {
  sessionId?: string;
  update?: Record<string, unknown>;
  timestamp?: string;
  seq?: number;
  sequence?: number;
  id?: string;
  eventId?: string;
  [key: string]: unknown;
}

export interface GrokSessionUpdatesResponse {
  sessionId?: string;
  updates?: Array<Record<string, unknown>>;
  nextCursor?: string | null;
  hasMore?: boolean;
}

export interface GrokSessionListEntry {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
  createdAt?: string;
  parentSessionId?: string;
  subagentType?: string;
  _meta?: Record<string, unknown>;
}

export interface GrokSessionListResponse {
  sessions?: GrokSessionListEntry[];
  nextCursor?: string | null;
}

export interface GrokSubagentInfoWire {
  sessionId?: string;
  id?: string;
  agentId?: string;
  parentSessionId?: string;
  subagentType?: string;
  description?: string;
  status?: string;
  model?: string;
  toolCallId?: string;
  spawningToolCallId?: string;
}

export interface GrokRunningSubagentsResponse {
  subagents?: GrokSubagentInfoWire[];
  running?: GrokSubagentInfoWire[];
}

export interface GrokNotification {
  method: string;
  params: unknown;
}

export function resolveGrokHome(env?: NodeJS.ProcessEnv): string {
  const configured = env?.["GROK_HOME"] ?? process.env["GROK_HOME"];
  if (configured && configured.trim().length > 0) return configured.trim();
  const home = env?.["HOME"] ?? process.env["HOME"] ?? homedir();
  return join(home, ".grok");
}

export function grokBindingPath(sessionId: string, env?: NodeJS.ProcessEnv): string {
  const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(resolveGrokHome(env), "clanky-bindings", `${safeId}.json`);
}

export async function readGrokBindingRaw(
  sessionId: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    return await readFile(grokBindingPath(sessionId, env), "utf8");
  } catch {
    return undefined;
  }
}

export async function writeGrokBinding(
  binding: HarnessConversationBinding,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const target = grokBindingPath(binding.nativeId, env);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(binding), { mode: 0o600 });
  await rename(temp, target);
}

export interface PersistedGrokDescendant {
  id: string;
  parentId?: string;
  description?: string;
}

export function grokDescendantsPath(sessionId: string, env?: NodeJS.ProcessEnv): string {
  const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(resolveGrokHome(env), "clanky-bindings", `${safeId}.descendants.json`);
}

export async function readGrokDescendants(
  sessionId: string,
  env?: NodeJS.ProcessEnv,
): Promise<PersistedGrokDescendant[]> {
  try {
    const raw = await readFile(grokDescendantsPath(sessionId, env), "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const results: PersistedGrokDescendant[] = [];
    for (const item of parsed) {
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>)["id"] === "string") {
        const record = item as Record<string, unknown>;
        const id = String(record["id"]).trim();
        if (!id) continue;
        results.push({
          id,
          ...(typeof record["parentId"] === "string" && record["parentId"].trim()
            ? { parentId: record["parentId"].trim() }
            : {}),
          ...(typeof record["description"] === "string" && record["description"].trim()
            ? { description: record["description"].trim() }
            : {}),
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

export async function writeGrokDescendants(
  sessionId: string,
  descendants: readonly PersistedGrokDescendant[],
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const target = grokDescendantsPath(sessionId, env);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(descendants), { mode: 0o600 });
  await rename(temp, target);
}

export async function deleteGrokBinding(
  sessionId: string,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    await unlink(grokBindingPath(sessionId, env));
  } catch {
    // Ignore missing binding file during teardown/delete.
  }
  try {
    await unlink(grokDescendantsPath(sessionId, env));
  } catch {
    // Ignore missing descendants file during teardown/delete.
  }
}

export async function isGrokSessionOwnedByClanky(
  sessionId: string,
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  return (await readGrokBindingRaw(sessionId, env)) !== undefined;
}
