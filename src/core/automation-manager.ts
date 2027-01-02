import { createLogger } from "@pablozaiden/webapp/server";
import type { Automation, AutomationConfig, AutomationRun, AutomationStepRun } from "@/shared";
import { createTranscriptChangeSet, isAutomationRunActiveStatus } from "@/shared";
import { createTimestamp } from "@/shared/events";
import { isManualSource } from "@/shared/automation-workflow";
import type { RunAutomationRequest } from "@/contracts/schemas/automation";
import { DomainError, isDomainError } from "../domain/domain-error";
import { getSqlConnection } from "../persistence/database";
import { getWorkspace } from "../persistence/workspaces";
import type { SqlExecutor } from "../persistence/sql-connection";
import {
  activeCatalogRunId, deleteAutomationRun, getAutomationEnabled, listAutomationRunsForDeletion,
  loadAutomation, loadAutomationRun, loadAutomationRunByRequestKey, saveAutomation, saveAutomationRun,
  type AutomationRunPurgeOptions,
} from "../persistence/automations";
import { attachmentUploadService } from "./attachment-upload-service";
import { automationDigest } from "./automation-definition";
import { sourceVerified } from "./automation-catalog";
import { checkPlan, planGraph } from "./automation-graph";
import { automationRunner, publishRun } from "./automation-runner";
import { calculateNextRunAt } from "./automation-schedule";
import { backendManager } from "./backend";
import { chatManager } from "./chat-manager";
import { resolveCommandExecutorDirectory } from "./command-executor";
import { automationEventEmitter } from "./event-emitter";
import { managedContextIdentityResolver } from "./managed-context-identity";
import { managedCredentialService } from "./managed-credential-service";
import { ManagedPathService } from "./managed-path-service";
import { withWorkspaceExecutionLock } from "./workspace-execution-lock";
import { loadChatMetadata } from "../persistence/chats";

const log = createLogger("automation-manager");

type Target = string | { config: AutomationConfig; files: Record<string, string> };

async function resolve(target: Target, tx: SqlExecutor): Promise<Automation> {
  if (typeof target !== "string") return { config: target.config, state: { id: target.config.id, status: "paused" } };
  const automation = await loadAutomation(target, tx);
  if (!automation || automation.config.retired || isManualSource(automation.config.source)) throw new DomainError("automation_not_found", "Automation not found");
  if (automation.config.issue) throw new DomainError("automation_source_unavailable", automation.config.issue);
  return automation;
}

async function prepare(automation: Automation, request: RunAutomationRequest, tx: SqlExecutor, start: boolean) {
  const previous = request.restart ? await loadAutomationRun(request.restart.runId, tx) : null;
  try {
    const result = planGraph(automation, request, previous ?? undefined);
    if (start) checkPlan(request, result.plan);
    return result;
  } catch (error) {
    if (isDomainError(error)) throw error;
    throw new DomainError("automation_invalid", error instanceof Error ? error.message : String(error));
  }
}

export async function planAutomation(target: Target, request: RunAutomationRequest) {
  return getSqlConnection().transaction(async tx => (await prepare(await resolve(target, tx), request, tx, false)).plan);
}

export async function startAutomation(target: Target, request: RunAutomationRequest, occurrence?: string) {
  const admit = () => getSqlConnection().transaction(async tx => {
    const automation = await resolve(target, tx);
    const { config, state } = automation;
    const { id, workspaceId, definition, directory, source, name, model, schedule, baseBranch, repositoryBases, useWorktree } = config;
    if ((await getWorkspace(workspaceId, tx))?.executionTargetRevision !== source.executionTargetRevision) {
      throw new DomainError("automation_source_unavailable", "The workspace target changed. Refresh this automation.");
    }
    const now = createTimestamp();
    const requestKey = occurrence ? `schedule:${occurrence}` : request.requestKey && `manual:${request.requestKey}`;
    const requestDigest = automationDigest([source, model, useWorktree, repositoryBases, request]);
    if (requestKey) {
      const existing = await loadAutomationRunByRequestKey(id, requestKey, tx);
      if (existing) {
        if (existing.trace.requestDigest !== requestDigest) throw new DomainError("automation_plan_stale", "This request key has already been used.");
        return { run: existing, duplicate: true };
      }
    }
    let skipReason: string | undefined;
    if (occurrence) {
      if (!schedule || !sourceVerified(config) || !config.enabled || config.paused || state.nextRunAt !== occurrence || occurrence > now ||
          !await getAutomationEnabled(workspaceId, tx)) return;
      const next = calculateNextRunAt(schedule);
      const activeId = await activeCatalogRunId(id, tx);
      if (activeId) skipReason = `Previous run still active: ${activeId}`;
      else if (calculateNextRunAt(schedule, new Date(occurrence)) <= now) skipReason = `Missed occurrences before ${next}`;
      state.nextRunAt = next;
      config.schedule = { ...schedule, nextRunAt: next };
      request = { attachments: [], inputs: definition.schedule?.inputs };
    }
    const { inputs, reuse } = await prepare(automation, request, tx, true);
    const steps: AutomationStepRun[] = definition.steps.flatMap(step => {
      const waiting: AutomationStepRun = { key: step.id, stepId: step.id, name: step.name, status: skipReason ? "skipped" : "waiting" };
      if (!step.each) return [reuse.get(step.id) ?? waiting];
      return [waiting, ...[...reuse.values()].filter(row => row.stepId === step.id)];
    });
    const run: AutomationRun = {
      id: crypto.randomUUID(), automationId: id, trigger: occurrence ? "schedule" : "manual",
      status: skipReason ? "skipped" : "scheduled", skipReason, scheduledFor: occurrence ?? now,
      configSnapshot: { name, workspaceId, directory, definition, source, model, baseBranch, repositoryBases, schedule, useWorktree },
      messages: [], toolCalls: [], logs: [], createdAt: now, updatedAt: now, completedAt: skipReason ? now : undefined,
      trace: { inputs, steps, requestKey, requestDigest, previousRunId: request.restart?.runId },
    };
    if (typeof target !== "string") {
      const prior = await loadAutomation(id, tx);
      if (!prior || isManualSource(prior.config.source)) {
        config.retired = true;
        config.createdAt = prior?.config.createdAt ?? now;
        state.lastRunAt = now;
        await saveAutomation(automation, tx);
      }
    } else {
      if (skipReason) state.lastSkippedAt = now;
      else {
        state.activeRunId = run.id;
        state.status = "running";
        state.lastRunAt = now;
        state.lastError = undefined;
      }
      await saveAutomation(automation, tx);
    }
    await saveAutomationRun(run, {
      files: typeof target === "string" ? undefined : target.files,
      transcriptChanges: { ...createTranscriptChangeSet(run), revision: `${now}:0` },
      beforePersist: request.attachments.length ? async (db, userId) => {
        run.attachments = await attachmentUploadService.claimMessageAttachmentsInTransaction(db, {
          userId, scopeKind: "automation", scopeId: id, ownerKind: "automation_run", ownerId: run.id,
          stagingWorkspaceId: typeof target === "string" ? undefined : workspaceId,
          attachments: request.attachments,
        });
        return run;
      } : undefined,
    }, tx);
    return { run, duplicate: false };
  });
  const admission = typeof target === "string" || target.config.source.kind !== "chat" ? await admit() : await withWorkspaceExecutionLock(target.config.workspaceId, async () => {
    const chatId = target.config.source.chatId;
    const chat = chatId && await loadChatMetadata(chatId);
    if (!chat || chat.config.workspaceId !== target.config.workspaceId) {
      throw new DomainError("automation_source_unavailable", "The originating chat is no longer available.");
    }
    return admit();
  });
  if (!admission) return;
  const { run, duplicate } = admission;
  if (!duplicate) {
    publishRun(run);
    if (run.status === "scheduled") automationRunner.start(run);
  }
  return run;
}

export async function deleteRun(id: string) {
  const run = await loadAutomationRun(id);
  if (!run) throw new DomainError("automation_run_not_found", "Run not found");
  if (isAutomationRunActiveStatus(run.status)) throw new DomainError("automation_already_running", "Stop this run first.");
  const identity = await managedContextIdentityResolver.forAutomationRun(id, run.configSnapshot.workspaceId);
  await managedCredentialService.revokeContextIfConfigured(identity);
  const ids = new Set(run.trace.steps.map(step => step.chatId));
  ids.delete(run.chatId);
  await Promise.all([...ids].map(chatId => chatId && chatManager.deleteChat(chatId)));
  if (run.chatId) await chatManager.deleteChat(run.chatId);
  const workspace = await getWorkspace(run.configSnapshot.workspaceId);
  if (workspace) {
    try {
      const executor = await backendManager.getCommandExecutorAsync(workspace.id, workspace.directory);
      const root = await resolveCommandExecutorDirectory(executor, workspace.directory);
      const runDirectory = new ManagedPathService().getAutomationRunDirectory(root, run.id);
      if (await executor.directoryExists(runDirectory)) {
        await executor.deletePath(runDirectory, { kind: "directory", recursive: true });
      }
    } catch (error) {
      log.warn("Failed to remove automation run directory during deletion", {
        runId: run.id,
        workspaceId: workspace.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!await deleteAutomationRun(id, run.automationId)) throw new DomainError("automation_run_not_found", "Run not found");
  automationEventEmitter.emit({ type: "automation.run.deleted", automationId: run.automationId, automationRunId: id, timestamp: createTimestamp() });
}

export async function purgeRuns(id: string, options: AutomationRunPurgeOptions) {
  const deletedRunIds: string[] = [];
  while (options.statuses?.length) {
    const rows = await listAutomationRunsForDeletion(id, options);
    if (!rows.length) break;
    await Promise.all(rows.map(run => deleteRun(run.id)));
    deletedRunIds.push(...rows.map(run => run.id));
  }
  return deletedRunIds;
}
