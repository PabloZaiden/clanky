/**
 * Shared creation defaults and confirmation-frozen create/message/open intent.
 */
import { z } from "zod";
import { DomainError } from "../domain/domain-error";
import { CreateChatRequestSchema, CreateExecutionHostChatRequestSchema } from "@/contracts/schemas/chat";
import { RecentExecutionHostModelResponseSchema } from "@/contracts/schemas/execution-host";
import { CreateWorkspaceRequestSchema } from "@/contracts/schemas/workspace";
import { ModelConfigSchema, ModelInfoSchema, RecentWorkspaceModelResponseSchema, type ModelConfig } from "@/contracts/schemas/model";
import { DEFAULT_CHAT_CONFIG } from "@/shared/chat";
import type { DirectToolInput } from "./control-tool-contracts";
import { directRecord, ControlToolContext } from "./control-tool-context";
import type { OperationResult } from "./clanky-operation-service";
import type { ConfirmedWriteExecutor } from "./control-actions";
import { createLogger } from "@pablozaiden/webapp/server";
import { createAgentSettings, getHarnessAdapterForProvider, isAgentProvider } from "@/shared/settings";

const log = createLogger("core:voice-direct-creation");
const ModelsSchema = z.array(ModelInfoSchema);
const HostProvidersSchema = z.object({
  providers: z.array(z.object({
    providerID: z.string(),
    available: z.boolean(),
  })),
});
type Models = z.infer<typeof ModelsSchema>;

function getDefaultVariant(variants?: readonly string[]): string {
  if (!variants || variants.length === 0) return "";
  return variants.includes("") ? "" : (variants[0] ?? "");
}

function matchConnectedModel(
  models: Models,
  candidate: ModelConfig,
  options?: { allowVariantFallback?: boolean },
): ModelConfig | null {
  const available = models.find(
    (entry) => entry.providerID === candidate.providerID && entry.modelID === candidate.modelID && entry.connected,
  );
  if (!available) return null;
  const variantSupported = !available.variants?.length
    ? !candidate.variant
    : available.variants.includes(candidate.variant);
  if (!variantSupported) {
    if (!options?.allowVariantFallback) return null;
    return {
      providerID: available.providerID,
      modelID: available.modelID,
      variant: getDefaultVariant(available.variants),
    };
  }
  return {
    providerID: available.providerID,
    modelID: available.modelID,
    variant: candidate.variant || getDefaultVariant(available.variants),
  };
}

function chooseExplicitModel(models: Models, preference: ModelConfig): ModelConfig {
  const matched = matchConnectedModel(models, preference);
  if (!matched) {
    throw new DomainError("voice_model_preference_unavailable", "The requested model is unavailable. Choose an available model explicitly.", {
      details: { models: models.filter((model) => model.connected).slice(0, 8).map(({ providerID, modelID }) => ({ providerID, modelID })) },
    });
  }
  return matched;
}

function chooseDefaultModel(models: Models, candidates: ReadonlyArray<ModelConfig | null | undefined>): ModelConfig {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const matched = matchConnectedModel(models, candidate, { allowVariantFallback: true });
    if (matched) return matched;
  }
  const fallback = models.find((entry) => entry.connected);
  if (!fallback) throw new DomainError("voice_model_required", "No connected model is available for this target.");
  return {
    providerID: fallback.providerID,
    modelID: fallback.modelID,
    variant: getDefaultVariant(fallback.variants),
  };
}

async function afterChatCreation(options: {
  context: ControlToolContext; input: DirectToolInput<"clanky_create_chat">;
  created: OperationResult; executeWrite: ConfirmedWriteExecutor;
}): Promise<OperationResult> {
  const { context, input, created, executeWrite } = options;
  let sent: Record<string, unknown> | null = null;
  let opened: unknown = null;
  const id = directRecord(created.data)["id"];
  if (typeof id !== "string") return {
    ...created, ok: false, code: "voice_created_reference_unavailable", completion: "outcome_unknown",
    data: { creation: created.data, message: { completion: "not_executed" }, open: { completion: "not_executed" } },
  };
  try {
    if (input.initialMessage) {
      sent = directRecord(await context.execute({
        operationId: "POST /api/chats/:id/messages", parameters: { id },
        body: { message: input.initialMessage, attachments: [] },
      }, executeWrite));
      if (sent["ok"] !== true) return {
        ...created, ok: false, code: "voice_creation_partial",
        data: { creation: created.data, message: sent, open: { completion: "not_executed" } },
      };
    }
    if (input.open) opened = await context.options.actions.uiAction({ type: "open_chat", chatId: id }, context.options.requestId);
    return {
      ...created, ...(opened && directRecord(opened)["status"] === "failed" ? { ok: false, code: "voice_creation_partial" } : {}),
      data: { creation: created.data, message: sent, open: opened },
    };
  } catch (error) {
    log.error("Chat created but follow-on intent failed", { id, error: String(error) });
    return {
      ...created, ok: false, code: "voice_creation_partial",
      data: {
        creation: created.data,
        message: sent ?? { completion: input.initialMessage ? "outcome_unknown" : "not_executed" },
        open: opened ?? { completion: "not_executed" },
      },
    };
  }
}

export async function directCreateChat(context: ControlToolContext, input: DirectToolInput<"clanky_create_chat">): Promise<unknown> {
  if (input.parentChat && input.open) {
    throw new DomainError(
      "voice_subagent_open_unsupported",
      "Subagent chats cannot be opened as standalone chats; inspect them in the parent chat's Activity view.",
    );
  }
  const workspaceTarget = input.workspace ?? (input.host ? null : context.options.origin?.workspaceId);
  if (Boolean(workspaceTarget) === Boolean(input.host)) {
    throw new DomainError("voice_creation_target_required", "Choose exactly one workspace or execution host.");
  }
  const parentChatId = input.parentChat
    ? String((await context.resolve("chat", input.parentChat))["id"])
    : undefined;
  let operationId = "POST /api/chats";
  let parameters: Record<string, string> = {};
  let body: unknown;
  const hasRepositoryBases = Boolean(input.repositoryBases?.length);
  const repositoryBases = input.repositoryBases?.map(({ repository, ref, identity, useSelectedBranch }) => ({
    repository,
    ref,
    ...(identity !== null ? { identity } : {}),
    ...(useSelectedBranch !== null ? { useSelectedBranch } : {}),
  }));
  const agentConfig = input.agentConfig
    ? {
        ...(input.agentConfig.path !== null ? { path: input.agentConfig.path } : {}),
        ...(input.agentConfig.automationRunId !== null ? { automationRunId: input.agentConfig.automationRunId } : {}),
        ...(input.agentConfig.automationStep !== null ? { automationStep: input.agentConfig.automationStep } : {}),
      }
    : undefined;
  if (workspaceTarget) {
    const workspaceId = String((await context.resolve("workspace", workspaceTarget))["id"]);
    const modelQuery: Record<string, string> = input.adapter
      ? { workspaceId, adapter: input.adapter }
      : { workspaceId };
    const [workspace, rawModels, rawRecent, rawAgents] = await Promise.all([
      context.readExact("GET /api/workspaces/:id", { id: workspaceId }),
      context.readExact("GET /api/models", {}, { query: modelQuery }),
      input.model
        ? Promise.resolve(null)
        : context.readExact("GET /api/models/recent", {}, { query: modelQuery }),
      !input.model && input.agentConfig?.path
        ? context.readExact("GET /api/workspaces/:id/agents", { id: workspaceId }).catch(() => null)
        : Promise.resolve(null),
    ]);
    const owned = directRecord(workspace);
    const models = ModelsSchema.parse(rawModels);
    const recentModel = rawRecent ? RecentWorkspaceModelResponseSchema.parse(rawRecent).recent?.model ?? null : null;
    const originModel = context.options.origin?.workspaceId === workspaceId
      ? context.options.origin.defaultModel ?? null
      : null;
    let agentDefaultModel: z.infer<typeof ModelConfigSchema> | null = null;
    if (rawAgents && input.agentConfig?.path) {
      const requested = input.agentConfig.path.replace(/^\.\//, "");
      const agentList = z.object({
        agents: z.array(z.object({
          path: z.string(),
          model: ModelConfigSchema.optional(),
        })),
      }).safeParse(rawAgents);
      if (agentList.success) {
        const matched = agentList.data.agents.find((entry) =>
          entry.path === requested
          || entry.path === `.clanky/agents/${requested}`
          || entry.path === `.clanky/agents/${requested}.json`,
        );
        if (matched?.model) {
          agentDefaultModel = matched.model;
        }
      }
    }
    const model = input.model
      ? chooseExplicitModel(models, input.model)
      : chooseDefaultModel(models, [agentDefaultModel, recentModel, originModel]);
    const multiGit = owned["workspaceType"] === "multi-git";
    const worktreesAllowed = (owned["workspaceType"] === "git" || multiGit) && owned["allowWorktrees"] !== false;
    if (input.useWorktree === true && !worktreesAllowed) {
      throw new DomainError("voice_worktree_unavailable", "Worktrees are unavailable for this workspace.");
    }
    const useWorktree = multiGit ? (input.useWorktree ?? true) : input.useWorktree ?? (worktreesAllowed && DEFAULT_CHAT_CONFIG.useWorktree);
    let baseBranch = input.baseBranch;
    if (useWorktree && !multiGit) {
      const branches = z.object({
        currentBranch: z.string(),
        branches: z.array(z.object({ name: z.string() })),
      }).parse(await context.readExact("GET /api/git/branches", {}, { query: { workspaceId } }));
      baseBranch ??= branches.currentBranch || null;
      if (!baseBranch || !branches.branches.some((branch) => branch.name === baseBranch)) {
        throw new DomainError("voice_branch_required", "Choose a valid branch on the workspace host.");
      }
    }
    body = CreateChatRequestSchema.parse({
      workspaceId, ...(input.adapter ? { adapter: input.adapter } : {}), model, useWorktree, startWithPlan: input.startWithPlan, ...(input.name ? { name: input.name } : {}),
      ...(parentChatId ? { parentChatId } : {}),
      ...(baseBranch ? { baseBranch } : {}), ...(input.directory ? { directory: input.directory } : {}),
      ...(hasRepositoryBases ? { repositoryBases } : {}),
      ...(agentConfig ? { agentConfig } : {}),
    });
  } else {
    if (!input.directory) throw new DomainError("voice_directory_required", "Choose the directory on the selected execution host.");
    if (input.useWorktree || input.baseBranch || hasRepositoryBases) throw new DomainError("voice_host_chat_worktree_unsupported", "A direct-host chat has no workspace worktree settings.");
    const host = await context.host(input.host!);
    parameters = { kind: host.ref.kind, id: host.id };
    const preferred = host["preferredModel"] ? ModelConfigSchema.parse(host["preferredModel"]) : null;
    const rawHostRecent = input.model
      ? null
      : await context.readExact("GET /api/execution-hosts/:kind/:id/recent-chat-model", parameters).catch(() => null);
    const hostRecent = rawHostRecent
      ? RecentExecutionHostModelResponseSchema.parse(rawHostRecent).recent
      : null;
    let recentAdapter: ReturnType<typeof getHarnessAdapterForProvider> | null = null;
    if (!input.adapter && hostRecent && isAgentProvider(hostRecent.provider)) {
      const rawProviders = await context.readExact("POST /api/execution-hosts/:kind/:id/chat-providers", parameters, {
        body: {},
      }).catch(() => null);
      const providers = rawProviders ? HostProvidersSchema.parse(rawProviders).providers : [];
      if (providers.some((entry) => entry.providerID === hostRecent.provider && entry.available)) {
        recentAdapter = getHarnessAdapterForProvider(hostRecent.provider);
      }
    }
    const adapter = input.adapter
      ?? recentAdapter
      ?? (preferred && isAgentProvider(preferred.providerID)
        ? getHarnessAdapterForProvider(preferred.providerID)
        : null);
    if (!adapter) throw new DomainError("voice_adapter_required", "Choose a native adapter or configure the host's preferred harness.");
    const { provider: providerID } = createAgentSettings(adapter);
    const models = ModelsSchema.parse(await context.readExact("POST /api/execution-hosts/:kind/:id/chat-models", parameters, {
      body: { providerID, directory: input.directory },
    }));
    const recentModel = hostRecent?.provider === providerID ? hostRecent.model : null;
    const preferredModel = preferred && preferred.providerID === providerID
      ? { ...preferred, providerID: models.find((model) => model.modelID === preferred.modelID)?.providerID ?? preferred.providerID }
      : preferred;
    const model = input.model
      ? chooseExplicitModel(models, input.model)
      : chooseDefaultModel(models, [recentModel, preferredModel]);
    body = CreateExecutionHostChatRequestSchema.parse({
      adapter, directory: input.directory, model,
      startWithPlan: input.startWithPlan, ...(input.name ? { name: input.name } : {}),
      ...(parentChatId ? { parentChatId } : {}),
      ...(agentConfig ? { agentConfig } : {}),
    });
    operationId = "POST /api/execution-hosts/:kind/:id/chats";
  }
  const compound = Boolean(input.initialMessage || input.open);
  const description = compound
    ? (input.confirmationDescription && input.afterCreationDescription
        ? `${input.confirmationDescription} ${input.afterCreationDescription}`
        : null)
    : input.confirmationDescription;
  return await context.execute({
    operationId, parameters, body, confirmationDescription: description,
    ...(compound ? { afterConfirmed: async (created: OperationResult, executeWrite: ConfirmedWriteExecutor) =>
      await afterChatCreation({ context, input, created, executeWrite }) } : {}),
  });
}

export async function directCreateWorkspace(context: ControlToolContext, input: DirectToolInput<"clanky_create_workspace">): Promise<unknown> {
  const host = await context.host(input.host);
  const body = CreateWorkspaceRequestSchema.parse({
    name: input.name, directory: input.directory, executionHost: host.ref,
    serverSettings: { agent: input.agent }, workspaceType: input.workspaceType,
    ...(input.description !== null ? { description: input.description } : {}),
    ...(input.allowWorktrees !== null ? { allowWorktrees: input.allowWorktrees } : {}),
    ...(input.allowClankyContext !== null ? { allowClankyContext: input.allowClankyContext } : {}),
  });
  return await context.execute({ operationId: "POST /api/workspaces", body, confirmationDescription: input.confirmationDescription });
}
