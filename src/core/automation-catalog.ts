import { createLogger } from "@pablozaiden/webapp/server";
import type { Automation, AutomationConfig } from "@/shared/automation";
import { resolveChatAdapter } from "@/shared/chat";
import type { Workspace } from "@/shared/workspace";
import type { AutomationContext, AutomationPackage } from "@/contracts/schemas/automation";
import { isManualSource } from "@/shared/automation-workflow";
import type { ModelConfig } from "@/shared/model";
import { createTimestamp } from "@/shared/events";
import { captureWorkspaceExecutionContext, runWithWorkspaceExecutionContext } from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "../persistence/database";
import { getWorkspace } from "../persistence/workspaces";
import {
  getAutomationEnabled, listAutomationsByWorkspace, loadAutomation, saveAutomation, setAutomationEnabled,
} from "../persistence/automations";
import { automationDigest, automationInputs, compileAutomation } from "./automation-definition";
import { backendManager } from "./backend";
import { checkAutomationModules } from "./deterministic-automation-runner";
import { calculateNextRunAt } from "./automation-schedule";
import { type AutomationSourceListing, readAutomationSources } from "./automation-sources";
import { chatManager } from "./chat-manager";
import { automationEventEmitter } from "./event-emitter";

const log = createLogger("automation-catalog");
const scans = new Map<string, { pending: boolean; issues: Map<string, string[]> }>();
const verified = new Map<string, string>();
interface VerifiedGitSource {
  workspaceId: string;
  executionTargetRevision: number;
  directory: string;
  ref: string;
  commit: string;
  allowWorktrees: boolean;
  adapter: string;
  provider: string;
  automations: Array<{ id: string; revision: string }>;
}
const verifiedGitSources = new Map<string, VerifiedGitSource>();

function gitSourceKey(workspaceId: string, repository: string) {
  return `${workspaceId}\0${repository}`;
}

function clearVerifiedGitSources(workspaceId: string) {
  for (const [key, entry] of verifiedGitSources) {
    if (entry.workspaceId === workspaceId) verifiedGitSources.delete(key);
  }
}

function isUnchangedVerifiedGitSource(
  workspace: Workspace,
  source: { repository: string; directory: string; ref: string; commit: string },
) {
  const entry = verifiedGitSources.get(gitSourceKey(workspace.id, source.repository));
  if (!entry) return false;
  if (
    entry.executionTargetRevision !== workspace.executionTargetRevision
    || entry.directory !== source.directory
    || entry.ref !== source.ref
    || entry.commit !== source.commit
    || entry.allowWorktrees !== (workspace.allowWorktrees !== false)
    || entry.adapter !== workspace.serverSettings.agent.adapter
    || entry.provider !== workspace.serverSettings.agent.provider
  ) {
    return false;
  }
  return entry.automations.every(({ id, revision }) => verified.get(id) === revision);
}

export function sourceVerified(config: AutomationConfig) {
  return verified.get(config.id) === config.source.revision;
}

function notify(workspaceId: string) {
  automationEventEmitter.emit({ type: "automation.sources", workspaceId, timestamp: createTimestamp() });
}

function compile(
  workspace: Workspace, listing: AutomationSourceListing, pkg: AutomationSourceListing["packages"][number],
  model?: ModelConfig,
) {
  if (pkg.issue) throw new Error(pkg.issue);
  const definition = compileAutomation(pkg.files);
  const { kind, repository, ref, commit, chatId } = listing;
  if (definition.repositories?.length && workspace.workspaceType !== "multi-git") {
    throw new Error("Repository dependencies require a multi-repository workspace.");
  }
  const hash = automationDigest([workspace.id, repository, definition.id]);
  const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  const revision = automationDigest([workspace.executionTargetRevision, commit, pkg.files]);
  const now = createTimestamp();
  const { schedule } = definition;
  let scheduleIssue: string | undefined;
  if (schedule) {
    try {
      automationInputs(definition.input, schedule.inputs ?? {});
    } catch (error) {
      scheduleIssue = `Schedule: ${String(error)}`;
    }
  }
  const git = kind === "git" || kind === "branch";
  const multi = workspace.workspaceType === "multi-git" && git;
  const config: AutomationConfig = {
    id, definition, name: definition.name, workspaceId: workspace.id,
    directory: multi ? workspace.directory : listing.directory,
    source: { kind, repository, folder: pkg.folder, revision, chatId, chatName: listing.chatName, ref, commit, executionTargetRevision: workspace.executionTargetRevision },
    model: definition.model ?? model ?? { providerID: workspace.serverSettings.agent.provider, modelID: "default", variant: "" },
    useWorktree: git && workspace.allowWorktrees !== false,
    baseBranch: multi ? undefined : commit,
    repositoryBases: multi && ref ? [{ repository, ref }] : undefined,
    schedule: schedule && { ...schedule, nextRunAt: calculateNextRunAt(schedule) },
    mode: "automation", paused: false, enabled: false,
    createdAt: now, updatedAt: now,
  };
  return { config, files: pkg.files, scheduleIssue };
}

async function bindDependencies(config: AutomationConfig, source: AutomationSourceListing) {
  const names = config.definition.repositories?.filter(name => name !== source.repository);
  if (!names?.length) return;
  const revisions = await Promise.all(names.map(name => source.dependency?.(name)));
  const dependencies = revisions.flatMap(item => item?.commit && item.ref && !item.issue
    ? [{ repository: item.repository, ref: item.ref, commit: item.commit }] : []);
  const missing = names.filter(name => !dependencies.some(item => item.repository === name));
  if (missing.length) {
    config.issue = `Repository unavailable: ${missing.join(", ")}`;
    return;
  }
  config.repositoryBases = [...config.repositoryBases ?? [], ...dependencies.map(({ repository, ref }) => ({ repository, ref }))];
  config.source.dependencies = dependencies;
  config.source.revision = automationDigest([config.source.revision, dependencies]);
}

async function readContext(workspace: Workspace, request: AutomationContext, mode: "list" | "verify") {
  const chat = "chatId" in request ? await chatManager.getChatSummary(request.chatId) : undefined;
  if ("chatId" in request && (!chat || chat.config.workspaceId !== workspace.id || chat.config.deletedAt || chat.config.scope !== "workspace")) {
    throw new DomainError("automation_source_unavailable", "Select a chat in this workspace.");
  }
  const listings: AutomationSourceListing[] = [];
  const executionAdapter = workspace.serverSettings.agent.adapter;
  const chatModel = chat && resolveChatAdapter(chat, workspace) === executionAdapter
    ? chat.config.model
    : undefined;
  const model = chatModel ?? (await chatManager.getMostRecentWorkspaceChatModel(workspace.id, {
    adapter: executionAdapter,
    includeLegacyDefault: true,
  }))?.model;
  await readAutomationSources(workspace, async listing => { listings.push(listing); },
    "branch" in request ? request : { chat: chat! }, { mode });
  async function build(listing: AutomationSourceListing, pkg: AutomationSourceListing["packages"][number]) {
    const result = compile(workspace, listing, pkg, model);
    if (chat) {
      for (const name of result.config.definition.repositories ?? []) {
        if (!listings.some(item => item.repository === name && !item.issue)) {
          throw new Error(`Repository unavailable in this chat: ${name}`);
        }
      }
      result.config.isPrivate = chat.config.isPrivate;
    } else {
      await bindDependencies(result.config, listing);
    }
    return result;
  }
  return { listings, build };
}

export async function listContextAutomations(workspace: Workspace, request: AutomationContext) {
  const [{ listings, build }, existing] = await Promise.all([
    readContext(workspace, request, "list"), listAutomationsByWorkspace(workspace.id, true),
  ]);
  const known = new Map(existing.map(item => [item.config.id, item]));
  const issues: string[] = [];
  const automations: Automation[] = [];
  const sources = listings.filter(source => !request.repository || source.repository === request.repository);
  if (!sources.length) throw new DomainError("automation_source_unavailable", "The selected repository is unavailable.");
  await Promise.all(sources.map(async listing => {
    if (listing.issue) {
      issues.push(listing.issue);
      return;
    }
    await Promise.all(listing.packages.map(async pkg => {
      try {
        const { config, scheduleIssue } = await build(listing, pkg);
        if (scheduleIssue) issues.push(`${pkg.folder}: ${scheduleIssue}`);
        if (known.get(config.id)?.config.isPrivate) config.isPrivate = true;
        automations.push({ config, state: { id: config.id, status: config.issue ? "error" : "paused" } });
      } catch (error) {
        issues.push(`${pkg.folder}: ${String(error)}`);
      }
    }));
  }));
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const { config } of automations) {
    if (ids.has(config.id)) {
      duplicates.add(config.id);
      issues.push(`Duplicate automation ID: ${config.definition.id}`);
    }
    ids.add(config.id);
  }
  return { automations: automations.filter(item => !duplicates.has(item.config.id)), issues };
}

export async function contextPackage(workspace: Workspace, request: AutomationPackage) {
  const { listings, build } = await readContext(workspace, request, "verify");
  const listing = request.repository === undefined && listings.length === 1 ? listings[0]
    : listings.find(source => source.repository === request.repository);
  if (!listing || listing.issue) throw new DomainError("automation_source_unavailable", listing?.issue ?? "Select a repository.");
  const pkg = listing.packages.find(entry => entry.folder === request.folder);
  if (!pkg) throw new DomainError("automation_source_unavailable", `No automation.json in ${request.folder}.`);
  try {
    const result = await build(listing, pkg);
    if (result.config.issue) throw new Error(result.config.issue);
    if (request.expectedRevision && request.expectedRevision !== result.config.source.revision) {
      throw new Error("The files changed. Refresh the automations and review the inputs.");
    }
    return result;
  } catch (error) {
    throw new DomainError("automation_invalid", String(error));
  }
}

export async function validatePackage(workspace: Workspace, request: AutomationPackage, signal: AbortSignal) {
  const { config, files, scheduleIssue } = await contextPackage(workspace, request);
  if (config.definition.customTools || config.definition.steps.some(step => step.kind === "code")) {
    const executor = await backendManager.getCommandExecutorAsync(workspace.id, config.directory);
    try {
      await checkAutomationModules(executor, files, signal);
    } catch (error) {
      throw new DomainError("automation_invalid", error instanceof Error ? error.message : String(error));
    }
  }
  return { ...config, scheduleIssue };
}

function activate(automation: Automation, enabled: boolean) {
  const { config, state } = automation;
  config.enabled = enabled && !!config.schedule && !config.paused && !config.retired && !config.issue;
  state.nextRunAt = config.enabled ? config.schedule?.nextRunAt : undefined;
  state.status = state.activeRunId ? "running" : config.issue ? "error" : config.enabled ? "enabled" : "paused";
}

async function applySource(workspace: Workspace, source: AutomationSourceListing) {
  const issues: string[] = [];
  const invalid = new Map<string, string>();
  const duplicates = new Set<string>();
  const packages = new Map<string, ReturnType<typeof compile>>();
  const recent = source.packages.length
    ? await chatManager.getMostRecentWorkspaceChatModel(workspace.id, {
      adapter: workspace.serverSettings.agent.adapter,
      includeLegacyDefault: true,
    })
    : null;
  for (const pkg of source.packages) {
    try {
      const entry = compile(workspace, source, pkg, recent?.model);
      const { id, definition } = entry.config;
      if (packages.has(id)) {
        duplicates.add(id);
        issues.push(`Duplicate automation ID: ${definition.id}`);
      }
      if (entry.scheduleIssue) issues.push(`${pkg.folder}: ${entry.scheduleIssue}`);
      packages.set(id, entry);
    } catch (error) {
      invalid.set(pkg.folder, String(error));
      issues.push(`${pkg.folder}: ${String(error)}`);
    }
  }
  if (source.issue) issues.push(source.issue);
  const existing = (await listAutomationsByWorkspace(workspace.id)).filter(({ config }) =>
    config.source.repository === source.repository);
  const ids = new Set([...packages.keys(), ...existing.map(a => a.config.id)]);
  let staleTarget = false;
  let hasDependencies = false;
  let hasDefaultModel = false;
  await Promise.all([...ids].map(async id => {
    const candidate = packages.get(id)?.config;
    if (candidate && !duplicates.has(id) && candidate.definition.repositories?.length) {
      hasDependencies = true;
      await bindDependencies(candidate, source);
      if (candidate.issue) issues.push(`${candidate.name}: ${candidate.issue}`);
    }
    const updated = await getSqlConnection().transaction(async tx => {
      const current = await getWorkspace(workspace.id, tx);
      if (!current || current.executionTargetRevision !== workspace.executionTargetRevision) {
        staleTarget = true;
        return;
      }
      const old = await loadAutomation(id, tx);
      const entry = duplicates.has(id) ? undefined : packages.get(id);
      if (!entry && !old) return;
      const config = entry?.config ?? { ...old!.config };
      const issue = source.issue ?? entry?.config.issue ?? (duplicates.has(id) ? "Duplicate automation ID" : invalid.get(config.source.folder));
      config.issue = issue;
      config.retired = !entry && !issue;
      config.paused = old?.config.paused ?? false;
      config.isPrivate = old?.config.isPrivate;
      config.createdAt = old?.config.createdAt ?? config.createdAt;
      if (entry?.scheduleIssue) config.schedule = undefined;
      if (old && !isManualSource(old.config.source) && !config.definition.model && old.config.model.modelID !== "default") {
        config.model = old.config.model;
      }
      if (entry && config.model.modelID === "default") hasDefaultModel = true;
      if (config.schedule && old?.config.schedule && old.config.enabled &&
          Bun.deepEquals(config.definition.schedule, old.config.definition.schedule)) {
        config.schedule.nextRunAt = old.config.schedule.nextRunAt;
      }
      const automation: Automation = { config, state: old ? { ...old.state } : { id, status: "paused" } };
      activate(automation, await getAutomationEnabled(workspace.id, tx));
      if (old && old.config.source.revision === config.source.revision && old.config.source.kind === config.source.kind
        && old.config.source.ref === config.source.ref
        && old.config.issue === config.issue && old.config.retired === config.retired && old.config.enabled === config.enabled
        && old.config.source.folder === config.source.folder && old.config.useWorktree === config.useWorktree
        && Bun.deepEquals(old.config.model, config.model)) return;
      config.updatedAt = createTimestamp();
      await saveAutomation(automation, tx, entry?.files);
      return automation;
    });
    const entry = packages.get(id);
    if (entry && !duplicates.has(id) && !source.issue && !entry.config.issue) verified.set(id, entry.config.source.revision);
    else verified.delete(id);
    if (updated) automationEventEmitter.emit({ type: "automation.updated", automationId: id, automation: updated, timestamp: createTimestamp() });
  }));
  const key = gitSourceKey(workspace.id, source.repository);
  if (
    source.kind === "git" && source.ref && source.commit
    && !source.issue && issues.length === 0 && !staleTarget && !hasDependencies && !hasDefaultModel
  ) {
    verifiedGitSources.set(key, {
      workspaceId: workspace.id,
      executionTargetRevision: workspace.executionTargetRevision,
      directory: source.directory,
      ref: source.ref,
      commit: source.commit,
      allowWorktrees: workspace.allowWorktrees !== false,
      adapter: workspace.serverSettings.agent.adapter,
      provider: workspace.serverSettings.agent.provider,
      automations: [...packages.entries()].map(([id, entry]) => ({ id, revision: entry.config.source.revision })),
    });
  } else {
    verifiedGitSources.delete(key);
  }
  return issues;
}

export function refreshSources(workspace: Workspace, explicit = false) {
  const { id } = workspace;
  const running = scans.get(id);
  if (running) {
    if (explicit) running.pending = true;
    return;
  }
  const execution = captureWorkspaceExecutionContext(id);
  const state = { pending: false, issues: new Map<string, string[]>() };
  scans.set(id, state);
  void runWithWorkspaceExecutionContext(execution, async () => {
    let changed = explicit;
    try {
      const seen = new Set<string>();
      await readAutomationSources(
        workspace,
        async source => {
          seen.add(source.repository);
          if (source.unchanged) {
            state.issues.set(source.repository, []);
            return;
          }
          changed = true;
          state.issues.set(source.repository, await applySource(workspace, source));
        },
        undefined,
        explicit ? undefined : { isUnchangedGitSource: source => isUnchangedVerifiedGitSource(workspace, source) },
      );
      const previous = await listAutomationsByWorkspace(id);
      const missing = new Set(previous.filter(a => !a.config.retired && !seen.has(a.config.source.repository))
        .map(a => a.config.source.repository));
      if (missing.size > 0) changed = true;
      await Promise.all([...missing].map(repository => applySource(workspace, {
        kind: "git", repository, directory: workspace.directory, packages: [],
      })));
    } catch (error) {
      changed = true;
      clearVerifiedGitSources(id);
      log.error("Failed to refresh automation sources", { workspaceId: id, error: String(error) });
      state.issues.set("", ["Could not verify the workspace source."]);
      const sources = new Set((await listAutomationsByWorkspace(id)).map(a => a.config.source.repository));
      await Promise.all([...sources].map(repository => applySource(workspace, {
        kind: "git", repository, directory: workspace.directory, packages: [], issue: "Source unavailable",
      })));
    } finally {
      const previousIssues = diagnostics.get(id) ?? [];
      const nextIssues = [...state.issues.values()].flat();
      diagnostics.set(id, nextIssues);
      scans.delete(id);
      if (changed || !Bun.deepEquals(previousIssues, nextIssues)) notify(id);
      if (state.pending) {
        const current = await getWorkspace(id);
        if (current) refreshSources(current, true);
      }
    }
  }).catch(error => log.error("Automation reconciliation failed", { workspaceId: id, error: String(error) }));
}

const diagnostics = new Map<string, string[]>();
export async function settings(workspace: Workspace, enabled?: boolean) {
  if (enabled !== undefined) {
    if (!enabled) clearVerifiedGitSources(workspace.id);
    const entries = await listAutomationsByWorkspace(workspace.id);
    await getSqlConnection().transaction(async tx => {
      await setAutomationEnabled(workspace.id, enabled, tx);
      for (const entry of entries) {
        const current = await loadAutomation(entry.config.id, tx);
        if (!current || current.config.retired) continue;
        if (enabled && current.config.schedule && !current.config.enabled) {
          current.config.schedule.nextRunAt = calculateNextRunAt(current.config.schedule);
        }
        activate(current, enabled);
        await saveAutomation(current, tx);
      }
    });
    notify(workspace.id);
    refreshSources(workspace, true);
  }
  return { enabled: await getAutomationEnabled(workspace.id), issues: diagnostics.get(workspace.id) ?? [], refreshing: scans.has(workspace.id) };
}

export async function updateAutomation(id: string, change: { paused?: boolean; isPrivate?: boolean }) {
  const result = await getSqlConnection().transaction(async tx => {
    const automation = await loadAutomation(id, tx);
    if (!automation || automation.config.retired) throw new DomainError("automation_not_found", "Automation not found");
    const { config } = automation;
    if (config.paused && change.paused === false && config.schedule) config.schedule.nextRunAt = calculateNextRunAt(config.schedule);
    Object.assign(config, change, { updatedAt: createTimestamp() });
    activate(automation, await getAutomationEnabled(config.workspaceId, tx));
    await saveAutomation(automation, tx);
    return automation;
  });
  notify(result.config.workspaceId);
  return result;
}
