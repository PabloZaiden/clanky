import { createLogger } from "@pablozaiden/webapp/server";
import type { AutomationRun, AutomationStep, AutomationStepRun, AutomationObject } from "@/shared";
import { hasRemoteChatContinuity } from "@/shared/chat";
import { isManualSource, referencedTools } from "@/shared/automation-workflow";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { createTimestamp } from "@/shared/events";
import { captureWorkspaceExecutionContext, runWithWorkspaceExecutionContext } from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "../persistence/database";
import { activeCatalogRunId, loadAutomation, loadAutomationRunFiles, saveAutomation } from "../persistence/automations";
import { loadChatAgentBundle } from "../persistence/chat-agent-bundles";
import { getWorkspace } from "../persistence/workspaces";
import { resolveAutomationStepAgent, type ResolvedAutomationStepAgent } from "./agent-profile-loader";
import { attachmentUploadService } from "./attachment-upload-service";
import { executeGraph, UnconfirmedExecution } from "./automation-graph";
import { needsProviderFilters, registerAutomationAgent } from "./automation-agent-tools";
import { workspaceMcpService } from "./workspace-mcp-service";
import { AutomationRunStreamPersistence } from "./automation-run-stream-persistence";
import { backendManager } from "./backend";
import { chatManager } from "./chat-manager";
import { resolveCommandExecutorDirectory } from "./command-executor";
import { DeterministicAutomationOutput } from "./deterministic-automation-output";
import { executeDeterministicAutomation } from "./deterministic-automation-runtime";
import { automationEventEmitter, chatEventEmitter } from "./event-emitter";
import { joinExecutionPath } from "./execution-path";
import { isGitRepo } from "./git/git-repo-query";
import { ensureWorktreeExcluded } from "./git/git-worktree";
import { ManagedPathService } from "./managed-path-service";
import { remoteChatRecovery } from "./remote-chat-recovery";
import { getModelsForWorkspace } from "./model-discovery";

const log = createLogger("automation-runner");
const shutdown = Symbol("suspend");

export function publishRun(run: AutomationRun) {
  automationEventEmitter.emit({
    automationId: run.automationId, automationRunId: run.id, type: "automation.run.status",
    status: run.status, timestamp: createTimestamp(),
  });
}

async function finishCatalog(run: AutomationRun) {
  if (isManualSource(run.configSnapshot.source)) return;
  await getSqlConnection().transaction(async tx => {
    const automation = await loadAutomation(run.automationId, tx);
    if (!automation || automation.state.activeRunId !== run.id) return;
    automation.state.activeRunId = await activeCatalogRunId(run.automationId, tx);
    if (automation.state.lastRunAt === run.createdAt) automation.state.lastError = run.error;
    automation.state.status = automation.state.activeRunId ? "running"
      : automation.config.issue || automation.state.lastError ? "error"
      : automation.config.enabled ? "enabled" : "paused";
    await saveAutomation(automation, tx);
  });
}

class Execution {
  readonly stream: AutomationRunStreamPersistence;
  readonly controller = new AbortController();
  readonly observer = new AbortController();
  readonly chats = new Set<string>();
  private readonly output: DeterministicAutomationOutput;
  private directory: string;
  private runDirectory: string;
  private files: Record<string, string> = {};

  constructor(readonly run: AutomationRun) {
    this.directory = run.configSnapshot.directory;
    this.runDirectory = run.configSnapshot.directory;
    this.stream = new AutomationRunStreamPersistence(run);
    this.output = new DeterministicAutomationOutput(run, {
      onAppend: entry => {
        this.stream.handleOutputLog(entry);
        return this.stream.streamPosition;
      },
    });
  }

  private async save() {
    this.observer.signal.throwIfAborted();
    this.run.updatedAt = createTimestamp();
    await this.stream.checkpoint(this.run);
    publishRun(this.run);
  }

  async stop() {
    if (this.run.completedAt) return;
    this.run.trace.stopping = true;
    this.controller.abort();
    await Promise.all([this.save(), ...[...this.chats].map(id => chatManager.interruptChat(id, "Automation stopped"))]);
  }

  private async prepare(recovery: boolean) {
    const { run } = this;
    const config = run.configSnapshot;
    const { workspaceId, source, model } = config;
    const workspace = await getWorkspace(workspaceId);
    if (!workspace) throw new Error("Workspace unavailable");
    if (workspace.executionTargetRevision !== source.executionTargetRevision) throw new Error("The workspace target changed.");
    if (!config.definition.model && model.modelID === "default" && config.definition.steps.some(s => s.kind === "agent" && !s.model)) {
      const available = (await getModelsForWorkspace(workspaceId, workspace)).find(entry => entry.connected);
      if (!available) throw new Error("No connected model is available for this workspace.");
      config.model = { providerID: available.providerID, modelID: available.modelID, variant: available.variants?.[0] ?? "" };
      await this.save();
    }
    this.files = await loadAutomationRunFiles(run.id);
    const workspaceExecutor = await backendManager.getCommandExecutorAsync(workspaceId, workspace.directory);
    if (recovery && run.trace.artifactLocation) {
      this.runDirectory = run.trace.artifactLocation.directory;
      if (await isGitRepo(workspaceExecutor, run.trace.artifactLocation.workspaceDirectory)) {
        await ensureWorktreeExcluded(workspaceExecutor, run.trace.artifactLocation.workspaceDirectory);
      }
    } else {
      const workspaceRoot = await resolveCommandExecutorDirectory(workspaceExecutor, workspace.directory);
      this.runDirectory = new ManagedPathService().getAutomationRunDirectory(workspaceRoot, run.id);
      run.trace.artifactLocation = {
        directory: this.runDirectory,
        workspaceDirectory: workspaceRoot,
        executionHost: workspace.executionHostBinding,
      };
      await this.save();
      if (await isGitRepo(workspaceExecutor, workspaceRoot)) {
        await ensureWorktreeExcluded(workspaceExecutor, workspaceRoot);
      }
    }
    if (workspaceExecutor.createDirectory) {
      await workspaceExecutor.createDirectory(this.runDirectory);
    } else {
      const created = await workspaceExecutor.exec("mkdir", ["-p", this.runDirectory], {
        logFailures: false,
        signal: this.controller.signal,
      });
      if (!created.success) {
        throw new Error(`Failed to prepare the automation run directory: ${created.stderr.trim() || "mkdir failed"}`);
      }
    }
    if (source.kind !== "git" && source.kind !== "branch") return;
    if (!config.useWorktree) {
      if (source.dependencies?.length) throw new Error("Enable worktrees to run with pinned repository dependencies.");
      if (source.repository) this.directory = joinExecutionPath(this.directory, source.repository);
      const executor = await backendManager.getCommandExecutorAsync(workspaceId, this.directory);
      const head = await executor.exec("git", ["rev-parse", "HEAD"], { cwd: this.directory });
      const clean = await executor.exec("git", ["status", "--porcelain"], { cwd: this.directory });
      if (!head.success || head.stdout.trim() !== source.commit || !clean.success || clean.stdout.trim()) {
        throw new Error("The workspace checkout differs from the verified revision. Enable worktrees or restore that revision.");
      }
      return;
    }
    if (!recovery || !run.chatId) {
      const pinnedRepositoryCommits = new Map<string, string>();
      if (source.repository) {
        if (!source.commit) throw new Error("Missing source repository commit.");
        pinnedRepositoryCommits.set(source.repository, source.commit);
        for (const { repository, commit } of source.dependencies ?? []) pinnedRepositoryCommits.set(repository, commit);
      }
      run.chatId = crypto.randomUUID();
      await this.save();
      const anchor = await chatManager.createAutomationRunChat({
        chatId: run.chatId, workspaceId, name: `Automation: ${config.name}`, directory: config.directory,
        modelProviderID: model.providerID, modelID: model.modelID, modelVariant: model.variant,
        useWorktree: true, baseBranch: config.baseBranch, repositoryBases: config.repositoryBases,
        pinnedRepositoryCommits: source.repository ? pinnedRepositoryCommits : undefined,
        syncBaseBranch: false, prepareWorktreeOnCreate: true,
      });
      run.worktree = anchor.state.worktree;
      await this.save();
    }
    const path = run.worktree?.worktreePath;
    if (!path) throw new Error("The pinned worktree is unavailable.");
    if (source.repository && run.worktree?.group?.repositories.find(r => r.name === source.repository)?.baseCommit !== source.commit) {
      throw new Error("The repository changed before the worktree was prepared. Refresh the source.");
    }
    for (const { repository, commit } of source.dependencies ?? []) {
      if (run.worktree?.group?.repositories.find(r => r.name === repository)?.baseCommit !== commit) {
        throw new Error(`Repository ${repository} changed before the worktree was prepared. Refresh the source.`);
      }
    }
    this.directory = source.repository ? joinExecutionPath(path, source.repository) : path;
  }

  private async agent(step: AutomationStep, row: AutomationStepRun, input: AutomationObject) {
    const { run, controller: { signal } } = this;
    const { workspaceId, name } = run.configSnapshot;
    const recovering = !!row.chatId;
    const chatId = row.chatId ??= crypto.randomUUID();
    run.chatId ??= chatId;

    let stepAgent: ResolvedAutomationStepAgent | undefined;
    const savedBundle = recovering ? await loadChatAgentBundle(chatId, workspaceId) : null;
    if (!recovering) {
      const executor = await backendManager.getCommandExecutorAsync(workspaceId, this.directory);
      stepAgent = await resolveAutomationStepAgent({
        executor,
        directory: this.directory,
        runDirectory: this.runDirectory,
        run,
        step,
        stepKey: row.key,
        chatId,
        automationFiles: this.files,
        stepInput: input,
        signal,
      });
    }

    const model = step.model ?? stepAgent?.model ?? run.configSnapshot.model;
    const policy = savedBundle
      ? savedBundle.tools
      : (stepAgent ? stepAgent.policy : step.tools);
    const customTools = savedBundle
      ? savedBundle.customTools
      : (stepAgent ? stepAgent.customTools : run.configSnapshot.definition.customTools);
    const stepFiles = savedBundle?.files
      ? savedBundle.files
      : (stepAgent ? stepAgent.files : this.files);
    const skillsInventory = savedBundle
      ? ((savedBundle.skills?.length || savedBundle.inheritSkills === false)
        ? { inheritBase: savedBundle.inheritSkills, bundles: savedBundle.skills ?? [] }
        : undefined)
      : stepAgent?.skillsInventory;
    let providerTools: AutomationProviderTools | undefined;
    if (policy && needsProviderFilters(policy)) {
      const servers = referencedTools(policy).some(id => id.startsWith("mcp:"))
        ? await workspaceMcpService.listServers(workspaceId) : [];
      providerTools = { policy, mcp: servers.filter(server => server.enabled).map(server => ({
        serverId: server.id, tools: server.tools.map(tool => tool.name),
      })) };
    }
    const lifetime = new AbortController();
    const context = captureWorkspaceExecutionContext(workspaceId);
    const dispose = registerAutomationAgent({
      chatId, runId: run.id, schema: step.output, policy, providerTools,
      skills: skillsInventory,
      customTools,
      execute: (tool, args, request) => runWithWorkspaceExecutionContext(context, () => executeDeterministicAutomation({
        run, runDirectory: this.runDirectory, stepKey: row.key, files: stepFiles, module: tool.module, input: args, stepInput: input,
        directory: this.directory, workspaceId, chatId, signal: AbortSignal.any([signal, lifetime.signal, request]), output: this.output,
      })),
      submit: async value => {
        signal.throwIfAborted();
        if (row.submitted && !Bun.deepEquals(row.submitted, value)) throw new Error("Result already received");
        row.submitted = value;
        try {
          await this.save();
        } catch (error) {
          delete row.submitted;
          throw error;
        }
      },
    });
    const unsubscribe = chatEventEmitter.subscribe(event => {
      if (event.chatId !== chatId) return;
      switch (event.type) {
        case "chat.message":
        case "chat.message.delta":
        case "chat.log":
        case "chat.log.delta":
        case "chat.tool_call":
          this.stream.handleChatEvent(event);
          break;
        default:
          return;
      }
      const base = {
        automationId: run.automationId, automationRunId: run.id, timestamp: event.timestamp,
        streamPosition: this.stream.streamPosition,
      };
      switch (event.type) {
        case "chat.message":
          automationEventEmitter.emit({ ...base, type: "automation.run.message", message: event.message,
            streamPosition: event.removedMessageIds?.length ? undefined : base.streamPosition });
          break;
        case "chat.message.delta":
          automationEventEmitter.emit({ ...event, ...base, type: "automation.run.message.delta" });
          break;
        case "chat.log":
          automationEventEmitter.emit({ ...base, type: "automation.run.log", log: event.log });
          break;
        case "chat.log.delta":
          automationEventEmitter.emit({ ...event, ...base, type: "automation.run.log.delta" });
          break;
        case "chat.tool_call":
          automationEventEmitter.emit({ ...base, type: "automation.run.tool_call", tool: event.tool });
          break;
      }
    });
    try {
      await this.save();
      signal.throwIfAborted();
      if (recovering) {
        const chat = await chatManager.getChatSummary(chatId);
        if (!chat || !hasRemoteChatContinuity(chat)) throw new UnconfirmedExecution("Dispatch unconfirmed after restart; not repeated.");
        remoteChatRecovery.recover(chat);
        this.chats.add(chatId);
      } else {
        await chatManager.createAutomationRunChat({
          chatId, workspaceId, name: `${name}: ${row.name}`, directory: this.directory,
          modelProviderID: model.providerID, modelID: model.modelID, modelVariant: model.variant,
          useWorktree: false, prepareWorktreeOnCreate: false, syncBaseBranch: false,
          ...(stepAgent ? { agentProfile: stepAgent.profile, agentBundle: stepAgent.bundle } : {}),
        });
        if (run.attachments?.length) {
          await attachmentUploadService.shareAttachments({
            fromOwnerKind: "automation_run", fromOwnerId: run.id, toOwnerKind: "chat", toOwnerId: chatId,
            attachments: run.attachments,
          });
        }
        signal.throwIfAborted();
        this.chats.add(chatId);
        const promptText = step.prompt?.trim() || "Execute this automation step following your agent instructions.";
        const instructions = step.output ? "\nSubmit the structured result with return_result before finishing." : "";
        const data = Object.keys(input).length ? `\nInput data (JSON):\n${JSON.stringify(input)}` : "";
        await chatManager.sendMessage(chatId, {
          message: `${promptText}${instructions}${data}`, attachments: run.attachments,
        });
      }
      const chat = await chatManager.waitForChatIdle(chatId, Infinity, this.observer.signal);
      signal.throwIfAborted();
      if (chat.state.harness?.remoteExecutionLost || chat.state.harness?.inputs?.some(i => i.admission.status === "unknown")) {
        throw new UnconfirmedExecution("The provider could not confirm execution. The step was not repeated.");
      }
      if (chat.state.error || !["idle", "done"].includes(chat.state.status)) {
        throw new Error(chat.state.error?.message ?? `Chat ${chat.state.status}`);
      }
      if (step.output && !row.submitted) throw new Error("result_missing: The chat finished without calling return_result.");
      return row.submitted;
    } finally {
      this.chats.delete(chatId);
      unsubscribe();
      lifetime.abort();
      dispose();
    }
  }

  async execute(recovery: boolean) {
    const { run, controller: { signal } } = this;
    const running = new Set(run.trace.steps.filter(row => row.status === "running").map(row => row.key));
    try {
      run.startedAt ??= createTimestamp();
      run.status = "starting";
      if (run.trace.stopping) this.controller.abort();
      signal.throwIfAborted();
      await this.save();
      await this.prepare(recovery);
      run.status = "running";
      await this.save();
      await executeGraph(run, signal, () => this.save(), async (step, row, input) => {
        if (running.has(row.key) && !row.chatId) throw new UnconfirmedExecution("Execution unconfirmed after restart; not repeated.");
        if (step.kind === "agent") return this.agent(step, row, input);
        return executeDeterministicAutomation({
          run, runDirectory: this.runDirectory, stepKey: row.key, files: this.files, module: step.module!, input,
          directory: this.directory, workspaceId: run.configSnapshot.workspaceId,
          chatId: run.chatId ?? run.id, signal, output: this.output,
        });
      });
      const failed = run.trace.steps.find(row => row.status === "unconfirmed")
        ?? run.trace.steps.find(row => row.status === "failed" || row.status === "interrupted");
      if (failed) throw new Error(`${failed.name}: ${failed.error}`);
      signal.throwIfAborted();
      run.status = "completed";
    } catch (error) {
      if (this.observer.signal.reason === shutdown) return;
      run.status = signal.aborted ? "interrupted" : "failed";
      run.error = {
        message: signal.aborted ? "Automation stopped" : error instanceof Error ? error.message : String(error),
        timestamp: createTimestamp(),
      };
      for (const row of run.trace.steps) {
        if (row.status === "running" || row.status === "waiting") row.status = signal.aborted ? "interrupted" : "skipped";
      }
    }
    run.completedAt = createTimestamp();
    delete run.trace.stopping;
    await this.save();
    await finishCatalog(run);
    const event = { automationId: run.automationId, automationRunId: run.id, timestamp: run.completedAt };
    if (run.status === "failed") {
      automationEventEmitter.emit({ ...event, type: "automation.run.failed", message: run.error!.message });
    } else if (run.status === "interrupted") {
      automationEventEmitter.emit({ ...event, type: "automation.run.interrupted" });
    } else {
      automationEventEmitter.emit({ ...event, type: "automation.run.completed", run });
    }
  }
}

const active = new Map<string, { execution: Execution; done: Promise<void> }>();

export const automationRunner = {
  start(run: AutomationRun, recovery = false) {
    if (active.has(run.id)) return;
    const context = captureWorkspaceExecutionContext(run.configSnapshot.workspaceId);
    const execution = new Execution(structuredClone(run));
    const done = runWithWorkspaceExecutionContext(context, () => execution.execute(recovery))
      .catch(error => { log.error("Failed to finalize automation", { runId: run.id, error: String(error) }); })
      .finally(() => active.delete(run.id));
    active.set(run.id, { execution, done });
  },
  getLiveTranscript(id: string) {
    return active.get(id)?.execution.stream.liveTranscript;
  },
  async interruptRun(run: AutomationRun) {
    const job = active.get(run.id);
    if (!job) throw new DomainError("automation_run_not_ready", "No running execution");
    await job.execution.stop();
  },
  async suspendRemoteRuns() {
    await Promise.all([...active.values()].map(async ({ execution, done }) => {
      execution.observer.abort(shutdown);
      execution.controller.abort();
      await done;
    }));
  },
};
