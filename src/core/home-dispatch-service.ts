import { createLogger } from "@pablozaiden/webapp/server";
import type {
  AutomationObject,
  AutomationTool,
  AutomationToolPolicy,
  AutomationValue,
} from "@/shared/automation-workflow";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import {
  isHomeDispatchChoicePending,
  type HomeDispatchActionSummary,
  type HomeDispatchDelegatedChat,
  type HomeDispatchRecord,
  type HomeDispatchWorkspaceChoice,
} from "@/shared/home-dispatch";
import type { MessageAttachment } from "@/shared/message-attachments";
import { getChatWorkspaceId } from "@/shared/chat";
import type { Workspace } from "@/shared/workspace";
import type { QuickChatSettings } from "@/shared/preferences";
import type { ModelConfig } from "@/shared/model";
import type { ExecutionHostBinding } from "@/shared/execution-host";
import { DomainError } from "../domain/domain-error";
import { requireCurrentUserId, requireExecutionOwnerUser, runWithExecutionOwner } from "../context/user-context";
import {
  deleteHomeDispatch,
  insertHomeDispatch,
  listActiveHomeDispatches,
  listRoutingHomeDispatches,
  loadHomeDispatch,
  updateHomeDispatch,
} from "../persistence/home-dispatches";
import { getWorkspace, listWorkspaces } from "../persistence/workspaces";
import { preferencesManager } from "./preferences-manager";
import { executionHostService } from "./execution-host-service";
import { closeCommandExecutor } from "./command-executor";
import { joinExecutionPath } from "./execution-path";
import { chatManager } from "./chat-manager";
import { getModelsForWorkspace } from "./model-discovery";
import { attachmentUploadService } from "./attachment-upload-service";
import { registerHomeDispatchAgent, type HomeDispatchMutationEvent } from "./automation-agent-tools";
import { controlToolDefinitions } from "./control-tool-contracts";
import { controlUiToolDefinitions } from "./control-ui-tools";
import { homeDispatchEventEmitter } from "./event-emitter";
import { isHtmlToolName } from "@/shared/html-render";

const log = createLogger("core:home-dispatch");

/**
 * Clanky control tools intentionally excluded from the Home dispatcher so that:
 * - chat delegation always flows through custom_home_delegate_* (which shares attachments,
 *   applies workspace/Quick Chat defaults, and records structured delegatedChats), and
 * - inline HTML rendering / performance stats are not offered in hidden ephemeral sessions.
 */
const EXCLUDED_CLANKY_TOOL_NAMES = new Set<string>([
  "clanky_html_render",
  "clanky_create_chat",
  "clanky_send_chat_message",
  "clanky_get_client_performance_stats",
]);

const CUSTOM_TOOL_IDS = {
  delegateNewChat: "home_delegate_new_chat",
  delegateExistingChat: "home_delegate_existing_chat",
  chooseWorkspace: "home_choose_workspace",
  completeAction: "home_complete_action",
} as const;

const HOME_DISPATCH_CUSTOM_TOOLS: Record<string, AutomationTool> = {
  [CUSTOM_TOOL_IDS.delegateNewChat]: {
    description:
      "Create a new standalone chat in the chosen workspace and send the first-person message (with the user's attachments automatically shared). Use this as the primary way to route work. Call multiple times when a request spans multiple workspaces.",
    module: "home-dispatch",
    input: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Exact ID of the target workspace (from clanky_list_workspaces).",
        },
        message: {
          type: "string",
          description:
            "First-person message to send as if written directly by the user. Preserve the user's wording where possible and add helpful context only when warranted. Never write 'The user wants...'.",
        },
        name: {
          type: "string",
          description: "Optional short chat name.",
        },
        useWorktree: {
          type: "boolean",
          description: "Optional explicit worktree override.",
        },
        baseBranch: {
          type: "string",
          description: "Optional git base branch name.",
        },
      },
      required: ["workspaceId", "message"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        chatId: { type: "string" },
        chatName: { type: "string" },
        workspaceId: { type: "string" },
        workspaceName: { type: "string" },
      },
      required: ["chatId", "chatName", "workspaceId", "workspaceName"],
      additionalProperties: false,
    },
  },
  [CUSTOM_TOOL_IDS.delegateExistingChat]: {
    description:
      "Send a first-person follow-up message (with the user's attachments automatically shared) to an existing standalone chat.",
    module: "home-dispatch",
    input: {
      type: "object",
      properties: {
        chatId: {
          type: "string",
          description: "Exact ID of the existing standalone chat.",
        },
        message: {
          type: "string",
          description:
            "First-person message to send as if written directly by the user. Never write 'The user wants...'.",
        },
      },
      required: ["chatId", "message"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        chatId: { type: "string" },
        chatName: { type: "string" },
        workspaceId: { type: "string" },
        workspaceName: { type: "string" },
      },
      required: ["chatId", "chatName", "workspaceId", "workspaceName"],
      additionalProperties: false,
    },
  },
  [CUSTOM_TOOL_IDS.chooseWorkspace]: {
    description:
      "Ask the user to pick between a small list of candidate workspaces ONLY when genuinely ambiguous. No reason or explanation text is shown to the user — only the candidate workspace list (plus an option to pick another workspace). Set multiple=true when the ambiguous part should be sent to one or more workspaces.",
    module: "home-dispatch",
    input: {
      type: "object",
      properties: {
        workspaceIds: {
          type: "array",
          items: { type: "string" },
          description: "Ordered list of candidate workspace IDs (2 or more when ambiguous).",
        },
        multiple: {
          type: "boolean",
          description: "Set true if the user may select multiple workspaces from the list.",
        },
        message: {
          type: "string",
          description:
            "First-person message to send directly once the user selects workspace(s). Preserve the user's wording where possible.",
        },
      },
      required: ["workspaceIds", "message"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        recorded: { type: "boolean" },
        candidateCount: { type: "number" },
      },
      required: ["recorded", "candidateCount"],
      additionalProperties: false,
    },
  },
  [CUSTOM_TOOL_IDS.completeAction]: {
    description:
      "Optional: record a short, plain-text summary after executing one or more direct Clanky control actions (such as interrupting/archiving chats, changing settings, or triggering automations). Calling this alone without executing a real Clanky action has no effect.",
    module: "home-dispatch",
    input: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "Short plain-text summary of the Clanky action(s) performed.",
        },
      },
      required: ["summary"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        recorded: { type: "boolean" },
      },
      required: ["recorded"],
      additionalProperties: false,
    },
  },
};

export function buildHomeDispatchToolPolicy(): {
  policy: AutomationToolPolicy;
  providerTools: AutomationProviderTools;
} {
  const clankyAllow = [
    ...controlToolDefinitions.map((tool) => tool.name),
    ...controlUiToolDefinitions.map((tool) => tool.name),
  ]
    .filter((name) => !isHtmlToolName(name) && !EXCLUDED_CLANKY_TOOL_NAMES.has(name))
    .map((name) => `clanky:${name}`);

  const customAllow = Object.values(CUSTOM_TOOL_IDS).map((id) => `custom:${id}`);
  const allow = [...new Set([...clankyAllow, ...customAllow])];
  const policy: AutomationToolPolicy = { allow };
  const providerTools: AutomationProviderTools = {
    policy,
    mcp: [],
  };
  return { policy, providerTools };
}

export function buildHomeDispatchSystemPrompt(options: {
  quickChatWorkspace: Pick<Workspace, "id" | "name">;
  userGuidance?: string;
}): string {
  const lines = [
    "You are Clanky's Home Dispatcher. You run in an isolated ephemeral session to route or execute a user's request from the Home screen.",
    "",
    "Strict rules:",
    "- NEVER answer the user conversationally, explain your reasoning, or perform coding/filesystem work yourself.",
    "- Your ONLY job is to inspect Clanky state as needed and then take one or more concrete tool actions:",
    "  1. Delegate to a new chat in the right workspace using `custom_home_delegate_new_chat` (most common).",
    "  2. Delegate to an existing standalone chat using `custom_home_delegate_existing_chat` when the request clearly continues a specific active chat.",
    "  3. Execute direct Clanky control actions (e.g. interrupt/mark done/trash chats, update settings, manage workspaces/automations/terminals, send requested notifications) using the available `clanky_*` tools, then optionally record a concise summary with `custom_home_complete_action`.",
    "  4. ONLY when the target workspace is genuinely ambiguous between a few plausible workspaces, call `custom_home_choose_workspace` with the candidate `workspaceIds` (set `multiple: true` if the request applies to several ambiguous workspaces) and the prepared `message`.",
    "- Multi-dispatch: If a single prompt asks to do work across multiple workspaces or perform multiple actions (e.g. 'update dependencies in projects A, B, and C'), call `custom_home_delegate_new_chat` / `custom_home_delegate_existing_chat` / `clanky_*` once per target.",
    `- General / personal requests: If the request does not belong to any specific project workspace, delegate to the Quick Chat workspace ("${options.quickChatWorkspace.name}", id: "${options.quickChatWorkspace.id}").`,
    "- First-person voice: Every `message` passed to `custom_home_delegate_new_chat`, `custom_home_delegate_existing_chat`, or `custom_home_choose_workspace` MUST be written directly as the user speaking ('Fix the login bug...', NEVER 'The user wants...'). Prefer keeping the user's original phrasing intact; add or adapt context only when it clearly helps (such as splitting per workspace or following user routing guidance).",
    "- Attachments: Any user attachments are automatically shared with delegated chats — do not try to copy or describe attachment files manually unless helpful.",
    "- Finish immediately after completing your tool calls.",
  ];

  const trimmedGuidance = options.userGuidance?.trim();
  if (trimmedGuidance) {
    lines.push("", "## User routing guidance", trimmedGuidance);
  }
  return lines.join("\n");
}

function normalizeText(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainError("home_dispatch_invalid", `${fieldName} must be a non-empty string.`);
  }
  return value.trim();
}

function humanizeMutationEvent(event: HomeDispatchMutationEvent): string {
  const description = event.description?.trim();
  if (event.kind === "confirmation") {
    return description ? `Awaiting approval: ${description}` : "Awaiting approval for Clanky action";
  }
  if (event.kind === "notification") {
    return description ? `Sent notification: ${description}` : "Sent notification";
  }
  if (event.kind === "ui_action") {
    return description ? `Updated view (${description})` : "Updated view";
  }
  if (description) return description;
  if (event.operationId) return `Executed ${event.operationId}`;
  return "Completed Clanky action";
}

async function createEphemeralTempDirectory(
  binding: ExecutionHostBinding,
  workspaceDirectory: string,
  dispatchId: string,
): Promise<string> {
  const executor = await executionHostService.getCommandExecutor(binding, {
    directory: workspaceDirectory,
    operationId: `home-dispatch-temp-create-${dispatchId}`,
  });
  try {
    const suffix = `clanky-home-dispatch-${dispatchId.slice(0, 8)}-${crypto.randomUUID().slice(0, 8)}`;
    const tempRoot = (await executor.getEnvironmentVariable("TMPDIR"))
      || (await executor.getEnvironmentVariable("TEMP"))
      || (await executor.getEnvironmentVariable("TMP"))
      || "/tmp";
    const targetDir = joinExecutionPath(tempRoot.replace(/[\\/]+$/, ""), suffix, executor.pathStyle);
    const result = await executor.exec("mkdir", ["-p", targetDir], { timeout: 15_000 });
    if (!result.success) {
      throw new DomainError(
        "home_dispatch_temp_dir_failed",
        `Failed to create temporary routing directory: ${result.stderr.trim() || "mkdir failed"}`,
      );
    }
    return targetDir;
  } finally {
    closeCommandExecutor(executor);
  }
}

async function cleanupEphemeralTempDirectory(
  binding: ExecutionHostBinding,
  workspaceDirectory: string,
  tempDir: string,
): Promise<void> {
  try {
    const executor = await executionHostService.getCommandExecutor(binding, {
      directory: workspaceDirectory,
      operationId: `home-dispatch-temp-cleanup-${crypto.randomUUID().slice(0, 8)}`,
    });
    try {
      await executor.deletePath(tempDir, { kind: "directory", recursive: true });
    } finally {
      closeCommandExecutor(executor);
    }
  } catch (error) {
    log.warn("Failed to clean up Home dispatch temporary directory", {
      tempDir,
      error: String(error),
    });
  }
}

interface ActiveRun {
  controller: AbortController;
  ephemeralChatId?: string;
}

interface RoutingRuntimeState {
  delegatedChats: HomeDispatchDelegatedChat[];
  mutations: HomeDispatchMutationEvent[];
  explicitSummaries: string[];
  workspaceChoices: HomeDispatchWorkspaceChoice[];
}

export class HomeDispatchService {
  private readonly activeRuns = new Map<string, ActiveRun>();

  async listDispatches(): Promise<HomeDispatchRecord[]> {
    const userId = requireCurrentUserId();
    return (await listActiveHomeDispatches(userId)).map((stored) => stored.record);
  }

  async getDispatch(id: string): Promise<HomeDispatchRecord | null> {
    const userId = requireCurrentUserId();
    return (await loadHomeDispatch(userId, id))?.record ?? null;
  }

  async createDispatch(input: {
    prompt: string;
    attachments?: MessageAttachment[];
    originClientId?: string;
  }): Promise<HomeDispatchRecord> {
    const userId = requireCurrentUserId();
    const { workspace: quickChatWorkspace } = await this.requireQuickChatWorkspace();
    const dispatchId = crypto.randomUUID();
    const rawAttachments = input.attachments ?? [];
    const claimedAttachments = rawAttachments.length > 0
      ? await attachmentUploadService.claimMessageAttachments({
          scopeKind: "home_dispatch",
          scopeId: userId,
          ownerKind: "home_dispatch",
          ownerId: dispatchId,
          attachments: rawAttachments,
        })
      : [];

    let stored;
    try {
      stored = await insertHomeDispatch({
        id: dispatchId,
        userId,
        prompt: input.prompt.trim(),
        attachments: claimedAttachments,
        originClientId: input.originClientId ?? null,
        status: "routing",
      });
    } catch (error) {
      if (claimedAttachments.length > 0) {
        await attachmentUploadService.releaseOwnerAttachments("home_dispatch", dispatchId, claimedAttachments).catch(() => {});
      }
      throw error;
    }

    this.emitChanged(stored.record.id, userId);
    this.launchRouting(stored.record, quickChatWorkspace.id);
    return stored.record;
  }

  async resolveWorkspaceChoice(
    dispatchId: string,
    workspaceIds: readonly string[],
    choiceId?: string,
  ): Promise<HomeDispatchRecord> {
    const userId = requireCurrentUserId();
    const stored = await loadHomeDispatch(userId, dispatchId);
    if (!stored) {
      throw new DomainError("home_dispatch_not_found", "Home dispatch not found.");
    }
    const dispatch = stored.record;
    const pendingChoices = dispatch.workspaceChoices.filter(isHomeDispatchChoicePending);
    if (dispatch.status !== "needs_workspace" || pendingChoices.length === 0) {
      throw new DomainError("home_dispatch_invalid_state", "This Home dispatch is not awaiting a workspace choice.");
    }

    const targetChoice = choiceId
      ? pendingChoices.find((choice) => choice.id === choiceId)
      : pendingChoices[0];
    if (!targetChoice) {
      throw new DomainError("home_dispatch_invalid", "The requested workspace choice is no longer pending.");
    }

    const uniqueIds = [...new Set(workspaceIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      throw new DomainError("home_dispatch_invalid", "Select at least one workspace.");
    }
    if (!targetChoice.multiple && uniqueIds.length > 1) {
      throw new DomainError("home_dispatch_invalid", "Only one workspace can be selected for this choice.");
    }

    const quickChatSettings = await preferencesManager.getQuickChatSettings();
    const resolvedWorkspaces: Workspace[] = [];
    for (const workspaceId of uniqueIds) {
      const workspace = await getWorkspace(workspaceId);
      if (!workspace || workspace.archived) {
        throw new DomainError("workspace_not_found", `Workspace not found: ${workspaceId}`);
      }
      resolvedWorkspaces.push(workspace);
    }

    const messageToSend = targetChoice.message.trim() || dispatch.prompt;
    const newlyDelegated: HomeDispatchDelegatedChat[] = [];
    for (const workspace of resolvedWorkspaces) {
      const delegated = await this.delegateToNewChat({
        dispatch,
        workspace,
        quickChatSettings,
        message: messageToSend,
        name: targetChoice.title,
        useWorktree: targetChoice.useWorktree,
        includeAttachments: targetChoice.includeAttachments,
      });
      newlyDelegated.push(delegated);
    }

    const resolvedAt = new Date().toISOString();
    const nextChoices = dispatch.workspaceChoices.map((choice) => (
      choice.id === targetChoice.id
        ? {
            ...choice,
            resolvedWorkspaceIds: uniqueIds,
            resolvedChatIds: newlyDelegated.map((item) => item.chatId),
            resolvedAt,
          }
        : choice
    ));
    const stillPending = nextChoices.some(isHomeDispatchChoicePending);

    const updated = await updateHomeDispatch(userId, dispatchId, {
      status: stillPending ? "needs_workspace" : "completed",
      delegatedChats: [...dispatch.delegatedChats, ...newlyDelegated],
      workspaceChoices: nextChoices,
      errorMessage: null,
      completedAt: stillPending ? null : resolvedAt,
    });
    if (!updated) {
      throw new DomainError("home_dispatch_not_found", "Home dispatch not found.");
    }
    if (!stillPending) {
      await this.releaseDispatchAttachments(dispatchId, dispatch.attachments);
    }
    this.emitChanged(dispatchId, userId);
    return updated.record;
  }

  async retryDispatch(dispatchId: string): Promise<HomeDispatchRecord> {
    const userId = requireCurrentUserId();
    const stored = await loadHomeDispatch(userId, dispatchId);
    if (!stored) {
      throw new DomainError("home_dispatch_not_found", "Home dispatch not found.");
    }
    if (stored.record.status !== "failed") {
      throw new DomainError("home_dispatch_invalid_state", "Only failed Home dispatches can be retried.");
    }
    const { workspace: quickChatWorkspace } = await this.requireQuickChatWorkspace();
    const updated = await updateHomeDispatch(userId, dispatchId, {
      status: "routing",
      errorMessage: null,
      workspaceChoices: [],
      completedAt: null,
    });
    if (!updated) {
      throw new DomainError("home_dispatch_not_found", "Home dispatch not found.");
    }
    this.emitChanged(dispatchId, userId);
    this.launchRouting(updated.record, quickChatWorkspace.id);
    return updated.record;
  }

  async fallbackToQuickChat(dispatchId: string): Promise<HomeDispatchRecord> {
    const userId = requireCurrentUserId();
    const stored = await loadHomeDispatch(userId, dispatchId);
    if (!stored) {
      throw new DomainError("home_dispatch_not_found", "Home dispatch not found.");
    }
    const dispatch = stored.record;
    if (dispatch.status !== "failed" && dispatch.status !== "needs_workspace") {
      throw new DomainError("home_dispatch_invalid_state", "This Home dispatch cannot be sent to Quick Chat.");
    }
    const { workspace: quickChatWorkspace, settings: quickChatSettings } = await this.requireQuickChatWorkspace();
    const pendingChoice = dispatch.workspaceChoices.find(isHomeDispatchChoicePending);
    const delegated = await this.delegateToNewChat({
      dispatch,
      workspace: quickChatWorkspace,
      quickChatSettings,
      message: pendingChoice?.message.trim() || dispatch.prompt,
      includeAttachments: true,
    });
    const resolvedAt = new Date().toISOString();
    const updated = await updateHomeDispatch(userId, dispatchId, {
      status: "completed",
      delegatedChats: [...dispatch.delegatedChats, delegated],
      workspaceChoices: dispatch.workspaceChoices.map((choice) => (
        isHomeDispatchChoicePending(choice)
          ? {
              ...choice,
              resolvedWorkspaceIds: [quickChatWorkspace.id],
              resolvedChatIds: [delegated.chatId],
              resolvedAt,
            }
          : choice
      )),
      errorMessage: null,
      fallbackToQuickChat: true,
      completedAt: resolvedAt,
    });
    if (!updated) {
      throw new DomainError("home_dispatch_not_found", "Home dispatch not found.");
    }
    await this.releaseDispatchAttachments(dispatchId, dispatch.attachments);
    this.emitChanged(dispatchId, userId);
    return updated.record;
  }

  async cancelDispatch(dispatchId: string): Promise<HomeDispatchRecord> {
    const userId = requireCurrentUserId();
    const stored = await loadHomeDispatch(userId, dispatchId);
    if (!stored) {
      throw new DomainError("home_dispatch_not_found", "Home dispatch not found.");
    }
    const dispatch = stored.record;
    if (dispatch.status !== "routing" && dispatch.status !== "needs_workspace") {
      return dispatch;
    }

    const active = this.activeRuns.get(dispatchId);
    if (active) {
      active.controller.abort();
      if (active.ephemeralChatId) {
        void chatManager.interruptChat(active.ephemeralChatId, "Home dispatch cancelled").catch(() => {});
      }
    }

    const updated = await updateHomeDispatch(userId, dispatchId, {
      status: "cancelled",
      completedAt: new Date().toISOString(),
    });
    if (!updated) {
      throw new DomainError("home_dispatch_not_found", "Home dispatch not found.");
    }
    await this.releaseDispatchAttachments(dispatchId, dispatch.attachments);
    this.emitChanged(dispatchId, userId);
    return updated.record;
  }

  async dismissDispatch(dispatchId: string): Promise<boolean> {
    const userId = requireCurrentUserId();
    const stored = await loadHomeDispatch(userId, dispatchId);
    if (!stored) return false;
    if (stored.record.status === "routing") {
      await this.cancelDispatch(dispatchId);
    }
    await this.releaseDispatchAttachments(dispatchId, stored.record.attachments);
    const deleted = await deleteHomeDispatch(userId, dispatchId);
    if (deleted) {
      this.emitDeleted(dispatchId, userId);
    }
    return deleted;
  }

  /**
   * Startup recovery: mark any orphaned `routing` dispatches for the current user as `failed`
   * and clean up lingering ephemeral chats and temp directories from an interrupted server process.
   */
  async reconcileStartupState(): Promise<number> {
    const userId = requireCurrentUserId();
    const orphaned = (await listRoutingHomeDispatches()).filter((item) => item.userId === userId);
    if (orphaned.length === 0) return 0;

    let quickChatWorkspace: Workspace | null = null;
    try {
      const settings = await preferencesManager.getQuickChatSettings();
      if (settings.workspaceId) {
        quickChatWorkspace = await getWorkspace(settings.workspaceId);
      }
    } catch {
      // Best-effort lookup for temp directory cleanup
    }

    for (const stored of orphaned) {
      if (stored.ephemeralChatId) {
        await chatManager.deleteChat(stored.ephemeralChatId).catch((error) => {
          log.warn("Failed to purge orphaned Home dispatch ephemeral chat", {
            dispatchId: stored.record.id,
            chatId: stored.ephemeralChatId,
            error: String(error),
          });
        });
      }
      if (stored.tempDir && quickChatWorkspace) {
        await cleanupEphemeralTempDirectory(
          quickChatWorkspace.executionHostBinding,
          quickChatWorkspace.directory,
          stored.tempDir,
        );
      }
      await updateHomeDispatch(userId, stored.record.id, {
        status: "failed",
        errorMessage: "Routing was interrupted when the server restarted.",
        ephemeralChatId: null,
        tempDir: null,
        completedAt: new Date().toISOString(),
      });
    }
    return orphaned.length;
  }

  private async requireQuickChatWorkspace(): Promise<{
    workspace: Workspace;
    settings: QuickChatSettings;
  }> {
    const settings = await preferencesManager.getQuickChatSettings();
    if (!settings.workspaceId) {
      throw new DomainError(
        "home_dispatch_quick_chat_unconfigured",
        "Configure a Quick Chat workspace in Settings to use automatic Home routing.",
      );
    }
    const workspace = await getWorkspace(settings.workspaceId);
    if (!workspace || workspace.archived) {
      throw new DomainError(
        "home_dispatch_quick_chat_unavailable",
        "The configured Quick Chat workspace is unavailable.",
      );
    }
    return { workspace, settings };
  }

  private launchRouting(dispatch: HomeDispatchRecord, expectedQuickChatWorkspaceId: string): void {
    const owner = requireExecutionOwnerUser();
    const controller = new AbortController();
    const run: ActiveRun = { controller };
    this.activeRuns.set(dispatch.id, run);

    void runWithExecutionOwner(owner, async () => {
      try {
        await this.executeRouting(dispatch, expectedQuickChatWorkspaceId, run);
      } catch (error) {
        log.error("Unhandled Home dispatch routing error", {
          dispatchId: dispatch.id,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (this.activeRuns.get(dispatch.id) === run) {
          this.activeRuns.delete(dispatch.id);
        }
      }
    });
  }

  private async executeRouting(
    initialDispatch: HomeDispatchRecord,
    _expectedQuickChatWorkspaceId: string,
    run: ActiveRun,
  ): Promise<void> {
    const userId = requireCurrentUserId();
    let tempDir: string | null = null;
    let ephemeralChatId: string | null = null;
    let disposeBinding: (() => void) | null = null;
    let quickChatWorkspace: Workspace | null = null;
    let quickChatSettings: QuickChatSettings | null = null;

    const runtimeState: RoutingRuntimeState = {
      delegatedChats: [...initialDispatch.delegatedChats],
      mutations: [],
      explicitSummaries: [],
      workspaceChoices: [],
    };

    try {
      const resolved = await this.requireQuickChatWorkspace();
      quickChatWorkspace = resolved.workspace;
      quickChatSettings = resolved.settings;

      run.controller.signal.throwIfAborted();

      tempDir = await createEphemeralTempDirectory(
        quickChatWorkspace.executionHostBinding,
        quickChatWorkspace.directory,
        initialDispatch.id,
      );
      await updateHomeDispatch(userId, initialDispatch.id, { tempDir });

      run.controller.signal.throwIfAborted();

      const ephemeralModel = await this.resolveWorkspaceDefaultModel(
        quickChatWorkspace,
        quickChatSettings,
      );
      const ephemeralChat = await chatManager.createChat({
        workspaceId: quickChatWorkspace.id,
        name: `Home Dispatch ${initialDispatch.id.slice(0, 8)}`,
        scope: "home_dispatch",
        directory: tempDir,
        useWorktree: false,
        prepareWorktreeOnCreate: false,
        modelProviderID: ephemeralModel.providerID,
        modelID: ephemeralModel.modelID,
        modelVariant: ephemeralModel.variant,
      });
      ephemeralChatId = ephemeralChat.config.id;
      run.ephemeralChatId = ephemeralChatId;
      await updateHomeDispatch(userId, initialDispatch.id, { ephemeralChatId });

      const { policy, providerTools } = buildHomeDispatchToolPolicy();
      const instructions = buildHomeDispatchSystemPrompt({
        quickChatWorkspace,
        userGuidance: quickChatSettings.homeRoutingGuidance,
      });

      disposeBinding = registerHomeDispatchAgent({
        chatId: ephemeralChatId,
        dispatchId: initialDispatch.id,
        instructions,
        policy,
        providerTools,
        customTools: HOME_DISPATCH_CUSTOM_TOOLS,
        onMutation: (event) => {
          runtimeState.mutations.push(event);
        },
        execute: async (wireToolName, input, signal) => {
          signal.throwIfAborted();
          return await this.executeCustomTool({
            wireToolName,
            input,
            dispatch: initialDispatch,
            quickChatSettings: quickChatSettings!,
            runtimeState,
          });
        },
      });

      if (initialDispatch.attachments.length > 0) {
        await attachmentUploadService.shareAttachments({
          fromOwnerKind: "home_dispatch",
          fromOwnerId: initialDispatch.id,
          toOwnerKind: "chat",
          toOwnerId: ephemeralChatId,
          attachments: initialDispatch.attachments,
        });
      }

      run.controller.signal.throwIfAborted();

      await chatManager.sendMessage(ephemeralChatId, {
        message: initialDispatch.prompt || "Route the attached files.",
        attachments: initialDispatch.attachments,
      });

      const settled = await chatManager.waitForChatIdle(
        ephemeralChatId,
        5 * 60_000,
        run.controller.signal,
      );

      if (run.controller.signal.aborted) {
        return;
      }

      if (settled.state.error || !["idle", "done"].includes(settled.state.status)) {
        throw new Error(settled.state.error?.message ?? `Routing session ended with status ${settled.state.status}.`);
      }

      const latest = await loadHomeDispatch(userId, initialDispatch.id);
      if (!latest || latest.record.status === "cancelled") {
        return;
      }

      const hasDelegations = runtimeState.delegatedChats.length > 0;
      const hasMutations = runtimeState.mutations.length > 0;
      const hasChoice = runtimeState.workspaceChoices.length > 0;

      if (!hasDelegations && !hasMutations && !hasChoice) {
        // Deterministic Quick Chat fallback: nothing was delegated, mutated, or asked.
        const fallbackDelegated = await this.delegateToNewChat({
          dispatch: initialDispatch,
          workspace: quickChatWorkspace,
          quickChatSettings,
          message: initialDispatch.prompt,
          includeAttachments: true,
        });
        await updateHomeDispatch(userId, initialDispatch.id, {
          status: "completed",
          delegatedChats: [fallbackDelegated],
          actions: [],
          workspaceChoices: [],
          fallbackToQuickChat: true,
          errorMessage: null,
          completedAt: new Date().toISOString(),
        });
        await this.releaseDispatchAttachments(initialDispatch.id, initialDispatch.attachments);
        this.emitChanged(initialDispatch.id, userId);
        return;
      }

      const actions = this.buildActionsSummary(runtimeState);

      if (hasChoice) {
        await updateHomeDispatch(userId, initialDispatch.id, {
          status: "needs_workspace",
          delegatedChats: runtimeState.delegatedChats,
          actions,
          workspaceChoices: runtimeState.workspaceChoices,
          errorMessage: null,
        });
        this.emitChanged(initialDispatch.id, userId);
        return;
      }

      await updateHomeDispatch(userId, initialDispatch.id, {
        status: "completed",
        delegatedChats: runtimeState.delegatedChats,
        actions,
        workspaceChoices: [],
        errorMessage: null,
        completedAt: new Date().toISOString(),
      });
      await this.releaseDispatchAttachments(initialDispatch.id, initialDispatch.attachments);
      this.emitChanged(initialDispatch.id, userId);
    } catch (error) {
      if (run.controller.signal.aborted) {
        return;
      }
      const latest = await loadHomeDispatch(userId, initialDispatch.id);
      if (!latest || latest.record.status === "cancelled") {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      log.warn("Home dispatch routing failed", {
        dispatchId: initialDispatch.id,
        error: message,
      });
      await updateHomeDispatch(userId, initialDispatch.id, {
        status: "failed",
        delegatedChats: runtimeState.delegatedChats,
        actions: this.buildActionsSummary(runtimeState),
        errorMessage: message,
        completedAt: new Date().toISOString(),
      });
      this.emitChanged(initialDispatch.id, userId);
    } finally {
      disposeBinding?.();
      if (ephemeralChatId) {
        await chatManager.deleteChat(ephemeralChatId).catch((cleanupError) => {
          log.warn("Failed to purge Home dispatch ephemeral chat", {
            dispatchId: initialDispatch.id,
            chatId: ephemeralChatId,
            error: String(cleanupError),
          });
        });
      }
      if (tempDir && quickChatWorkspace) {
        await cleanupEphemeralTempDirectory(
          quickChatWorkspace.executionHostBinding,
          quickChatWorkspace.directory,
          tempDir,
        );
      }
      await updateHomeDispatch(userId, initialDispatch.id, {
        ephemeralChatId: null,
        tempDir: null,
      }).catch(() => {});
    }
  }

  private buildActionsSummary(runtimeState: RoutingRuntimeState): HomeDispatchActionSummary[] {
    if (runtimeState.mutations.length === 0) {
      return [];
    }
    const pendingApproval = runtimeState.mutations.some((event) => event.kind === "confirmation");
    if (runtimeState.explicitSummaries.length > 0) {
      return runtimeState.explicitSummaries.map((summary) => ({
        id: crypto.randomUUID(),
        summary,
        ...(pendingApproval ? { pendingApproval: true } : {}),
      }));
    }
    const seen = new Set<string>();
    const results: HomeDispatchActionSummary[] = [];
    for (const mutation of runtimeState.mutations) {
      const summary = humanizeMutationEvent(mutation);
      const key = `${mutation.operationId ?? ""}:${summary}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        id: crypto.randomUUID(),
        summary,
        ...(mutation.operationId ? { operationId: mutation.operationId } : {}),
        ...(mutation.kind === "confirmation" ? { pendingApproval: true } : {}),
      });
    }
    return results;
  }

  private async executeCustomTool(options: {
    wireToolName: string;
    input: AutomationObject;
    dispatch: HomeDispatchRecord;
    quickChatSettings: QuickChatSettings;
    runtimeState: RoutingRuntimeState;
  }): Promise<AutomationValue> {
    const { wireToolName, input, dispatch, quickChatSettings, runtimeState } = options;

    switch (wireToolName) {
      case `custom_${CUSTOM_TOOL_IDS.delegateNewChat}`: {
        const workspaceId = normalizeText(input["workspaceId"], "workspaceId");
        const message = dispatch.attachments.length > 0 && typeof input["message"] === "string"
          ? input["message"].trim()
          : normalizeText(input["message"], "message");
        const name = typeof input["name"] === "string" && input["name"].trim().length > 0
          ? input["name"].trim()
          : undefined;
        const useWorktree = typeof input["useWorktree"] === "boolean" ? input["useWorktree"] : undefined;
        const baseBranch = typeof input["baseBranch"] === "string" && input["baseBranch"].trim().length > 0
          ? input["baseBranch"].trim()
          : undefined;

        const workspace = await getWorkspace(workspaceId);
        if (!workspace || workspace.archived) {
          throw new DomainError("workspace_not_found", `Workspace not found or archived: ${workspaceId}`);
        }
        const delegated = await this.delegateToNewChat({
          dispatch,
          workspace,
          quickChatSettings,
          message,
          name,
          useWorktree,
          baseBranch,
          includeAttachments: true,
        });
        runtimeState.delegatedChats.push(delegated);
        return {
          chatId: delegated.chatId,
          chatName: delegated.title,
          workspaceId: delegated.workspaceId,
          workspaceName: delegated.workspaceName,
        };
      }

      case `custom_${CUSTOM_TOOL_IDS.delegateExistingChat}`: {
        const chatId = normalizeText(input["chatId"], "chatId");
        const message = dispatch.attachments.length > 0 && typeof input["message"] === "string"
          ? input["message"].trim()
          : normalizeText(input["message"], "message");
        const chat = await chatManager.getChatSummary(chatId);
        if (!chat || chat.config.scope !== "workspace") {
          throw new DomainError("chat_not_found", `Standalone chat not found: ${chatId}`);
        }
        const workspaceId = getChatWorkspaceId(chat);
        const workspace = workspaceId ? await getWorkspace(workspaceId) : null;
        if (dispatch.attachments.length > 0) {
          await attachmentUploadService.shareAttachments({
            fromOwnerKind: "home_dispatch",
            fromOwnerId: dispatch.id,
            toOwnerKind: "chat",
            toOwnerId: chatId,
            attachments: dispatch.attachments,
          });
        }
        await chatManager.sendMessage(chatId, {
          message,
          attachments: dispatch.attachments,
        });
        const delegated: HomeDispatchDelegatedChat = {
          chatId: chat.config.id,
          title: chat.config.name,
          workspaceId: workspace?.id ?? workspaceId,
          workspaceName: workspace?.name ?? "Workspace",
          isNew: false,
        };
        runtimeState.delegatedChats.push(delegated);
        return {
          chatId: delegated.chatId,
          chatName: delegated.title,
          workspaceId: delegated.workspaceId,
          workspaceName: delegated.workspaceName,
        };
      }

      case `custom_${CUSTOM_TOOL_IDS.chooseWorkspace}`: {
        const rawIds = Array.isArray(input["workspaceIds"]) ? input["workspaceIds"] : [];
        const message = dispatch.attachments.length > 0 && typeof input["message"] === "string"
          ? input["message"].trim()
          : normalizeText(input["message"], "message");
        const multiple = input["multiple"] === true;
        const allWorkspaces = await listWorkspaces();
        const activeById = new Map(
          allWorkspaces.filter((workspace) => !workspace.archived).map((workspace) => [workspace.id, workspace]),
        );
        const validIds: string[] = [];
        const seen = new Set<string>();
        for (const raw of rawIds) {
          if (typeof raw !== "string") continue;
          const id = raw.trim();
          if (!id || seen.has(id) || !activeById.has(id)) continue;
          seen.add(id);
          validIds.push(id);
        }
        if (validIds.length === 0) {
          throw new DomainError(
            "home_dispatch_invalid",
            "chooseWorkspace requires at least one valid active workspaceId.",
          );
        }
        runtimeState.workspaceChoices.push({
          id: crypto.randomUUID(),
          workspaceIds: validIds,
          multiple,
          message,
          includeAttachments: dispatch.attachments.length > 0,
        });
        return {
          recorded: true,
          candidateCount: validIds.length,
        };
      }

      case `custom_${CUSTOM_TOOL_IDS.completeAction}`: {
        const summary = normalizeText(input["summary"], "summary");
        runtimeState.explicitSummaries.push(summary);
        return { recorded: true };
      }

      default:
        throw new DomainError("control_tool_unavailable", `Unknown Home dispatch tool: ${wireToolName}`);
    }
  }

  private async delegateToNewChat(options: {
    dispatch: HomeDispatchRecord;
    workspace: Workspace;
    quickChatSettings: QuickChatSettings;
    message: string;
    name?: string;
    useWorktree?: boolean;
    baseBranch?: string;
    includeAttachments?: boolean;
  }): Promise<HomeDispatchDelegatedChat> {
    const {
      dispatch,
      workspace,
      quickChatSettings,
      message,
      name,
      useWorktree,
      baseBranch,
      includeAttachments = true,
    } = options;
    const isQuickChatWorkspace = workspace.id === quickChatSettings.workspaceId;
    const model = await this.resolveWorkspaceDefaultModel(workspace, quickChatSettings);
    const chat = await chatManager.createChat({
      workspaceId: workspace.id,
      ...(name ? { name } : {}),
      modelProviderID: model.providerID,
      modelID: model.modelID,
      modelVariant: model.variant,
      ...(useWorktree !== undefined
        ? { useWorktree }
        : isQuickChatWorkspace
          ? { useWorktree: quickChatSettings.useWorktree }
          : {}),
      ...(baseBranch ? { baseBranch } : {}),
    });

    const attachmentsToSend = includeAttachments ? dispatch.attachments : [];
    if (attachmentsToSend.length > 0) {
      await attachmentUploadService.shareAttachments({
        fromOwnerKind: "home_dispatch",
        fromOwnerId: dispatch.id,
        toOwnerKind: "chat",
        toOwnerId: chat.config.id,
        attachments: attachmentsToSend,
      });
    }

    await chatManager.sendMessage(chat.config.id, {
      message,
      attachments: attachmentsToSend,
    });

    return {
      chatId: chat.config.id,
      title: chat.config.name,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      isNew: true,
    };
  }

  private async resolveWorkspaceDefaultModel(
    workspace: Workspace,
    quickChatSettings: QuickChatSettings,
  ): Promise<ModelConfig> {
    if (workspace.id === quickChatSettings.workspaceId && quickChatSettings.model) {
      return {
        providerID: quickChatSettings.model.providerID,
        modelID: quickChatSettings.model.modelID,
        variant: quickChatSettings.model.variant ?? "",
      };
    }

    const [recent, models] = await Promise.all([
      chatManager.getMostRecentWorkspaceChatModel(workspace.id).catch(() => null),
      getModelsForWorkspace(workspace.id, workspace),
    ]);

    const defaultVariant = (variants?: readonly string[]): string => {
      if (!variants || variants.length === 0) return "";
      return variants.includes("") ? "" : (variants[0] ?? "");
    };

    if (recent?.model) {
      const candidate = recent.model;
      const matched = models.find(
        (entry) => entry.connected && entry.providerID === candidate.providerID && entry.modelID === candidate.modelID,
      );
      if (matched) {
        const variantSupported = !matched.variants?.length
          ? !candidate.variant
          : matched.variants.includes(candidate.variant);
        return {
          providerID: matched.providerID,
          modelID: matched.modelID,
          variant: variantSupported ? (candidate.variant || defaultVariant(matched.variants)) : defaultVariant(matched.variants),
        };
      }
    }

    const fallback = models.find((entry) => entry.connected);
    if (!fallback) {
      throw new DomainError(
        "home_dispatch_invalid",
        `No connected model is available for workspace "${workspace.name}".`,
      );
    }
    return {
      providerID: fallback.providerID,
      modelID: fallback.modelID,
      variant: defaultVariant(fallback.variants),
    };
  }

  private async releaseDispatchAttachments(
    dispatchId: string,
    attachments: readonly MessageAttachment[],
  ): Promise<void> {
    if (attachments.length === 0) return;
    await attachmentUploadService.releaseOwnerAttachments("home_dispatch", dispatchId, attachments).catch((error) => {
      log.warn("Failed to release Home dispatch attachments", {
        dispatchId,
        error: String(error),
      });
    });
  }

  private emitChanged(id: string, userId: string): void {
    homeDispatchEventEmitter.emit({
      type: "home-dispatch.changed",
      dispatchId: id,
      timestamp: new Date().toISOString(),
    }, { userId });
  }

  private emitDeleted(id: string, userId: string): void {
    homeDispatchEventEmitter.emit({
      type: "home-dispatch.deleted",
      dispatchId: id,
      timestamp: new Date().toISOString(),
    }, { userId });
  }
}

export const homeDispatchService = new HomeDispatchService();
