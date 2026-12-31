import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { E2EApplication } from "./support/application";
import { installExternalCodexProvider, installExternalNativeClaudeProvider } from "./support/provider";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS, OPERATION_TIMEOUT_MS, operationSignal } from "./support/timeouts";

interface Chat {
  config: { id: string; autoContinueOnProviderLimit?: boolean };
  state: {
    status: string;
    error?: { code: string };
    queuedMessages?: Array<{ id: string; content: string }>;
    harness?: { providerLimit?: {
      kind: string; retryAt?: string;
      continuation?: { status: string; reason?: string };
    } };
  };
}

interface Message {
  role: string;
  content: string;
}

function expectContinuation(messages: Message[]): void {
  const continuations = messages.filter((message) =>
    message.role === "user" && message.content.startsWith("Continue the interrupted task"));
  expect(continuations).toHaveLength(1);
  expect(messages.slice(messages.indexOf(continuations[0]!) + 1).some((message) =>
    message.role === "assistant" && message.content.trim().length > 0)).toBe(true);
}

async function createQuotaChat(application: E2EApplication, name: string, provider: "codex" | "claude" = "codex") {
  const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
    .data.find((entry) => entry.ref["kind"] === "local")!;
  const workspace = (await application.json<{ id: string }>("/api/workspaces", {
    method: "POST", body: JSON.stringify({
      name: `${name} workspace`, directory: application.runDirectory, executionHost: host.ref,
      workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
      serverSettings: { agent: { adapter: provider, provider } },
    }),
  }, 201)).data;
  const model = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
    `/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected)!;
  const chat = (await application.json<Chat>("/api/chats", {
    method: "POST", body: JSON.stringify({
      name, workspaceId: workspace.id, useWorktree: false,
      model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
    }),
  }, 201)).data;
  const url = `/api/chats/${chat.config.id}`;
  const waitForStatus = async (status: "idle" | "blocked" | "failed", description: string) => {
    const chat = await pollUntil(
      async (signal) => (await application.json<Chat>(url, { signal })).data,
      ({ state }) => state.status === status || state.status === "failed" || state.status === "stopped"
        || (status === "idle" && state.harness?.providerLimit?.continuation?.status === "paused"),
      {
        description, timeoutMs: LIFECYCLE_TIMEOUT_MS,
        formatLastObserved: ({ state }) => JSON.stringify({
          status: state.status, error: state.error?.code, limit: state.harness?.providerLimit,
          queued: state.queuedMessages?.length,
        }),
      },
    );
    expect(chat.state.status, description).toBe(status);
    return chat;
  };
  const readMessages = async () => (await application.json<{ transcript: { messages: Message[] } }>(
    `${url}/snapshot?full=1`)).data.transcript.messages;
  return { url, waitForStatus, readMessages };
}

test.concurrent("users schedule a quota-blocked conversation to continue after a controller restart", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalNativeClaudeProvider(application.providerBinDirectory);
    await application.start();
    const { url, waitForStatus, readMessages } = await createQuotaChat(application, "Interrupted work", "claude");
    const resetAt = new Date(Date.now() + 2000).toISOString();
    const original = `Wait for my plan quota to reset at ${resetAt}`;
    await application.json(`${url}/messages`, { method: "POST", body: JSON.stringify({ message: original }) });
    const blocked = await waitForStatus("blocked", "provider quota block");
    expect(blocked.state.harness?.providerLimit?.kind).toBe("quota");
    expect(blocked.state.harness?.providerLimit?.retryAt).toBe(resetAt);
    expect(blocked.state.harness?.providerLimit?.continuation).toBeUndefined();
    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    });
    await application.restart();
    const finished = await waitForStatus("idle", "authorized continuation after restart");
    expect(finished.state.harness?.providerLimit).toBeUndefined();
    const messages = await readMessages();
    expect(messages.filter((message) => message.role === "user" && message.content === original)).toHaveLength(1);
    expectContinuation(messages);
    expect(messages.filter((message) =>
      message.role === "assistant" && message.content.startsWith("Agent received: Continue the interrupted task"))).toHaveLength(1);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("users continue a quota-blocked Codex conversation after systemError while a background process runs", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const { url, waitForStatus, readMessages } = await createQuotaChat(application, "Codex interrupted work");

    // Trigger an uncertain non-queued turn/start failure so an orphaned unknown receipt is recorded,
    // verify the fresh unknown receipt still blocks blind recovery, then recover manually with a
    // subsequent prompt that hits quota.
    const failedSend = await application.request(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Fail turn/start with an uncertain RPC error" }),
    });
    expect(failedSend.status).toBe(502);
    await waitForStatus("failed", "uncertain turn/start failure");
    const unresolvedRecovery = await application.json<{ error: string }>(`${url}/continue-from-history`, { method: "POST" }, 409);
    expect(unresolvedRecovery.data.error).toBe("chat_history_recovery_unresolved_input");

    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Hit Codex quota with a background server" }),
    });
    const blocked = await waitForStatus("blocked", "Codex provider quota block");
    expect(blocked.state.harness?.providerLimit?.kind).toBe("quota");

    const activity = (await application.json<{
      activity: {
        observation: string;
        principalProcessing?: boolean;
        activities?: Array<{ kind: string; status: string; description: string }>;
      };
    }>(`${url}/activity`)).data.activity;
    expect(activity.observation).toBe("available");
    expect(activity.principalProcessing).toBe(false);
    expect(activity.activities?.some((item) => item.kind === "process" && item.status === "running")).toBe(true);

    // Scheduling and continuing must succeed without being poisoned by the earlier orphaned unknown receipt.
    const scheduled = (await application.json<Chat>(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    })).data;
    expect(scheduled.state.harness?.providerLimit?.continuation?.status).toBe("scheduled");

    // Continue directly while the background server is still running and the thread is in systemError.
    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "continue" }),
    });
    const finished = await waitForStatus("idle", "Codex continuation completion");
    expect(finished.state.harness?.providerLimit).toBeUndefined();

    expectContinuation(await readMessages());

    const activityAfter = (await application.json<{
      activity: { activities?: Array<{ kind: string; status: string }> };
    }>(`${url}/activity`)).data.activity;
    expect(activityAfter.activities?.some((item) => item.kind === "process" && item.status === "running")).toBe(true);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("a failed continuation stays out of history and auto-continue waits for live quota reset", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const { url, waitForStatus, readMessages } = await createQuotaChat(application, "Quota retry dedupe");

    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Codex quota mid-turn for 1500ms" }),
    });
    const blocked = await waitForStatus("blocked", "Codex mid-turn quota block");
    expect(blocked.state.harness?.providerLimit?.retryAt).toBeDefined();
    expect(blocked.state.queuedMessages ?? []).toHaveLength(0);

    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "continue" }),
    });
    await waitForStatus("blocked", "premature continue rejection");
    const messagesWhileBlocked = await readMessages();
    expect(messagesWhileBlocked.filter((message) =>
      message.role === "user" && message.content.startsWith("Continue the interrupted task"))).toHaveLength(0);

    // Enable automatic continuation; it waits for the provider reset time and sends Continue once.
    const scheduled = (await application.json<Chat>(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    })).data;
    expect(scheduled.state.harness?.providerLimit?.continuation?.status).toBe("scheduled");

    const finished = await waitForStatus("idle", "Codex quota-aware automatic continuation");
    expect(finished.state.harness?.providerLimit).toBeUndefined();

    expectContinuation(await readMessages());
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("quota-blocked and immediately quota-rejected manual messages accumulate in queuedMessages, preserve auto-continue, and retry once", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const { url, waitForStatus, readMessages } = await createQuotaChat(application, "Manual message quota queue");

    // 1. Mid-turn block: messages sent while blocked accumulate in queuedMessages without hitting the provider.
    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Codex quota mid-turn for 1500ms" }),
    });
    await waitForStatus("blocked", "first Codex quota block");

    const followUp1 = "Echo prompt after quota: focus on flight controls";
    const followUpDiscard = "Discard this queued message";
    const followUp2 = "Calibrate gyroscope sensitivity";
    const followUp3 = "Keep HUD minimal";
    const followUps = [followUp1, followUp2, followUp3];
    const isFollowUp = (message: Message) => message.role === "user"
      && followUps.some((content) => message.content.includes(content));

    const after1 = (await application.json<{ chat: Chat }>(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: followUp1 }),
    })).data.chat;
    expect(after1.state.status).toBe("blocked");
    expect(after1.state.queuedMessages?.map((entry) => entry.content)).toEqual([followUp1]);

    const afterDiscard = (await application.json<{ chat: Chat }>(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: followUpDiscard }),
    })).data.chat;
    const discardId = afterDiscard.state.queuedMessages?.find((entry) => entry.content === followUpDiscard)?.id;
    expect(discardId).toBeDefined();

    const after2 = (await application.json<{ chat: Chat }>(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: followUp2 }),
    })).data.chat;
    expect(after2.state.queuedMessages?.map((entry) => entry.content)).toEqual([followUp1, followUpDiscard, followUp2]);

    await application.json(`${url}/queued-messages/${encodeURIComponent(discardId!)}`, { method: "DELETE" });

    // Premature Continue now while quota is still exhausted must restore each queued message intact and keep them out of history.
    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "continue" }),
    });
    const reblocked = await waitForStatus("blocked", "premature continue re-blocked with queued messages restored");
    expect(reblocked.state.queuedMessages?.map((entry) => entry.content)).toEqual([followUp1, followUp2]);
    expect((await readMessages()).filter(isFollowUp)).toHaveLength(0);

    // Schedule auto-continue and append another message while blocked: schedule remains active and message joins queue.
    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    });
    const after3 = (await application.json<{ chat: Chat }>(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: followUp3 }),
    })).data.chat;
    expect(after3.state.status).toBe("blocked");
    expect(after3.state.harness?.providerLimit?.continuation?.status).toBe("scheduled");
    expect(after3.state.queuedMessages?.map((entry) => entry.content)).toEqual(followUps);

    const recovered = await waitForStatus("idle", "auto-continue with accumulated queued messages");
    expect(recovered.state.queuedMessages ?? []).toHaveLength(0);
    const expectedCombined = followUps.join("\n");
    const afterFirstRecovery = await readMessages();
    expect(afterFirstRecovery.filter(isFollowUp).map((message) => message.content)).toEqual([expectedCombined]);
    expect(afterFirstRecovery.filter((message) => message.role === "user" && message.content.includes(followUpDiscard))).toHaveLength(0);
    expect(afterFirstRecovery.filter((message) =>
      message.role === "user" && message.content.startsWith("Continue the interrupted task"))).toHaveLength(0);
    expect(afterFirstRecovery.some((message) =>
      message.role === "assistant" && message.content.includes(expectedCombined))).toBe(true);

    // 2. Manual message sent from idle and immediately rejected by quota is rolled back into queuedMessages until accepted.
    const idleRejected = "Codex quota immediate for 1000ms";
    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: idleRejected }),
    });
    const blockedFromIdle = await waitForStatus("blocked", "immediate quota block from idle");
    expect(blockedFromIdle.state.queuedMessages?.map((entry) => entry.content)).toEqual([idleRejected]);
    expect((await readMessages()).some((message) => message.role === "user" && message.content === idleRejected)).toBe(false);

    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    });
    const recoveredFromIdle = await waitForStatus("idle", "auto-continue for idle-rejected message");
    expect(recoveredFromIdle.state.queuedMessages ?? []).toHaveLength(0);
    const finalMessages = await readMessages();
    expect(finalMessages.filter((message) => message.role === "user" && message.content === idleRejected)).toHaveLength(1);
    expect(finalMessages.some((message) =>
      message.role === "assistant" && message.content.includes(`Codex handled after reset: ${idleRejected}`))).toBe(true);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("automatic continuation requires quota restoration info while manual Continue now remains available", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const { url, waitForStatus, readMessages } = await createQuotaChat(application, "No reset info quota");

    const prompt = "Hit Codex quota without reset signal";
    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: prompt }),
    });
    const blocked = await waitForStatus("blocked", "quota block without reset info");
    expect(blocked.state.harness?.providerLimit?.retryAt).toBeUndefined();
    expect(blocked.state.queuedMessages?.map((entry) => entry.content)).toEqual([prompt]);

    // Scheduling automatic continuation must be rejected when no reset signal exists.
    const scheduleAttempt = await application.json<{ error: string }>(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    }, 409);
    expect(scheduleAttempt.data.error).toBe("harness_unsupported_feature");

    // Enabling auto-continue via PATCH persists a paused continuation with the reason, and cancelling clears both.
    const enabledViaPatch = (await application.json<Chat>(url, {
      method: "PATCH", body: JSON.stringify({ autoContinueOnProviderLimit: true }),
    })).data;
    expect(enabledViaPatch.config.autoContinueOnProviderLimit).toBe(true);
    expect(enabledViaPatch.state.harness?.providerLimit?.continuation?.status).toBe("paused");
    expect(enabledViaPatch.state.harness?.providerLimit?.continuation?.reason).toContain("quota reset or availability info");

    const cancelled = (await application.json<Chat>(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "cancel" }),
    })).data;
    expect(cancelled.config.autoContinueOnProviderLimit).toBe(false);
    expect(cancelled.state.harness?.providerLimit?.continuation).toBeUndefined();

    // Manual Continue now remains available and sends the pending manual message once.
    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "continue" }),
    });
    await waitForStatus("idle", "manual continue without reset info");
    const messages = await readMessages();
    expect(messages.filter((message) => message.role === "user" && message.content === prompt)).toHaveLength(1);
    expect(messages.some((message) =>
      message.role === "assistant" && message.content.includes(`Codex manual recovery handled: ${prompt}`))).toBe(true);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("non-quota errors on deferred manual messages preserve the user message in history", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const { url, waitForStatus, readMessages } = await createQuotaChat(application, "Deferred auth failure");

    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Codex quota mid-turn for 10000ms" }),
    });
    await waitForStatus("blocked", "Codex blocked before auth error");

    const manualPrompt = "Fail after quota with auth error: preserve this message";
    const queuedChat = (await application.json<{ chat: Chat }>(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: manualPrompt }),
    })).data.chat;
    expect(queuedChat.state.status).toBe("blocked");
    expect(queuedChat.state.queuedMessages?.map((entry) => entry.content)).toEqual([manualPrompt]);

    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "continue" }),
    });
    const failed = await waitForStatus("failed", "non-quota auth failure on deferred manual message");
    expect(failed.state.error?.code).toBe("harness_authentication_required");
    expect(failed.state.harness?.providerLimit).toBeUndefined();
    expect(failed.state.queuedMessages ?? []).toHaveLength(0);

    const messages = await readMessages();
    expect(messages.filter((message) => message.role === "user" && message.content === manualPrompt)).toHaveLength(1);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("workspace auto-continue default, per-chat toggle sync, and agent provider-recovery access", async () => {
  const application = await E2EApplication.create();
  const client = new Client({ name: "Auto-continue MCP", version: "1.0.0" });
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local")!;
    const workspace = (await application.json<{ id: string; autoContinueOnProviderLimit?: boolean }>("/api/workspaces", {
      method: "POST", body: JSON.stringify({
        name: "Auto-continue workspace", directory: application.runDirectory, executionHost: host.ref,
        workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
        autoContinueOnProviderLimit: true,
        serverSettings: { agent: { adapter: "codex", provider: "codex" } },
      }),
    }, 201)).data;
    expect(workspace.autoContinueOnProviderLimit).toBe(true);

    const model = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected)!;

    // 1. Standalone chat inherits workspace default (true) and auto-continues without manual recovery.
    const inheritedChat = (await application.json<Chat>("/api/chats", {
      method: "POST", body: JSON.stringify({
        workspaceId: workspace.id, name: "Inherited auto-continue",
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
        useWorktree: false,
      }),
    }, 201)).data;
    expect(inheritedChat.config.autoContinueOnProviderLimit).toBe(true);

    const inheritedUrl = `/api/chats/${inheritedChat.config.id}`;
    await application.json(`${inheritedUrl}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Codex quota mid-turn for 1500ms" }),
    });
    const autoBlocked = await pollUntil(
      async () => (await application.json<Chat>(inheritedUrl)).data,
      (current) => current.state.status === "blocked" && current.state.harness?.providerLimit?.continuation?.status === "scheduled",
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "auto-scheduled continuation on inherited chat" },
    );
    expect(autoBlocked.state.harness?.providerLimit?.continuation?.status).toBe("scheduled");

    const autoRecovered = await pollUntil(
      async () => (await application.json<Chat>(inheritedUrl)).data,
      (current) => current.state.status === "idle",
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "automatic recovery to idle" },
    );
    expect(autoRecovered.state.harness?.providerLimit).toBeUndefined();
    expect(autoRecovered.config.autoContinueOnProviderLimit).toBe(true);
    const inheritedMessages = (await application.json<{ transcript: { messages: Message[] } }>(
      `${inheritedUrl}/snapshot?full=1`)).data.transcript.messages;
    expectContinuation(inheritedMessages);

    // 2. Per-chat override (false) suppresses auto-scheduling; PATCH and provider-recovery stay synchronized;
    //    agents (MCP) can invoke provider-recovery.
    const overriddenChat = (await application.json<Chat>("/api/chats", {
      method: "POST", body: JSON.stringify({
        workspaceId: workspace.id, name: "Overridden auto-continue",
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
        useWorktree: false,
        autoContinueOnProviderLimit: false,
      }),
    }, 201)).data;
    expect(overriddenChat.config.autoContinueOnProviderLimit).toBe(false);

    const overriddenUrl = `/api/chats/${overriddenChat.config.id}`;
    await application.json(`${overriddenUrl}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Codex quota mid-turn for 10000ms" }),
    });
    const manualBlocked = await pollUntil(
      async () => (await application.json<Chat>(overriddenUrl)).data,
      (current) => current.state.status === "blocked",
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "blocked without auto-continue" },
    );
    expect(manualBlocked.state.harness?.providerLimit?.continuation).toBeUndefined();

    // Turning on auto-continue via Chat Info (PATCH) immediately schedules continuation while blocked.
    const toggledOn = (await application.json<Chat>(overriddenUrl, {
      method: "PATCH", body: JSON.stringify({ autoContinueOnProviderLimit: true }),
    })).data;
    expect(toggledOn.config.autoContinueOnProviderLimit).toBe(true);
    expect(toggledOn.state.harness?.providerLimit?.continuation?.status).toBe("scheduled");

    // Agent calls POST /api/chats/:id/provider-recovery via MCP (proving human-only restriction is removed)
    // and cancelling syncs autoContinueOnProviderLimit back to false.
    const credential = (await application.json<{ token: string }>("/api/control/credentials", {
      method: "POST", body: JSON.stringify({
        name: "Auto-continue MCP", grant: { level: "general" }, expiresInDays: 1,
      }),
    }, 201)).data;
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", application.baseUrl), {
      requestInit: { headers: { authorization: `Bearer ${credential.token}` } },
      fetch: (input, options) => fetch(input, { ...options, signal: operationSignal(options?.signal) }),
    }), { timeout: OPERATION_TIMEOUT_MS });

    await client.callTool({
      name: "clanky_describe_operation",
      arguments: { operationId: "POST /api/chats/:id/provider-recovery", section: null, cursor: null },
    }, undefined, { timeout: OPERATION_TIMEOUT_MS });
    const mcpCancel = await client.callTool({
      name: "clanky_execute_operation",
      arguments: {
        operationId: "POST /api/chats/:id/provider-recovery",
        parameters: [{ name: "id", value: overriddenChat.config.id }],
        query: [],
        bodyJson: JSON.stringify({ action: "cancel" }),
        bodyFile: null,
        headersFile: null,
        responseFile: null,
        confirmationDescription: null,
      },
    }, undefined, { timeout: OPERATION_TIMEOUT_MS });
    expect(mcpCancel.isError).not.toBe(true);

    const afterCancel = (await application.json<Chat>(overriddenUrl)).data;
    expect(afterCancel.config.autoContinueOnProviderLimit).toBe(false);
    expect(afterCancel.state.harness?.providerLimit?.continuation).toBeUndefined();

    // Workspace default can also be updated to false and new chats inherit false.
    const updatedWorkspace = (await application.json<{ autoContinueOnProviderLimit?: boolean }>(`/api/workspaces/${workspace.id}`, {
      method: "PUT", body: JSON.stringify({ autoContinueOnProviderLimit: false }),
    })).data;
    expect(updatedWorkspace.autoContinueOnProviderLimit).toBe(false);

    const defaultOffChat = (await application.json<Chat>("/api/chats", {
      method: "POST", body: JSON.stringify({
        workspaceId: workspace.id, name: "Workspace default off",
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
        useWorktree: false,
      }),
    }, 201)).data;
    expect(defaultOffChat.config.autoContinueOnProviderLimit).toBe(false);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await client.close().catch(() => {});
    await application.cleanup();
  }
});
