import { useCallback, useState } from "react";
import { useLiveQuery, type WebAppRoute } from "@pablozaiden/webapp/web";
import { isManualSource } from "@/shared/automation-workflow";
import type { Automation, AutomationRun } from "@/shared";
import type { AutomationPlan, AutomationTrace } from "@/shared/automation-workflow";
import type { RunAutomationRequest } from "@/contracts/schemas";
import { apiRequest } from "../lib/api-client";

export function automationPath(id: string) {
  return `/api/automations/${encodeURIComponent(id)}`;
}

export function automationRunPath(id: string) {
  return `/api/automation-runs/${encodeURIComponent(id)}`;
}

function mutation<T>(path: string, method: string, action: string, signal: AbortSignal, body?: unknown) {
  return apiRequest<T>(path, {
    method, signal, action,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function sortAutomations(automations: Automation[]) {
  return [...automations].sort((left, right) => right.config.updatedAt.localeCompare(left.config.updatedAt));
}

function workspacePath(id: string) {
  return `/api/workspaces/${encodeURIComponent(id)}/automations`;
}

export function automationExecutionPath({ config }: Automation) {
  return isManualSource(config.source) ? workspacePath(config.workspaceId) : automationPath(config.id);
}

interface ContextAutomationSnapshot {
  key: string;
  automations: Automation[];
  issues: string[];
}

const MAX_CONTEXT_CACHE_ENTRIES = 24;
const contextCache = new Map<string, ContextAutomationSnapshot>();

function writeContextCache(entry: ContextAutomationSnapshot) {
  contextCache.delete(entry.key);
  contextCache.set(entry.key, entry);
  while (contextCache.size > MAX_CONTEXT_CACHE_ENTRIES) {
    const oldest = contextCache.keys().next().value;
    if (oldest === undefined) break;
    contextCache.delete(oldest);
  }
}

export function useAutomations(route: WebAppRoute) {
  const detail = route.view === "automation" || route.view === "automation-run";
  const { workspaceId, contextChatId: chatId, branch, repository } = route;
  const scoped = (detail || route.view === "automations") && Boolean(chatId || branch);
  const key = scoped ? JSON.stringify([workspaceId, chatId, branch, repository]) : undefined;
  const context = useLiveQuery({
    enabled: scoped,
    deps: [key],
    load: async signal => {
      if (!workspaceId || !key || Boolean(branch) === Boolean(chatId)) throw new Error("Choose a chat or a branch in this workspace.");
      const result = await mutation<{ automations: Automation[]; issues: string[] }>(
        `${workspacePath(workspaceId)}/context`, "POST", "Read automation files", signal, { chatId, branch, repository });
      const snapshot = { key, ...result };
      writeContextCache(snapshot);
      return snapshot;
    },
  });
  const cached = scoped && key ? contextCache.get(key) : undefined;
  const fresh = scoped && key === context.data?.key ? context.data : undefined;
  const current = fresh ?? (!context.error ? cached : undefined);
  const readStored = !scoped || route.view === "automation-run";
  const referencedId = detail && readStored ? route["automationId"] : undefined;
  const { data, loading, error, refresh, mutate } = useLiveQuery({
    load: async (signal) => sortAutomations(await apiRequest<Automation[]>("/api/automations?includeChatHistory=1", {
      signal, action: "Fetch automations",
    })),
    realtime: { resources: ["automations"] },
  });
  const lookup = referencedId && data && !data.some(({ config }) => config.id === referencedId) ? referencedId : undefined;
  const referenced = useLiveQuery({
    enabled: Boolean(lookup),
    deps: [lookup],
    load: async (signal) => lookup
      ? apiRequest<Automation>(automationPath(lookup), { signal, action: "Read automation" }) : undefined,
    realtime: { resources: ["automations"], ids: lookup ? [lookup] : undefined },
  });
  const extra = lookup && referenced.data?.config.id === lookup ? referenced.data : undefined;
  const updateAutomation = useCallback((id: string, change: "pause" | "resume" | { isPrivate: boolean }) => {
    return mutate((signal) => typeof change === "string"
      ? mutation<Automation>(`${automationPath(id)}/${change}`, "POST", `${change} automation`, signal, {})
      : mutation<Automation>(automationPath(id), "PATCH", "Update automation privacy", signal, change),
    (previous, updated) => sortAutomations([...(previous ?? []).filter((item) => item.config.id !== id), updated]));
  }, [mutate]);
  const purgeRuns = useCallback((id: string) => mutate((signal) =>
    mutation(`${automationPath(id)}/runs`, "DELETE", "Purge automation runs", signal, {})), [mutate]);
  const automations = data?.filter(item => !isManualSource(item.config.source) && !item.config.retired) ?? [];
  const stored = extra ?? (referencedId && data?.find(item => item.config.id === referencedId));
  const live = current?.automations ?? [];
  const historyOnly = scoped && stored && !live.some(item => item.config.id === referencedId);
  const catalog = extra ? [...(data ?? []), extra] : data ?? [];
  const routeItems = historyOnly ? [stored] : scoped ? live : detail ? catalog : automations;
  const loadingStored = (data === undefined && loading) || Boolean(lookup && !extra && !referenced.error);
  return {
    automations, routeItems, historyOnly: Boolean(historyOnly),
    scoped,
    issues: current?.issues ?? [],
    refreshContext: context.refresh,
    refreshingContext: Boolean(scoped && context.loading),
    hasHistoryRecord: !scoped || data?.some(item => item.config.id === route["automationId"]) || route.view === "automation-run",
    loading: (scoped && !current && context.loading) || (readStored && loadingStored),
    error: scoped ? context.error?.message ?? null : error?.message ?? (lookup && referenced.error?.message) ?? null,
    refresh, updateAutomation, purgeRuns,
  };
}

export type UseAutomationsResult = ReturnType<typeof useAutomations>;

const HISTORY_PAGE_SIZE = 50;

export function useAutomationHistory(automationId: string | undefined, stored = true) {
  const [page, setPage] = useState<{ automationId?: string; offset: number }>();
  const offset = page && page.automationId === automationId ? page.offset : 0;
  const history = useLiveQuery({
    enabled: Boolean(automationId && stored),
    deps: [automationId, offset, stored],
    load: async (signal) => {
      if (!automationId) return undefined;
      const runs = await apiRequest<AutomationRun[]>(`${automationPath(automationId)}/runs?limit=${HISTORY_PAGE_SIZE + 1}&offset=${offset}`, {
        signal, action: "Fetch automation runs",
      });
      return { automationId, offset, runs: runs.slice(0, HISTORY_PAGE_SIZE), more: runs.length > HISTORY_PAGE_SIZE };
    },
    realtime: { resources: ["automation-runs"], scopes: automationId ? [automationId] : undefined },
  });
  const deleteRun = (runId: string) => history.mutate((signal) =>
    mutation<{ success: boolean }>(automationRunPath(runId), "DELETE", "Delete automation run", signal),
  (previous, result) => previous && result.success
    ? { ...previous, runs: previous.runs.filter((run) => run.id !== runId) } : previous);
  const current = history.data?.automationId === automationId && history.data?.offset === offset ? history.data : undefined;
  return {
    automationId,
    runs: stored ? current?.runs : [],
    newer: offset > 0 ? () => setPage({ automationId, offset: offset - HISTORY_PAGE_SIZE }) : undefined,
    older: current?.more ? () => setPage({ automationId, offset: offset + HISTORY_PAGE_SIZE }) : undefined,
    error: history.error?.message,
    deleteRun,
  };
}

export type AutomationHistory = ReturnType<typeof useAutomationHistory>;

export function useAutomationTrace(runId: string, enabled: boolean) {
  return useLiveQuery({
    enabled,
    deps: [runId],
    load: (signal) => apiRequest<AutomationTrace & Pick<AutomationRun, "attachments">>(`${automationRunPath(runId)}/trace`, {
      signal, action: "Read automation steps",
    }),
    realtime: { resources: ["automation-runs"], ids: [runId] },
  });
}

export function interruptAutomation(runId: string, signal: AbortSignal) {
  return mutation<AutomationRun>(`${automationRunPath(runId)}/interrupt`, "POST", "Stop run", signal, {});
}

function submit<T>(automation: Automation, action: "plan" | "run", request: RunAutomationRequest, signal: AbortSignal) {
  const { source } = automation.config;
  const base = automationExecutionPath(automation);
  return mutation<T>(`${base}/${action}`, "POST", action === "run" ? "Start automation" : "Plan automation run", signal,
    isManualSource(source) ? {
      ...request, folder: source.folder, repository: source.repository || undefined, expectedRevision: source.revision,
      ...(source.kind === "chat" ? { chatId: source.chatId } : { branch: source.ref }),
    } : request);
}

export function planAutomation(automation: Automation, request: RunAutomationRequest, signal: AbortSignal) {
  return submit<AutomationPlan>(automation, "plan", request, signal);
}

export function runAutomation(automation: Automation, request: RunAutomationRequest, signal: AbortSignal) {
  return submit<AutomationRun>(automation, "run", request, signal);
}

export function refreshWorkspaceAutomations(workspaceId: string, signal: AbortSignal) {
  return mutation(`${workspacePath(workspaceId)}/refresh`, "POST", "Refresh automation sources", signal, {});
}

interface AutomationSettings {
  enabled: boolean;
  issues: string[];
  refreshing: boolean;
}

export function useAutomationSettings(workspaceId: string, canAdminister: boolean) {
  const base = workspacePath(workspaceId);
  const query = useLiveQuery({
    deps: [workspaceId, canAdminister],
    load: async (signal) => canAdminister
      ? apiRequest<AutomationSettings>(`${base}/settings`, { signal, action: "Read automation settings" })
      : undefined,
    realtime: { resources: ["automations"], scopes: [workspaceId] },
  });
  const { mutate, refresh: reload } = query;
  const setEnabled = useCallback((enabled: boolean) => mutate((signal) =>
    mutation<AutomationSettings>(`${base}/settings`, "PUT", "Update automation settings", signal, { enabled }),
  (_, result) => result), [base, mutate]);
  const refresh = useCallback(() => mutate((signal) =>
    refreshWorkspaceAutomations(workspaceId, signal)), [workspaceId, mutate]);
  return {
    settings: query.data,
    error: query.error,
    reload,
    setEnabled,
    refresh,
  };
}
