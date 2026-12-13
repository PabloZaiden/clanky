import { expect, test } from "bun:test";
import { E2EApplication } from "./support/application";
import { installExternalCodexProvider, installExternalNativeClaudeProvider } from "./support/provider";
import { pollUntil } from "./support/polling";

interface Chat {
  config: { id: string };
  state: {
    status: string;
    error?: { code: string };
    harness?: { providerLimit?: {
      kind: string; retryAt?: string;
      pendingInput?: { id: string; content: string };
      continuation?: { status: string; nextAttemptAt?: string; attempts?: number; reason?: string };
    } };
  };
}

async function createCodexQuotaChat(application: E2EApplication, name: string): Promise<{ chat: Chat; url: string }> {
  const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
    .data.find((entry) => entry.ref["kind"] === "local")!;
  const workspace = (await application.json<{ id: string }>("/api/workspaces", {
    method: "POST", body: JSON.stringify({
      name: `${name} workspace`, directory: application.runDirectory, executionHost: host.ref,
      workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
      serverSettings: { agent: { adapter: "codex", provider: "codex" } },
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
  return { chat, url: `/api/chats/${chat.config.id}` };
}

test("users schedule a quota-blocked conversation to continue after a controller restart", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalNativeClaudeProvider(application.providerBinDirectory);
    await application.start();
    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local")!;
    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST", body: JSON.stringify({
        name: "Quota recovery", directory: application.runDirectory, executionHost: host.ref,
        workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
        serverSettings: { agent: { adapter: "claude", provider: "claude" } },
      }),
    }, 201)).data;
    const model = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected)!;
    const chat = (await application.json<Chat>("/api/chats", {
      method: "POST", body: JSON.stringify({
        name: "Interrupted work", workspaceId: workspace.id, useWorktree: false,
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
      }),
    }, 201)).data;
    const url = `/api/chats/${chat.config.id}`;
    const readChat = async () => (await application.json<Chat>(url)).data;
    const resetAt = new Date(Date.now() + 2000).toISOString();
    const original = `Wait for my plan quota to reset at ${resetAt}`;
    await application.json(`${url}/messages`, { method: "POST", body: JSON.stringify({ message: original }) });
    const blocked = await pollUntil(readChat, (value) => value.state.status === "blocked", {
      description: "provider quota block", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(blocked.state.harness?.providerLimit?.kind).toBe("quota");
    expect(blocked.state.harness?.providerLimit?.retryAt).toBe(resetAt);
    expect(blocked.state.harness?.providerLimit?.continuation).toBeUndefined();
    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    });
    await application.restart();
    const finished = await pollUntil(readChat, (value) => value.state.status === "idle" || value.state.status === "failed"
      || value.state.harness?.providerLimit?.continuation?.status === "paused", {
      description: "authorized continuation after restart", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(finished.state.status).toBe("idle");
    expect(finished.state.harness?.providerLimit).toBeUndefined();
    const snapshot = (await application.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
      `${url}/snapshot?full=1`)).data;
    expect(snapshot.transcript.messages.filter((message) => message.role === "user" && message.content === original)).toHaveLength(1);
    expect(snapshot.transcript.messages.some((message) =>
      message.role === "assistant" && message.content.startsWith("Agent received: Continue the interrupted task"))).toBe(true);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test("users continue a quota-blocked Codex conversation after systemError while a background process runs", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local")!;
    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST", body: JSON.stringify({
        name: "Codex quota recovery", directory: application.runDirectory, executionHost: host.ref,
        workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
        serverSettings: { agent: { adapter: "codex", provider: "codex" } },
      }),
    }, 201)).data;
    const model = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected)!;
    const chat = (await application.json<Chat>("/api/chats", {
      method: "POST", body: JSON.stringify({
        name: "Codex interrupted work", workspaceId: workspace.id, useWorktree: false,
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
      }),
    }, 201)).data;
    const url = `/api/chats/${chat.config.id}`;
    const readChat = async () => (await application.json<Chat>(url)).data;

    // Trigger an uncertain non-queued turn/start failure so an orphaned unknown receipt is recorded,
    // verify the fresh unknown receipt still blocks blind recovery, then recover manually with a
    // subsequent prompt that hits quota.
    const failedSend = await application.request(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Fail turn/start with an uncertain RPC error" }),
    });
    expect(failedSend.status).toBe(502);
    const failedChat = await pollUntil(readChat, (value) => value.state.status === "failed", {
      description: "uncertain turn/start failure", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(failedChat.state.status).toBe("failed");
    const unresolvedRecovery = await application.request(`${url}/continue-from-history`, { method: "POST" });
    expect(unresolvedRecovery.status).toBe(409);

    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Hit Codex quota with a background server" }),
    });
    const blocked = await pollUntil(readChat, (value) => value.state.status === "blocked" || value.state.status === "failed", {
      description: "Codex provider quota block", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(blocked.state.status).toBe("blocked");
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
    const finished = await pollUntil(readChat, (value) => value.state.status === "idle" || value.state.status === "failed", {
      description: "Codex continuation completion", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(finished.state.status).toBe("idle");
    expect(finished.state.harness?.providerLimit).toBeUndefined();

    const snapshot = (await application.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
      `${url}/snapshot?full=1`)).data;
    expect(snapshot.transcript.messages.some((message) =>
      message.role === "user" && message.content.startsWith("Continue the interrupted task"))).toBe(true);
    expect(snapshot.transcript.messages.some((message) => message.role === "assistant")).toBe(true);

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

test("failed continuation retries stay out of history and auto-continue waits for live quota reset", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const { url } = await createCodexQuotaChat(application, "Quota retry dedupe");
    const readChat = async () => (await application.json<Chat>(url)).data;
    const readMessages = async () => (await application.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
      `${url}/snapshot?full=1`)).data.transcript.messages;

    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Codex quota mid-turn for 4000ms" }),
    });
    const blocked = await pollUntil(readChat, (value) => value.state.status === "blocked", {
      description: "Codex mid-turn quota block", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(blocked.state.harness?.providerLimit?.retryAt).toBeDefined();
    expect(blocked.state.harness?.providerLimit?.pendingInput).toBeUndefined();

    // Two premature manual Continue now attempts while quota is still exhausted must not pile up in history.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await application.json(`${url}/provider-recovery`, {
        method: "POST", body: JSON.stringify({ action: "continue" }),
      });
      await pollUntil(readChat, (value) => value.state.status === "blocked", {
        description: `premature continue rejection ${attempt + 1}`, timeoutMs: 10_000, formatLastObserved: JSON.stringify,
      });
    }
    const messagesWhileBlocked = await readMessages();
    expect(messagesWhileBlocked.filter((message) =>
      message.role === "user" && message.content.startsWith("Continue the interrupted task"))).toHaveLength(0);

    // Enable automatic continuation; it waits for the provider reset time and sends Continue once.
    const scheduled = (await application.json<Chat>(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    })).data;
    expect(scheduled.state.harness?.providerLimit?.continuation?.status).toBe("scheduled");

    const finished = await pollUntil(readChat, (value) => value.state.status === "idle" || value.state.status === "failed", {
      description: "Codex quota-aware automatic continuation", timeoutMs: 15_000, formatLastObserved: JSON.stringify,
    });
    expect(finished.state.status).toBe("idle");
    expect(finished.state.harness?.providerLimit).toBeUndefined();

    const finalMessages = await readMessages();
    expect(finalMessages.filter((message) =>
      message.role === "user" && message.content.startsWith("Continue the interrupted task"))).toHaveLength(1);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test("immediately quota-rejected manual messages stay out of history, preserve auto-continue, and retry once with that manual message", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const { url } = await createCodexQuotaChat(application, "Manual message quota retry");
    const readChat = async () => (await application.json<Chat>(url)).data;
    const readMessages = async () => (await application.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
      `${url}/snapshot?full=1`)).data.transcript.messages;

    // 1. Mid-turn block with automatic continuation scheduled, then a new manual message rejected while blocked.
    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Codex quota mid-turn for 4000ms" }),
    });
    await pollUntil(readChat, (value) => value.state.status === "blocked", {
      description: "first Codex quota block", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    });

    const manualFollowUp = "Echo prompt after quota: focus on flight controls";
    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: manualFollowUp }),
    });
    const blockedWithPending = await pollUntil(readChat, (value) =>
      value.state.status === "blocked" && value.state.harness?.providerLimit?.pendingInput?.content === manualFollowUp, {
      description: "blocked with pending manual message", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(blockedWithPending.state.harness?.providerLimit?.continuation?.status).toBe("scheduled");
    expect((await readMessages()).some((message) => message.role === "user" && message.content === manualFollowUp)).toBe(false);

    const recovered = await pollUntil(readChat, (value) => value.state.status === "idle" || value.state.status === "failed", {
      description: "auto-continue with pending manual message", timeoutMs: 15_000, formatLastObserved: JSON.stringify,
    });
    expect(recovered.state.status).toBe("idle");
    const afterFirstRecovery = await readMessages();
    expect(afterFirstRecovery.filter((message) => message.role === "user" && message.content === manualFollowUp)).toHaveLength(1);
    expect(afterFirstRecovery.filter((message) =>
      message.role === "user" && message.content.startsWith("Continue the interrupted task"))).toHaveLength(0);
    expect(afterFirstRecovery.some((message) =>
      message.role === "assistant" && message.content.includes(manualFollowUp))).toBe(true);

    // 2. Manual message sent from idle and immediately rejected by quota is rolled back until accepted.
    const idleRejected = "Codex quota immediate for 2500ms";
    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: idleRejected }),
    });
    const blockedFromIdle = await pollUntil(readChat, (value) => value.state.status === "blocked", {
      description: "immediate quota block from idle", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(blockedFromIdle.state.harness?.providerLimit?.pendingInput?.content).toBe(idleRejected);
    expect((await readMessages()).some((message) => message.role === "user" && message.content === idleRejected)).toBe(false);

    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    });
    const recoveredFromIdle = await pollUntil(readChat, (value) => value.state.status === "idle" || value.state.status === "failed", {
      description: "auto-continue for idle-rejected message", timeoutMs: 15_000, formatLastObserved: JSON.stringify,
    });
    expect(recoveredFromIdle.state.status).toBe("idle");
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

test("automatic continuation requires quota restoration info while manual Continue now remains available", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const { url } = await createCodexQuotaChat(application, "No reset info quota");
    const readChat = async () => (await application.json<Chat>(url)).data;

    const prompt = "Hit Codex quota without reset signal";
    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: prompt }),
    });
    const blocked = await pollUntil(readChat, (value) => value.state.status === "blocked", {
      description: "quota block without reset info", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(blocked.state.harness?.providerLimit?.retryAt).toBeUndefined();
    expect(blocked.state.harness?.providerLimit?.pendingInput?.content).toBe(prompt);

    // Scheduling automatic continuation must be rejected when no reset signal exists.
    const scheduleAttempt = await application.request(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    });
    expect(scheduleAttempt.status).toBe(409);

    // Manual Continue now remains available and sends the pending manual message once.
    await application.json(`${url}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "continue" }),
    });
    const finished = await pollUntil(readChat, (value) => value.state.status === "idle" || value.state.status === "failed", {
      description: "manual continue without reset info", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(finished.state.status).toBe("idle");
    const messages = (await application.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
      `${url}/snapshot?full=1`)).data.transcript.messages;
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

test("non-quota errors on deferred manual messages preserve the user message in history", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();
    const { url } = await createCodexQuotaChat(application, "Deferred auth failure");
    const readChat = async () => (await application.json<Chat>(url)).data;

    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Codex quota mid-turn for 10000ms" }),
    });
    await pollUntil(readChat, (value) => value.state.status === "blocked", {
      description: "Codex blocked before auth error", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });

    const manualPrompt = "Fail after quota with auth error: preserve this message";
    await application.json(`${url}/messages`, {
      method: "POST", body: JSON.stringify({ message: manualPrompt }),
    });
    const failed = await pollUntil(readChat, (value) => value.state.status === "failed", {
      description: "non-quota auth failure on deferred manual message", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    expect(failed.state.error?.code).toBe("harness_authentication_required");
    expect(failed.state.harness?.providerLimit).toBeUndefined();

    const messages = (await application.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
      `${url}/snapshot?full=1`)).data.transcript.messages;
    expect(messages.filter((message) => message.role === "user" && message.content === manualPrompt)).toHaveLength(1);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test("stale Claude rate_limit_event expires after reset and unrelated Opus quota does not block Sonnet recovery", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalNativeClaudeProvider(application.providerBinDirectory);
    await application.start();
    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local")!;
    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST", body: JSON.stringify({
        name: "Claude quota edge cases", directory: application.runDirectory, executionHost: host.ref,
        workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
        serverSettings: { agent: { adapter: "claude", provider: "claude" } },
      }),
    }, 201)).data;
    const models = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${workspace.id}`)).data;
    const defaultModel = models.find((entry) => entry.connected)!;
    const sonnetModel = models.find((entry) => entry.modelID === "claude-sonnet-4-6")!;

    // 1. Usage API unavailable: stale rate_limit_event must expire after resetsAt without a restart.
    const chat1 = (await application.json<Chat>("/api/chats", {
      method: "POST", body: JSON.stringify({
        name: "Stale Claude rate_limit_event", workspaceId: workspace.id, useWorktree: false,
        model: { providerID: defaultModel.providerID, modelID: defaultModel.modelID, variant: "" },
      }),
    }, 201)).data;
    const url1 = `/api/chats/${chat1.config.id}`;
    const readChat1 = async () => (await application.json<Chat>(url1)).data;
    await application.json(`${url1}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Wait for Claude rate_limit_event without usage API for 1800ms" }),
    });
    await pollUntil(readChat1, (value) => value.state.status === "blocked", {
      description: "Claude rate_limit_event block without usage API", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    await application.json(`${url1}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    });
    const recovered1 = await pollUntil(readChat1, (value) => value.state.status === "idle" || value.state.status === "failed", {
      description: "Claude auto-continue after stale rate_limit_event expires", timeoutMs: 12_000, formatLastObserved: JSON.stringify,
    });
    expect(recovered1.state.status).toBe("idle");

    // 2. Unrelated seven_day_opus=100% must not block a Sonnet chat from recovering.
    const chat2 = (await application.json<Chat>("/api/chats", {
      method: "POST", body: JSON.stringify({
        name: "Sonnet ignores Opus quota", workspaceId: workspace.id, useWorktree: false,
        model: { providerID: sonnetModel.providerID, modelID: sonnetModel.modelID, variant: "" },
      }),
    }, 201)).data;
    const url2 = `/api/chats/${chat2.config.id}`;
    const readChat2 = async () => (await application.json<Chat>(url2)).data;
    await application.json(`${url2}/messages`, {
      method: "POST", body: JSON.stringify({ message: "Wait for Claude Sonnet reset while Opus is exhausted for 1800ms" }),
    });
    await pollUntil(readChat2, (value) => value.state.status === "blocked", {
      description: "Claude Sonnet quota block while Opus exhausted", timeoutMs: 10_000, formatLastObserved: JSON.stringify,
    });
    await application.json(`${url2}/provider-recovery`, {
      method: "POST", body: JSON.stringify({ action: "schedule" }),
    });
    const recovered2 = await pollUntil(readChat2, (value) => value.state.status === "idle" || value.state.status === "failed", {
      description: "Claude Sonnet auto-continue ignoring Opus limit", timeoutMs: 12_000, formatLastObserved: JSON.stringify,
    });
    expect(recovered2.state.status).toBe("idle");
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
