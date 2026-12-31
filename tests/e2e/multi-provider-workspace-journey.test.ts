import { expect, test } from "bun:test";
import { E2EApplication } from "./support/application";
import { pollUntil } from "./support/polling";
import { installExternalCodexProvider } from "./support/provider";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface ModelInfo {
  providerID: string;
  modelID: string;
  connected: boolean;
}

interface WorkspaceResponse {
  id: string;
  name: string;
  serverSettings: {
    agent: { adapter: string; provider: string };
    agents?: Array<{ adapter: string; provider: string }>;
  };
}

interface ChatResponse {
  config: {
    id: string;
    name: string;
    model: { providerID: string; modelID: string; variant: string };
    source?: { kind: string; workspaceId?: string; adapter?: string };
  };
  state: {
    status: string;
    session?: { binding?: { adapter: string } };
  };
}

interface SubscriptionLimitsResponse {
  supported: boolean;
  limits: { items: Array<{ label: string; usedPercent?: number }> } | null;
  providers?: Array<{
    adapter: string;
    provider: string;
    supported: boolean;
    limits: { items: Array<{ label: string; usedPercent?: number }> } | null;
  }>;
}

async function waitForIdle(application: E2EApplication, chatId: string, description: string): Promise<ChatResponse> {
  const result = await pollUntil(
    async (signal) => (await application.json<ChatResponse>(`/api/chats/${chatId}`, { signal })).data,
    (chat) => ["idle", "failed", "stopped"].includes(chat.state.status),
    { description, timeoutMs: LIFECYCLE_TIMEOUT_MS },
  );
  expect(result.state.status).toBe("idle");
  return result;
}

test("multi-provider workspace runs chats on multiple enabled providers, locks chat provider, and keeps existing chats working after disabling a provider", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();

    const localHost = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!localHost) throw new Error("Local execution host unavailable");

    // 1. Create a multi-provider workspace (default: copilot, enabled: copilot + codex)
    const workspace = (await application.json<WorkspaceResponse>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Multi-provider project",
        directory: application.runDirectory,
        executionHost: localHost.ref,
        workspaceType: "directory",
        allowWorktrees: false,
        allowClankyContext: false,
        serverSettings: {
          agent: { adapter: "copilot", provider: "copilot" },
          agents: [
            { adapter: "copilot", provider: "copilot" },
            { adapter: "codex", provider: "codex" },
          ],
        },
      }),
    }, 201)).data;

    expect(workspace.serverSettings.agent).toEqual({ adapter: "copilot", provider: "copilot" });
    expect(workspace.serverSettings.agents).toEqual([
      { adapter: "copilot", provider: "copilot" },
      { adapter: "codex", provider: "codex" },
    ]);

    // Verify sanitized workspace list and detail reads preserve enabled agents
    const listedWorkspaces = (await application.json<WorkspaceResponse[]>("/api/workspaces")).data;
    expect(listedWorkspaces.find((entry) => entry.id === workspace.id)?.serverSettings.agents).toEqual([
      { adapter: "copilot", provider: "copilot" },
      { adapter: "codex", provider: "codex" },
    ]);
    const fetchedWorkspace = (await application.json<WorkspaceResponse>(`/api/workspaces/${workspace.id}`)).data;
    expect(fetchedWorkspace.serverSettings.agents).toEqual([
      { adapter: "copilot", provider: "copilot" },
      { adapter: "codex", provider: "codex" },
    ]);

    // 2. Test connection validates all enabled providers
    const testResult = (await application.json<{ success: boolean }>(
      `/api/workspaces/${workspace.id}/server-settings/test`,
      { method: "POST", body: JSON.stringify({}) },
    )).data;
    expect(testResult.success).toBe(true);

    // 3. Per-adapter model discovery & rejection of unenabled adapters
    const copilotModels = (await application.json<ModelInfo[]>(
      `/api/models?workspaceId=${workspace.id}`,
    )).data.filter((model) => model.connected);
    const codexModels = (await application.json<ModelInfo[]>(
      `/api/models?workspaceId=${workspace.id}&adapter=codex`,
    )).data.filter((model) => model.connected);
    expect(copilotModels.length).toBeGreaterThan(0);
    expect(codexModels.length).toBeGreaterThan(0);

    const copilotModel = copilotModels[0]!;
    const codexModel = codexModels[0]!;
    expect(codexModel.providerID).not.toBe(copilotModel.providerID);

    const unenabledRefresh = await application.json<{ error?: string }>(
      `/api/workspaces/${workspace.id}/subscription-limits/refresh?adapter=claude`,
      { method: "POST" },
      400,
    );
    expect(unenabledRefresh.data.error).toBe("workspace_provider_not_enabled");

    // 4. Per-provider subscription limits
    const initialLimits = (await application.json<SubscriptionLimitsResponse>(
      `/api/workspaces/${workspace.id}/subscription-limits`,
    )).data;
    expect(initialLimits.providers?.map((entry) => entry.adapter)).toEqual(["copilot", "codex"]);

    const refreshedCodexLimits = (await application.json<SubscriptionLimitsResponse>(
      `/api/workspaces/${workspace.id}/subscription-limits/refresh?adapter=codex`,
      { method: "POST" },
    )).data;
    expect(refreshedCodexLimits.limits?.items).toEqual([
      expect.objectContaining({ label: "5-hour", usedPercent: 35 }),
      expect.objectContaining({ label: "Weekly", usedPercent: 12 }),
    ]);

    const refreshedCopilotLimits = (await application.json<SubscriptionLimitsResponse>(
      `/api/workspaces/${workspace.id}/subscription-limits/refresh?adapter=copilot`,
      { method: "POST" },
    )).data;
    expect(refreshedCopilotLimits.limits?.items).toEqual([
      expect.objectContaining({ label: "Premium requests", usedPercent: 35 }),
      expect.objectContaining({ label: "Code review", usedPercent: 20 }),
    ]);

    const cachedBothLimits = (await application.json<SubscriptionLimitsResponse>(
      `/api/workspaces/${workspace.id}/subscription-limits`,
    )).data;
    expect(cachedBothLimits.providers?.find((entry) => entry.adapter === "copilot")?.limits?.items.length).toBe(2);
    expect(cachedBothLimits.providers?.find((entry) => entry.adapter === "codex")?.limits?.items.length).toBe(2);

    // 5. Create chats on both providers and verify independent execution
    const copilotChat = (await application.json<ChatResponse>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Copilot chat",
        workspaceId: workspace.id,
        useWorktree: false,
        model: { providerID: copilotModel.providerID, modelID: copilotModel.modelID, variant: "" },
      }),
    }, 201)).data;
    expect(copilotChat.config.source?.adapter).toBe("copilot");

    const codexChat = (await application.json<ChatResponse>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Codex chat",
        workspaceId: workspace.id,
        adapter: "codex",
        useWorktree: false,
        model: { providerID: codexModel.providerID, modelID: codexModel.modelID, variant: "" },
      }),
    }, 201)).data;
    expect(codexChat.config.source?.adapter).toBe("codex");

    await application.json(`/api/chats/${copilotChat.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Say hello from copilot" }),
    });
    const idleCopilot = await waitForIdle(application, copilotChat.config.id, "copilot chat reply");
    expect(idleCopilot.state.session?.binding?.adapter).toBe("copilot");

    await application.json(`/api/chats/${codexChat.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Say hello from codex" }),
    });
    const idleCodex = await waitForIdle(application, codexChat.config.id, "codex chat reply");
    expect(idleCodex.state.session?.binding?.adapter).toBe("codex");

    // Per-adapter recent model lookup
    const recentCopilot = (await application.json<{ recent: { model: { providerID: string; modelID: string } } | null }>(
      `/api/models/recent?workspaceId=${workspace.id}&adapter=copilot`,
    )).data;
    const recentCodex = (await application.json<{ recent: { model: { providerID: string; modelID: string } } | null }>(
      `/api/models/recent?workspaceId=${workspace.id}&adapter=codex`,
    )).data;
    expect(recentCopilot.recent?.model.modelID).toBe(copilotModel.modelID);
    expect(recentCodex.recent?.model.modelID).toBe(codexModel.modelID);

    // 6. Enforce chat provider immutability: reject cross-provider model switch & unenabled adapter on create
    const rejectedCreate = await application.json<{ error?: string }>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Disabled provider chat",
        workspaceId: workspace.id,
        adapter: "claude",
        useWorktree: false,
        model: { providerID: copilotModel.providerID, modelID: copilotModel.modelID, variant: "" },
      }),
    }, 400);
    expect(rejectedCreate.data.error).toBe("workspace_provider_not_enabled");

    const rejectedSwitch = await application.json<{ error?: string }>(`/api/chats/${codexChat.config.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        model: { providerID: copilotModel.providerID, modelID: copilotModel.modelID, variant: "" },
      }),
    }, 400);
    expect(rejectedSwitch.data.error).toBeDefined();

    // New chat here inherits codex adapter
    const forkedCodexChat = (await application.json<ChatResponse>(
      `/api/chats/${codexChat.config.id}/new-here`,
      { method: "POST" },
      201,
    )).data;
    expect(forkedCodexChat.config.source?.adapter).toBe("codex");

    // 7. Disable codex on workspace: block new codex chats, keep existing codex chat working
    const updatedWorkspace = (await application.json<WorkspaceResponse>(`/api/workspaces/${workspace.id}`, {
      method: "PUT",
      body: JSON.stringify({
        serverSettings: {
          agent: { adapter: "copilot", provider: "copilot" },
          agents: [{ adapter: "copilot", provider: "copilot" }],
        },
      }),
    })).data;
    expect(updatedWorkspace.serverSettings.agent).toEqual({ adapter: "copilot", provider: "copilot" });
    expect(updatedWorkspace.serverSettings.agents).toBeUndefined();

    const blockedNewCodex = await application.json<{ error?: string }>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Should fail after disabling codex",
        workspaceId: workspace.id,
        adapter: "codex",
        useWorktree: false,
        model: { providerID: codexModel.providerID, modelID: codexModel.modelID, variant: "" },
      }),
    }, 400);
    expect(blockedNewCodex.data.error).toBe("workspace_provider_not_enabled");

    // Existing codex chat still discovers its models and runs cleanly!
    const existingCodexModels = (await application.json<ModelInfo[]>(
      `/api/models?workspaceId=${workspace.id}&adapter=codex`,
    )).data.filter((model) => model.connected);
    expect(existingCodexModels.length).toBeGreaterThan(0);

    await application.json(`/api/chats/${codexChat.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Continue after workspace disabled codex" }),
    });
    const continuedCodex = await waitForIdle(application, codexChat.config.id, "continued codex chat after disable");
    expect(continuedCodex.state.session?.binding?.adapter).toBe("codex");

    // 8. Legacy single-provider workspace compatibility (no `agents` field supplied)
    const legacyWorkspace = (await application.json<WorkspaceResponse>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Legacy single-provider project",
        directory: application.runDirectory,
        executionHost: localHost.ref,
        workspaceType: "directory",
        allowWorktrees: false,
        allowClankyContext: false,
        serverSettings: {
          agent: { adapter: "copilot", provider: "copilot" },
        },
      }),
    }, 201)).data;
    const legacyLimits = (await application.json<SubscriptionLimitsResponse>(
      `/api/workspaces/${legacyWorkspace.id}/subscription-limits`,
    )).data;
    expect(legacyLimits).toEqual({ supported: true, limits: null });
  } finally {
    await application.cleanup();
  }
}, LIFECYCLE_TIMEOUT_MS);
