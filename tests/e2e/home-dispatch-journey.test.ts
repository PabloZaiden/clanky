import { expect, test } from "bun:test";
import { E2EApplication } from "./support/application";
import { createLocalWorkspace } from "./support/local-chat";
import { pollUntil } from "./support/polling";
import { waitForIdleSnapshot } from "./support/chat-snapshot";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface HomeDispatchRecord {
  id: string;
  status: "routing" | "needs_workspace" | "completed" | "failed" | "cancelled";
  prompt: string;
  originClientId: string | null;
  fallbackToQuickChat: boolean;
  errorMessage: string | null;
  delegatedChats: Array<{
    chatId: string;
    workspaceId: string;
    workspaceName: string;
    title: string;
    isNew: boolean;
  }>;
  actions: Array<{
    id: string;
    toolName: string;
    summary: string;
  }>;
  workspaceChoices: Array<{
    id: string;
    workspaceIds: string[];
    multiple: boolean;
    message: string;
    title: string | null;
  }>;
}

interface ChatSummary {
  config: { id: string; workspaceId: string; name: string };
  state: { status: string };
}

async function waitForDispatchStatus(
  application: E2EApplication,
  dispatchId: string,
  expected: readonly HomeDispatchRecord["status"][],
  description: string,
): Promise<HomeDispatchRecord> {
  return await pollUntil(
    async (signal) => {
      const response = await application.json<{ dispatch: HomeDispatchRecord }>(
        `/api/home-dispatches/${encodeURIComponent(dispatchId)}`,
        { signal },
      );
      return response.data.dispatch;
    },
    (dispatch) => expected.includes(dispatch.status),
    {
      description,
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
      formatLastObserved: (dispatch) => JSON.stringify({
        id: dispatch.id,
        status: dispatch.status,
        errorMessage: dispatch.errorMessage,
        delegatedChats: dispatch.delegatedChats.length,
        actions: dispatch.actions.length,
        workspaceChoices: dispatch.workspaceChoices.length,
      }),
    },
  );
}

test("Home auto-routing delegates, disambiguates, runs direct actions, and falls back deterministically", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();

    // Quick Chat workspace intentionally has allowClankyContext: false to prove authoritative general access.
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
    const { workspace: betaWorkspace } = await createLocalWorkspace(application, {
      name: "Project Beta",
      description: "Deployment scripts and production infrastructure",
      adapter: "copilot",
      provider: "copilot",
      allowClankyContext: false,
    });

    // Verify workspace description CRUD, validation, clearing, and presentation endpoint.
    const initialWorkspaces = (await application.json<Array<{ id: string; description?: string }>>("/api/workspaces")).data;
    expect(initialWorkspaces.find((entry) => entry.id === alphaWorkspace.id)?.description)
      .toBe("Billing API, invoices, and customer subscription webhooks");

    const tooLong = await application.request(`/api/workspaces/${encodeURIComponent(alphaWorkspace.id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "x".repeat(1_001) }),
    });
    expect(tooLong.status).toBe(400);

    const cleared = (await application.json<{ id: string; description?: string }>(
      `/api/workspaces/${encodeURIComponent(alphaWorkspace.id)}`,
      { method: "PUT", body: JSON.stringify({ description: "   " }) },
    )).data;
    expect(cleared.description).toBeUndefined();

    const presented = (await application.json<{ id: string; name: string; description?: string }>(
      `/api/workspaces/${encodeURIComponent(alphaWorkspace.id)}/presentation`,
      { method: "PUT", body: JSON.stringify({ description: "Billing API, invoices, and customer subscription webhooks" }) },
    )).data;
    expect(presented).toMatchObject({
      id: alphaWorkspace.id,
      name: "Project Alpha",
      description: "Billing API, invoices, and customer subscription webhooks",
    });

    const refreshedAlpha = (await application.json<{ id: string; description?: string }>(
      `/api/workspaces/${encodeURIComponent(alphaWorkspace.id)}`,
    )).data;
    expect(refreshedAlpha.description).toBe("Billing API, invoices, and customer subscription webhooks");

    // Without Quick Chat configured, auto-routing rejects cleanly.
    const unconfigured = await application.request("/api/home-dispatches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Should fail without Quick Chat" }),
    });
    expect(unconfigured.status).toBe(400);

    // Configure Quick Chat + Home routing guidance and verify persistence.
    const guidance = "Route Alpha billing work to Project Alpha and Beta deploys to Project Beta.";
    const savedQuickChat = (await application.json<{ settings: { homeRoutingGuidance: string } }>(
      "/api/preferences/quick-chat",
      {
        method: "PUT",
        body: JSON.stringify({
          workspaceId: quickWorkspace.id,
          model: { providerID: quickModel.providerID, modelID: quickModel.modelID, variant: "" },
          useWorktree: false,
          homeRoutingGuidance: guidance,
        }),
      },
    )).data.settings;
    expect(savedQuickChat.homeRoutingGuidance).toBe(guidance);

    // 1. Single delegation with a real chunked Home dispatch attachment.
    const fileBytes = Buffer.from("hello from home dispatch attachment");
    const upload = (await application.json<{ uploadId: string }>(
      "/api/home-dispatches/attachments/upload",
      {
        method: "POST",
        body: JSON.stringify({
          filename: "notes.txt",
          mimeType: "text/plain",
          size: fileBytes.byteLength,
        }),
      },
      201,
    )).data;
    await application.json(
      `/api/home-dispatches/attachments/upload/chunk?uploadId=${encodeURIComponent(upload.uploadId)}&offset=0`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: fileBytes,
      },
    );
    const completedAttachment = (await application.json<{
      attachment: {
        id: string;
        blobId: string;
        filename: string;
        mimeType: string;
        size: number;
      };
    }>("/api/home-dispatches/attachments/upload/complete", {
      method: "POST",
      body: JSON.stringify({ uploadId: upload.uploadId }),
    })).data.attachment;

    const singleDispatch = (await application.json<{ dispatch: HomeDispatchRecord }>(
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
          attachments: [completedAttachment],
          originClientId: "test-client-1",
        }),
      },
      201,
    )).data.dispatch;

    const settledSingle = await waitForDispatchStatus(
      application,
      singleDispatch.id,
      ["completed", "failed"],
      "single Home delegation",
    );
    expect(settledSingle.status).toBe("completed");
    expect(settledSingle.fallbackToQuickChat).toBe(false);
    expect(settledSingle.delegatedChats).toHaveLength(1);
    expect(settledSingle.delegatedChats[0]).toMatchObject({
      workspaceId: alphaWorkspace.id,
      workspaceName: "Project Alpha",
      title: "Alpha billing fix",
      isNew: true,
    });

    // Verify target chat received the first-person message + shared attachment, and no ephemeral chat leaked.
    const alphaChatId = settledSingle.delegatedChats[0]!.chatId;
    const alphaSnapshot = await waitForIdleSnapshot(application, alphaChatId, "delegated Alpha chat idle");
    const alphaUserMessage = alphaSnapshot.transcript.messages.find((entry) => entry.role === "user") as
      | { content: string; attachments?: Array<{ filename: string }> }
      | undefined;
    expect(alphaUserMessage?.content).toBe("Fix the billing bug in Project Alpha.");
    expect(alphaUserMessage?.attachments?.map((item) => item.filename)).toEqual(["notes.txt"]);
    const listedChats = (await application.json<ChatSummary[]>("/api/chats")).data;
    expect(listedChats.map((chat) => chat.config.id)).toEqual([alphaChatId]);

    // 2. Multi-dispatch (2 chats in one Home prompt) + dismiss.
    const multiDispatch = (await application.json<{ dispatch: HomeDispatchRecord }>(
      "/api/home-dispatches",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: `Update deps.\nControl request: ${JSON.stringify([
            {
              name: "custom_home_delegate_new_chat",
              input: {
                workspaceId: alphaWorkspace.id,
                message: "Update dependencies in Project Alpha.",
                name: "Alpha deps",
                useWorktree: null,
                baseBranch: null,
              },
            },
            {
              name: "custom_home_delegate_new_chat",
              input: {
                workspaceId: betaWorkspace.id,
                message: "Update dependencies in Project Beta.",
                name: "Beta deps",
                useWorktree: null,
                baseBranch: null,
              },
            },
          ])}`,
        }),
      },
      201,
    )).data.dispatch;

    const settledMulti = await waitForDispatchStatus(
      application,
      multiDispatch.id,
      ["completed", "failed"],
      "multi Home delegation",
    );
    expect(settledMulti.status).toBe("completed");
    expect(settledMulti.delegatedChats).toHaveLength(2);
    await application.json(`/api/home-dispatches/${encodeURIComponent(multiDispatch.id)}`, {
      method: "DELETE",
    });

    // 3. Workspace disambiguation (multiple: true) and user resolution.
    const choiceDispatch = (await application.json<{ dispatch: HomeDispatchRecord }>(
      "/api/home-dispatches",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: `Audit CI.\nControl request: ${JSON.stringify([
            {
              name: "custom_home_choose_workspace",
              input: {
                workspaceIds: [alphaWorkspace.id, betaWorkspace.id],
                multiple: true,
                message: "Audit CI workflows.",
              },
            },
          ])}`,
        }),
      },
      201,
    )).data.dispatch;

    const awaitingChoice = await waitForDispatchStatus(
      application,
      choiceDispatch.id,
      ["needs_workspace", "failed"],
      "Home workspace disambiguation",
    );
    expect(awaitingChoice.status).toBe("needs_workspace");
    expect(awaitingChoice.workspaceChoices).toHaveLength(1);
    expect(awaitingChoice.workspaceChoices[0]).toMatchObject({
      workspaceIds: [alphaWorkspace.id, betaWorkspace.id],
      multiple: true,
      message: "Audit CI workflows.",
    });

    const resolvedChoice = (await application.json<{ dispatch: HomeDispatchRecord }>(
      `/api/home-dispatches/${encodeURIComponent(choiceDispatch.id)}/choose-workspace`,
      {
        method: "POST",
        body: JSON.stringify({
          choiceId: awaitingChoice.workspaceChoices[0]!.id,
          workspaceIds: [alphaWorkspace.id, betaWorkspace.id],
        }),
      },
    )).data.dispatch;
    expect(resolvedChoice.status).toBe("completed");
    expect(resolvedChoice.delegatedChats).toHaveLength(2);

    // 4. Deterministic Quick Chat fallback:
    //    Calling ONLY custom_home_complete_action (with zero real Clanky mutations) MUST still fall back to Quick Chat.
    const fakeCompleteDispatch = (await application.json<{ dispatch: HomeDispatchRecord }>(
      "/api/home-dispatches",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: `Just answering without action.\nControl request: ${JSON.stringify([
            {
              name: "custom_home_complete_action",
              input: { summary: "Pretended to complete without any mutation." },
            },
          ])}`,
        }),
      },
      201,
    )).data.dispatch;

    const settledFallback = await waitForDispatchStatus(
      application,
      fakeCompleteDispatch.id,
      ["completed", "failed"],
      "deterministic Quick Chat fallback",
    );
    expect(settledFallback.status).toBe("completed");
    expect(settledFallback.fallbackToQuickChat).toBe(true);
    expect(settledFallback.delegatedChats).toHaveLength(1);
    expect(settledFallback.delegatedChats[0]!.workspaceId).toBe(quickWorkspace.id);

    // 4b. Delegate to an existing standalone chat via custom_home_delegate_existing_chat.
    const followUpDispatch = (await application.json<{ dispatch: HomeDispatchRecord }>(
      "/api/home-dispatches",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: `Also add unit tests.\nControl request: ${JSON.stringify([
            {
              name: "custom_home_delegate_existing_chat",
              input: {
                chatId: alphaChatId,
                message: "Also add unit tests for the billing fix.",
              },
            },
          ])}`,
        }),
      },
      201,
    )).data.dispatch;

    const settledFollowUp = await waitForDispatchStatus(
      application,
      followUpDispatch.id,
      ["completed", "failed"],
      "delegate to existing chat",
    );
    expect(settledFollowUp.status).toBe("completed");
    expect(settledFollowUp.fallbackToQuickChat).toBe(false);
    expect(settledFollowUp.delegatedChats).toHaveLength(1);
    expect(settledFollowUp.delegatedChats[0]).toMatchObject({
      chatId: alphaChatId,
      isNew: false,
    });
    await waitForIdleSnapshot(application, alphaChatId, "delegated follow-up idle");

    // 5. Real Clanky mutation completes as a direct action without falling back to Quick Chat.
    const directActionDispatch = (await application.json<{ dispatch: HomeDispatchRecord }>(
      "/api/home-dispatches",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: `Mark Alpha chat done.\nControl request: ${JSON.stringify([
            {
              name: "clanky_update_chat_lifecycle",
              input: {
                target: alphaChatId,
                workspace: alphaWorkspace.id,
                action: "mark_done",
                confirmationDescription: null,
              },
            },
            {
              name: "custom_home_complete_action",
              input: { summary: "Marked Alpha billing fix as done." },
            },
          ])}`,
        }),
      },
      201,
    )).data.dispatch;

    const settledAction = await waitForDispatchStatus(
      application,
      directActionDispatch.id,
      ["completed", "failed"],
      "direct Clanky action without fallback",
    );
    expect(settledAction.status).toBe("completed");
    expect(settledAction.fallbackToQuickChat).toBe(false);
    expect(settledAction.delegatedChats).toHaveLength(0);
    expect(settledAction.actions.length).toBeGreaterThanOrEqual(1);
    expect(settledAction.actions.some((action) => action.summary.includes("Marked Alpha billing fix as done."))).toBe(true);

    // Confirm the chat was actually marked done!
    const alphaAfter = (await application.json<ChatSummary>(`/api/chats/${encodeURIComponent(alphaChatId)}`)).data;
    expect(alphaAfter.state.status).toBe("done");

    // 6. Security boundary: Home dispatch blocks POST /api/chats and exec/file control operations.
    const alphaChatsBeforeBoundary = (await application.json<ChatSummary[]>("/api/chats")).data
      .filter((chat) => chat.config.workspaceId === alphaWorkspace.id).length;
    const blockedBoundaryDispatch = (await application.json<{ dispatch: HomeDispatchRecord }>(
      "/api/home-dispatches",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: `Try blocked operations.\nControl request: ${JSON.stringify([
            {
              name: "clanky_list_operations",
              input: {},
            },
            {
              name: "clanky_execute_operation",
              input: {
                operationId: "postApiChats",
                parameters: [],
                query: [],
                bodyJson: JSON.stringify({ workspaceId: alphaWorkspace.id }),
                bodyFile: null,
                headersFile: null,
                responseFile: null,
                confirmationDescription: null,
              },
            },
          ])}`,
        }),
      },
      201,
    )).data.dispatch;

    const settledBlocked = await waitForDispatchStatus(
      application,
      blockedBoundaryDispatch.id,
      ["completed", "failed"],
      "blocked boundary operations fall back to Quick Chat",
    );
    expect(settledBlocked.status).toBe("completed");
    expect(settledBlocked.fallbackToQuickChat).toBe(true);
    expect(settledBlocked.delegatedChats).toHaveLength(1);
    expect(settledBlocked.delegatedChats[0]!.workspaceId).toBe(quickWorkspace.id);
    const alphaChatsAfterBoundary = (await application.json<ChatSummary[]>("/api/chats")).data
      .filter((chat) => chat.config.workspaceId === alphaWorkspace.id).length;
    expect(alphaChatsAfterBoundary).toBe(alphaChatsBeforeBoundary);

    // 7. Multi-choice Quick Chat fallback sends each pending choice as its own Quick Chat.
    const multiChoiceFallback = (await application.json<{ dispatch: HomeDispatchRecord }>(
      "/api/home-dispatches",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: `Handle both items.\nControl request: ${JSON.stringify([
            {
              name: "custom_home_choose_workspace",
              input: {
                workspaceIds: [alphaWorkspace.id, betaWorkspace.id],
                multiple: false,
                message: "First pending choice message.",
              },
            },
            {
              name: "custom_home_choose_workspace",
              input: {
                workspaceIds: [alphaWorkspace.id, betaWorkspace.id],
                multiple: false,
                message: "Second pending choice message.",
              },
            },
          ])}`,
        }),
      },
      201,
    )).data.dispatch;

    const awaitingMultiChoice = await waitForDispatchStatus(
      application,
      multiChoiceFallback.id,
      ["needs_workspace", "failed"],
      "multi-choice pending before fallback",
    );
    expect(awaitingMultiChoice.status).toBe("needs_workspace");
    expect(awaitingMultiChoice.workspaceChoices).toHaveLength(2);

    const fallenBackMulti = (await application.json<{ dispatch: HomeDispatchRecord }>(
      `/api/home-dispatches/${encodeURIComponent(multiChoiceFallback.id)}/fallback-quick-chat`,
      { method: "POST" },
    )).data.dispatch;
    expect(fallenBackMulti.status).toBe("completed");
    expect(fallenBackMulti.fallbackToQuickChat).toBe(true);
    expect(fallenBackMulti.delegatedChats).toHaveLength(2);
    expect(fallenBackMulti.delegatedChats.every((chat) => chat.workspaceId === quickWorkspace.id)).toBe(true);

    // 8. Active Home dispatch list excludes transient single-chat completions so persistent cards stay visible.
    const activeDispatches = (await application.json<{ dispatches: HomeDispatchRecord[] }>(
      "/api/home-dispatches",
    )).data.dispatches;
    const activeIds = new Set(activeDispatches.map((entry) => entry.id));
    expect(activeIds.has(singleDispatch.id)).toBe(false);
    expect(activeIds.has(choiceDispatch.id)).toBe(true);
    expect(activeIds.has(directActionDispatch.id)).toBe(true);
    expect(activeIds.has(multiChoiceFallback.id)).toBe(true);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
