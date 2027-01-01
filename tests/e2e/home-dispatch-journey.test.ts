import { expect, test } from "bun:test";
import { E2EApplication } from "./support/application";
import { createLocalWorkspace } from "./support/local-chat";
import { pollUntil } from "./support/polling";
import { waitForIdleSnapshot } from "./support/chat-snapshot";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface HomeDispatchRecord {
  id: string;
  status: "routing" | "needs_workspace" | "completed" | "failed" | "cancelled";
  fallbackToQuickChat: boolean;
  errorMessage: string | null;
  delegatedChats: Array<{
    chatId: string;
    workspaceId: string;
    workspaceName: string;
    title: string;
    isNew: boolean;
  }>;
}

test("Home auto-routing delegates a prompt to a target workspace chat", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();

    const { workspace: quickWorkspace, connected: quickModel } = await createLocalWorkspace(application, {
      name: "Quick Personal",
      description: "General personal notes and quick questions",
      adapter: "copilot",
      provider: "copilot",
      allowClankyContext: false,
    });
    const { workspace: alphaWorkspace } = await createLocalWorkspace(application, {
      name: "Project Alpha",
      description: "Billing API, invoices, and customer subscription webhooks",
      adapter: "copilot",
      provider: "copilot",
      allowClankyContext: false,
    });

    await application.json("/api/preferences/quick-chat", {
      method: "PUT",
      body: JSON.stringify({
        workspaceId: quickWorkspace.id,
        model: { providerID: quickModel.providerID, modelID: quickModel.modelID, variant: "" },
        useWorktree: false,
      }),
    });

    const dispatch = (await application.json<{ dispatch: HomeDispatchRecord }>(
      "/api/home-dispatches",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: `Fix Alpha bug.\nControl request: ${JSON.stringify([
            { name: "clanky_list_workspaces", input: { cursor: null, limit: null } },
            {
              name: "custom_home_delegate_new_chat",
              input: {
                workspaceId: alphaWorkspace.id,
                message: "Fix the billing bug in Project Alpha.",
                name: "Alpha billing fix",
                useWorktree: null,
                baseBranch: null,
              },
            },
          ])}`,
          originClientId: "test-client-1",
        }),
      },
      201,
    )).data.dispatch;

    const settled = await pollUntil(
      async (signal) => (await application.json<{ dispatch: HomeDispatchRecord }>(
        `/api/home-dispatches/${encodeURIComponent(dispatch.id)}`,
        { signal },
      )).data.dispatch,
      (value) => value.status === "completed" || value.status === "failed",
      {
        description: "Home delegation completion",
        timeoutMs: LIFECYCLE_TIMEOUT_MS,
        formatLastObserved: (value) => `${value.status}: ${value.errorMessage ?? "ok"}`,
      },
    );
    expect(settled.status).toBe("completed");
    expect(settled.fallbackToQuickChat).toBe(false);
    expect(settled.delegatedChats).toHaveLength(1);
    expect(settled.delegatedChats[0]).toMatchObject({
      workspaceId: alphaWorkspace.id,
      workspaceName: "Project Alpha",
      title: "Alpha billing fix",
      isNew: true,
    });

    const alphaChatId = settled.delegatedChats[0]!.chatId;
    const alphaSnapshot = await waitForIdleSnapshot(application, alphaChatId, "delegated Alpha chat idle");
    const alphaUserMessage = alphaSnapshot.transcript.messages.find((entry) => entry.role === "user");
    expect(alphaUserMessage?.content).toBe("Fix the billing bug in Project Alpha.");
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
