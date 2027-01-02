import { createLogger } from "@pablozaiden/webapp/server";
import type { Automation, AutomationConfig, AutomationRun, AutomationStepRun } from "@/shared";
import { createTranscriptChangeSet, isAutomationRunActiveStatus } from "@/shared";
import { createTimestamp } from "@/shared/events";
import { isManualSource } from "@/shared/automation-workflow";
import type { RunAutomationRequest } from "@/contracts/schemas/automation";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { DomainError, isDomainError } from "../domain/domain-error";
import { getSqlConnection } from "../persistence/database";
import { getWorkspace } from "../persistence/workspaces";
import type { SqlExecutor } from "../persistence/sql-connection";
import {
  activeCatalogRunId, deleteAutomationRun, getAutomationEnabled, hasDependentAutomationRuns,
  listAutomationRunDependents, listAutomationRunsForDeletion,
  loadAutomation, loadAutomationRun, loadAutomationRunByRequestKey, saveAutomation, saveAutomationRun,
  type AutomationRunPurgeOptions,
} from "../persistence/automations";
import { attachmentUploadService } from "./attachment-upload-service";
import { automationDigest } from "./automation-definition";
import { sourceVerified } from "./automation-catalog";
import { checkPlan, planGraph } from "./automation-graph";
import { automationRunner, publishRun } from "./automation-runner";
import { calculateNextRunAt } from "./automation-schedule";
import { chatManager } from "./chat-manager";
import { closeCommandExecutor, type CommandExecutor } from "./command-executor";
import { dirnameExecutionPath, executionPathsEqual } from "./execution-path";
import { executionHostService } from "./execution-host-service";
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

async function assertManagedRunDirectories(
  executor: CommandExecutor,
  runDirectory: string,
  workspaceDirectory: string,
): Promise<void> {
  for (let current = runDirectory; !executionPathsEqual(current, workspaceDirectory);) {
    const metadata = await executor.getFileMetadata(current, { includeContentHash: false });
    if (metadata && (metadata.kind !== "directory" || metadata.isSymbolicLink)) {
      throw new DomainError("automation_run_cleanup_failed", "The automation run artifact directory is not valid.");
    }
    const parent = dirnameExecutionPath(current);
    if (executionPathsEqual(parent, current)) {
      throw new DomainError("automation_run_cleanup_failed", "The automation run artifact path is outside its workspace.");
    }
    current = parent;
  }
}

async function removeRunArtifacts(run: AutomationRun): Promise<void> {
  const location = run.trace.artifactLocation;
  if (!location) return;
  const expectedDirectory = new ManagedPathService().getAutomationRunDirectory(location.workspaceDirectory, run.id);
  if (!executionPathsEqual(location.directory, expectedDirectory)) {
    throw new DomainError("automation_run_cleanup_failed", "The automation run artifact path does not match this run.");
  }
  let executor: CommandExecutor;
  try {
    executor = await executionHostService.getCommandExecutorForRef(location.executionHost.host, {
      directory: location.workspaceDirectory,
      operationId: `automation-run-cleanup:${run.id}`,
      localUserId: requireExecutionOwnerUserId(),
    });
  } catch (error) {
    log.warn("Failed to connect to execution host to remove automation run artifacts", {
      runId: run.id,
      error: error instanceof Error ? error.message : String(error),
    });
    if (isDomainError(error)) throw error;
    throw new DomainError(
      "automation_run_cleanup_failed",
      `Failed to connect to the execution host to remove run artifacts: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    await assertManagedRunDirectories(executor, location.directory, location.workspaceDirectory);
    const metadata = await executor.getFileMetadata(location.directory, { includeContentHash: false });
    if (metadata && !await executor.deletePath(location.directory, { kind: "directory", recursive: true })) {
      throw new DomainError("automation_run_cleanup_failed", "The automation run artifact directory could not be removed.");
    }
  } catch (error) {
    log.warn("Failed to remove automation run directory during deletion", {
      runId: run.id,
      directory: location.directory,
      error: error instanceof Error ? error.message : String(error),
    });
    if (isDomainError(error)) throw error;
    throw new DomainError(
      "automation_run_cleanup_failed",
      `Failed to remove automation run artifacts: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    closeCommandExecutor(executor);
  }
}

export async function deleteRun(id: string) {
  const run = await loadAutomationRun(id);
  if (!run) throw new DomainError("automation_run_not_found", "Run not found");
  if (isAutomationRunActiveStatus(run.status)) throw new DomainError("automation_already_running", "Stop this run first.");
  if (await hasDependentAutomationRuns(run.automationId, run.id)) {
    throw new DomainError(
      "automation_run_in_use",
      "Cannot delete this run while newer restarted runs still reuse its steps. Delete dependent runs first.",
    );
  }
  await removeRunArtifacts(run);
  const identity = await managedContextIdentityResolver.forAutomationRun(id, run.configSnapshot.workspaceId);
  await managedCredentialService.revokeContextIfConfigured(identity);
  const ids = new Set(run.trace.steps.map(step => step.chatId));
  ids.delete(run.chatId);
  await Promise.all([...ids].map(chatId => chatId && chatManager.deleteChat(chatId)));
  if (run.chatId) await chatManager.deleteChat(run.chatId);
  if (!await deleteAutomationRun(id, run.automationId)) throw new DomainError("automation_run_not_found", "Run not found");
  automationEventEmitter.emit({ type: "automation.run.deleted", automationId: run.automationId, automationRunId: id, timestamp: createTimestamp() });
}

export async function purgeRuns(id: string, options: AutomationRunPurgeOptions) {
  if (!options.statuses?.length) return [];
  const deletedRunIds: string[] = [];
  while (true) {
    const dependents = await listAutomationRunDependents(id);
    const rows = await listAutomationRunsForDeletion(id, options);
    if (!rows.length) break;
    const deletable = rows.filter(run => (dependents.get(run.id)?.size ?? 0) === 0);
    if (!deletable.length) break;
    for (const run of deletable) {
      await deleteRun(run.id);
      deletedRunIds.push(run.id);
    }
  }
  return deletedRunIds;
}
