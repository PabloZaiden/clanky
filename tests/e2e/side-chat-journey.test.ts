import { expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { pollUntil } from "./support/polling";
import {
  installExternalCodexProvider,
  installExternalNativeClaudeProvider,
  installExternalNativeOpenCodeProvider,
} from "./support/provider";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface ChatRecord {
  config: {
    id: string;
    name: string;
    scope?: string;
    parentChatId?: string;
    directory?: string;
  };
  state: {
    status: string;
    startupStage?: string;
    session?: { id: string };
    queuedMessages?: Array<{ id: string; content: string }>;
    harness?: {
      questions?: Array<{ requestId: string; status: string }>;
    };
  };
}

interface SideChatAttentionRecord {
  chat: ChatRecord;
  parentChatId: string;
  parentChatName: string;
}

const PROVIDERS = [
  { adapter: "copilot", provider: "copilot" },
  { adapter: "claude", provider: "claude" },
  { adapter: "codex", provider: "codex" },
  { adapter: "opencode2", provider: "opencode" },
] as const;

test("side chats fork natively across all four providers, support atomic Send as side chat from queue, Needs Attention, explicit clanky_send_to_parent queueing, individual delete, and parent cascade", async () => {
  const application = await E2EApplication.create();
  try {
    await Promise.all([
      installExternalCodexProvider(application.providerBinDirectory),
      installExternalNativeClaudeProvider(application.providerBinDirectory),
      installExternalNativeOpenCodeProvider(application.providerBinDirectory),
    ]);
    await application.start();

    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");

    // 1. Verify native forking across all 4 supported harnesses.
    let copilotWorkspaceId = "";
    let copilotParent!: ChatRecord;
    let copilotModel!: { providerID: string; modelID: string; variant: string };
    let copilotDir = "";

    for (const { adapter, provider } of PROVIDERS) {
      const workspaceDir = join(application.runDirectory, `ws-${adapter}`);
      await mkdir(workspaceDir, { recursive: true });
      const workspace = (await application.json<{ id: string }>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({
          name: `Workspace ${adapter}`,
          directory: workspaceDir,
          executionHost: host.ref,
          workspaceType: "directory",
          allowWorktrees: false,
          allowClankyContext: adapter === "copilot",
          serverSettings: { agent: { adapter, provider } },
        }),
      }, 201)).data;

      const models = (await application.json<Array<{ connected: boolean; providerID: string; modelID: string }>>(
        `/api/models?workspaceId=${workspace.id}`,
      )).data;
      const model = models.find((entry) => entry.connected);
      if (!model) throw new Error(`Connected model unavailable for ${adapter}`);
      const modelConfig = { providerID: model.providerID, modelID: model.modelID, variant: "" };

      const parent = (await application.json<ChatRecord>("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          name: `Parent ${adapter}`,
          workspaceId: workspace.id,
          useWorktree: false,
          model: modelConfig,
        }),
      }, 201)).data;

      // Reject Side chat creation before parent session is initialized.
      if (adapter === "copilot") {
        const uninitResponse = await application.request(`/api/chats/${parent.config.id}/side-chats`, {
          method: "POST",
          body: JSON.stringify({ message: "Too early" }),
        });
        expect(uninitResponse.status).toBe(409);
        await uninitResponse.body?.cancel().catch(() => {});
      }

      // Initialize parent session with a first turn.
      await application.json(`/api/chats/${parent.config.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ message: `Hello from ${adapter} parent` }),
      });

      const readyParent = await pollUntil(
        async () => (await application.json<ChatRecord>(`/api/chats/${parent.config.id}`)).data,
        (current) => current.state.status === "idle" && Boolean(current.state.session?.id),
        { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: `${adapter} parent chat idle with native session` },
      );

      // Fork a Side chat natively from the parent — returns immediately in starting state while forking in background.
      const sideChat = (await application.json<{ sideChat: ChatRecord }>(`/api/chats/${parent.config.id}/side-chats`, {
        method: "POST",
        body: JSON.stringify({ message: `Side question for ${adapter}` }),
      }, 201)).data.sideChat;
      expect(sideChat.config.scope).toBe("side_chat");
      expect(sideChat.config.parentChatId).toBe(parent.config.id);
      expect(sideChat.config.directory).toBe(workspaceDir);
      expect(sideChat.state.status).toBe("starting");
      expect(sideChat.state.startupStage).toBe("creating_session");
      expect(sideChat.state.queuedMessages?.[0]?.content).toBe(`Side question for ${adapter}`);

      const completedSideChat = await pollUntil(
        async () => (await application.json<ChatRecord>(`/api/chats/${sideChat.config.id}`)).data,
        (current) => current.state.status === "idle" && Boolean(current.state.session?.id),
        { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: `${adapter} side chat completed first turn` },
      );
      expect(completedSideChat.state.session?.id).not.toBe(readyParent.state.session?.id);

      // Multi-turn follow-up on the forked Side chat works normally.
      await application.json(`/api/chats/${sideChat.config.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ message: `Follow-up in ${adapter} side chat` }),
      });
      await pollUntil(
        async () => (await application.json<ChatRecord>(`/api/chats/${sideChat.config.id}`)).data,
        (current) => current.state.status === "idle",
        { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: `${adapter} side chat completed second turn` },
      );

      // Verify Side chat stays out of standalone GET /api/chats and appears in GET /api/chats/:id/side-chats.
      const standalone = (await application.json<ChatRecord[]>("/api/chats")).data;
      expect(standalone.some((entry) => entry.config.id === sideChat.config.id)).toBe(false);
      const sideChats = (await application.json<{ sideChats: ChatRecord[] }>(`/api/chats/${parent.config.id}/side-chats`)).data.sideChats;
      expect(sideChats.map((entry) => entry.config.id)).toContain(sideChat.config.id);

      // Verify Codex forked Side chats expose clanky_send_to_parent via the loopback MCP server
      // and strictly queue onto idle and done parents without dispatching or reactivating them.
      if (adapter === "codex") {
        await application.json(`/api/chats/${sideChat.config.id}/messages`, {
          method: "POST",
          body: JSON.stringify({ message: "[side-chat-send-to-parent:Codex MCP finding on idle]" }),
        });
        const firstMcpSnapshot = await pollUntil(
          async () => (await application.json<ChatRecord & { transcript: { messages: Array<{ role: string; content: string }> } }>(
            `/api/chats/${sideChat.config.id}/snapshot`,
          )).data,
          (snap) => snap.state.status === "idle" && snap.transcript.messages.filter((m) => m.role === "assistant").length >= 3,
          {
            timeoutMs: LIFECYCLE_TIMEOUT_MS,
            description: "codex side chat completed MCP clanky_send_to_parent on idle parent",
            formatLastObserved: (snap) => JSON.stringify({ status: snap.state.status, messages: snap.transcript.messages }),
          },
        );
        expect(firstMcpSnapshot.transcript.messages.map((m) => m.content).join("\n")).toContain("Codex MCP sent to parent");
        const idleCodexParent = (await application.json<ChatRecord>(`/api/chats/${parent.config.id}`)).data;
        expect(idleCodexParent.state.status).toBe("idle");
        expect(idleCodexParent.state.queuedMessages?.some(
          (entry) => entry.content.includes("Codex MCP finding on idle"),
        )).toBe(true);

        await application.json(`/api/chats/${parent.config.id}/done`, { method: "POST" });
        const doneBefore = (await application.json<ChatRecord>(`/api/chats/${parent.config.id}`)).data;
        expect(doneBefore.state.status).toBe("done");

        await application.json(`/api/chats/${sideChat.config.id}/messages`, {
          method: "POST",
          body: JSON.stringify({ message: "[side-chat-send-to-parent:Codex MCP finding on done]" }),
        });
        await pollUntil(
          async () => (await application.json<ChatRecord & { transcript: { messages: Array<{ role: string; content: string }> } }>(
            `/api/chats/${sideChat.config.id}/snapshot`,
          )).data,
          (snap) => snap.state.status === "idle"
            && snap.transcript.messages.filter((m) => m.role === "assistant" && m.content.includes("Codex MCP")).length >= 2,
          { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "codex side chat completed MCP clanky_send_to_parent on done parent" },
        );
        const doneCodexParent = (await application.json<ChatRecord>(`/api/chats/${parent.config.id}`)).data;
        expect(doneCodexParent.state.status).toBe("done");
        expect(doneCodexParent.state.queuedMessages?.some(
          (entry) => entry.content.includes("Codex MCP finding on done"),
        )).toBe(true);
      }

      // Reject nested Side chats (single-level only).
      if (adapter === "copilot") {
        const nestedResponse = await application.request(`/api/chats/${sideChat.config.id}/side-chats`, {
          method: "POST",
          body: JSON.stringify({ message: "Nested side chat" }),
        });
        expect(nestedResponse.status).toBe(400);
        await nestedResponse.body?.cancel().catch(() => {});

        copilotWorkspaceId = workspace.id;
        copilotParent = readyParent;
        copilotModel = modelConfig;
        copilotDir = workspaceDir;
      }
    }

    // 2. Atomic Send as side chat from queue + explicit clanky_send_to_parent queueing while parent is streaming.
    const releaseFile = join(copilotDir, "release-parent.txt");
    await application.json(`/api/chats/${copilotParent.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: `Long task [wait-for-file:${releaseFile}]` }),
    });
    await pollUntil(
      async () => (await application.json<ChatRecord>(`/api/chats/${copilotParent.config.id}`)).data,
      (current) => current.state.status === "streaming",
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "copilot parent streaming" },
    );

    // Queue two messages sharing the same uploaded attachment blob, then move the first to a Side chat.
    const sharedBytes = new TextEncoder().encode("shared-side-chat-attachment");
    const uploadBase = `/api/chats/${encodeURIComponent(copilotParent.config.id)}/attachments/upload`;
    const { uploadId } = (await application.json<{ uploadId: string }>(uploadBase, {
      method: "POST",
      body: JSON.stringify({
        filename: "shared.txt",
        mimeType: "text/plain",
        size: sharedBytes.byteLength,
      }),
    }, 201)).data;
    await application.json(`${uploadBase}/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=0`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: sharedBytes,
    });
    const sharedAttachment = (await application.json<{
      attachment: { id: string; blobId: string; filename: string; mimeType: string; size: number };
    }>(`${uploadBase}/complete`, {
      method: "POST",
      body: JSON.stringify({ uploadId }),
    })).data.attachment;

    await application.json(`/api/chats/${copilotParent.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Quick side check from queue", attachments: [sharedAttachment] }),
    });
    await application.json(`/api/chats/${copilotParent.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Second queued parent message sharing blob", attachments: [sharedAttachment] }),
    });
    const queuedParent = await pollUntil(
      async () => (await application.json<ChatRecord>(`/api/chats/${copilotParent.config.id}`)).data,
      (current) => (current.state.queuedMessages?.length ?? 0) >= 2,
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "queued messages visible on streaming parent" },
    );
    const queuedId = queuedParent.state.queuedMessages?.[0]?.id;
    expect(queuedId).toBeTruthy();

    const moved = (await application.json<{ sideChat: ChatRecord; parentChat: ChatRecord }>(
      `/api/chats/${copilotParent.config.id}/queued-messages/${encodeURIComponent(queuedId!)}/move-to-side-chat`,
      { method: "POST" },
    )).data;
    expect(moved.parentChat.state.queuedMessages?.some((entry) => entry.id === queuedId)).toBe(false);
    expect(moved.parentChat.state.queuedMessages?.length).toBe(1);
    expect(moved.sideChat.config.scope).toBe("side_chat");
    expect(moved.sideChat.config.parentChatId).toBe(copilotParent.config.id);
    expect(moved.sideChat.state.status).toBe("starting");
    expect(moved.sideChat.state.queuedMessages?.[0]?.content).toBe("Quick side check from queue");

    await pollUntil(
      async () => (await application.json<ChatRecord>(`/api/chats/${moved.sideChat.config.id}`)).data,
      (current) => current.state.status === "idle",
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "moved side chat completed turn while parent still streaming" },
    );

    // Deleting a Side chat immediately while its background bootstrap is still running cancels cleanly without leaving an orphan.
    const cancelledSideChat = (await application.json<{ sideChat: ChatRecord }>(`/api/chats/${copilotParent.config.id}/side-chats`, {
      method: "POST",
      body: JSON.stringify({ message: "Cancel while bootstrapping" }),
    }, 201)).data.sideChat;
    expect(cancelledSideChat.state.status).toBe("starting");
    await application.json(`/api/chats/${copilotParent.config.id}/side-chats/${cancelledSideChat.config.id}`, {
      method: "DELETE",
    });
    const afterImmediateDelete = (await application.json<{ sideChats: ChatRecord[] }>(
      `/api/chats/${copilotParent.config.id}/side-chats`,
    )).data.sideChats;
    expect(afterImmediateDelete.some((entry) => entry.config.id === cancelledSideChat.config.id)).toBe(false);

    // Pre-admission initial-message failure must roll back the Side chat without leaving an orphan.
    const sideChatsBeforeInvalid = (await application.json<{ sideChats: ChatRecord[] }>(
      `/api/chats/${copilotParent.config.id}/side-chats`,
    )).data.sideChats;
    const invalidSideChatResponse = await application.request(`/api/chats/${copilotParent.config.id}/side-chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Should roll back",
        attachments: [{ id: "att-missing", blobId: "missing-blob-id", filename: "bad.txt", mimeType: "text/plain", size: 3 }],
      }),
    });
    expect(invalidSideChatResponse.ok).toBe(false);
    await invalidSideChatResponse.body?.cancel().catch(() => {});
    const sideChatsAfterInvalid = (await application.json<{ sideChats: ChatRecord[] }>(
      `/api/chats/${copilotParent.config.id}/side-chats`,
    )).data.sideChats;
    expect(sideChatsAfterInvalid.map((entry) => entry.config.id)).toEqual(
      sideChatsBeforeInvalid.map((entry) => entry.config.id),
    );

    // Explicit clanky_send_to_parent from Side chat queues into streaming parent (does NOT steer).
    const controlPrompt = `Control request: ${JSON.stringify({
      name: "clanky_send_to_parent",
      input: { message: "Side finding: switch to schema v2" },
    })}`;
    await application.json(`/api/chats/${moved.sideChat.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: controlPrompt }),
    });

    await pollUntil(
      async () => (await application.json<ChatRecord>(`/api/chats/${moved.sideChat.config.id}`)).data,
      (current) => current.state.status === "idle",
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "side chat finished clanky_send_to_parent call" },
    );

    const parentWhileStreaming = (await application.json<ChatRecord>(`/api/chats/${copilotParent.config.id}`)).data;
    expect(parentWhileStreaming.state.status).toBe("streaming");
    expect(parentWhileStreaming.state.queuedMessages?.some(
      (entry) => entry.content.includes("Side finding: switch to schema v2"),
    )).toBe(true);

    // Release the streaming parent so it finishes and drains the queued finding.
    await writeFile(releaseFile, "done");
    await pollUntil(
      async () => (await application.json<ChatRecord>(`/api/chats/${copilotParent.config.id}`)).data,
      (current) => current.state.status === "idle" && (current.state.queuedMessages?.length ?? 0) === 0,
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "parent drained queued clanky_send_to_parent message" },
    );

    // 3. Needs Attention feed surfaces Side chats with pending questions without marking the parent.
    const questionSideChat = (await application.json<{ sideChat: ChatRecord }>(`/api/chats/${copilotParent.config.id}/side-chats`, {
      method: "POST",
      body: JSON.stringify({ message: "[confirm-implementation]" }),
    }, 201)).data.sideChat;

    const attentionFeed = await pollUntil(
      async () => (await application.json<{ items: SideChatAttentionRecord[] }>("/api/side-chats/attention")).data.items,
      (items) => items.some((entry) => entry.chat.config.id === questionSideChat.config.id),
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "side chat surfaced in /api/side-chats/attention" },
    );
    const attentionMatch = attentionFeed.find((entry) => entry.chat.config.id === questionSideChat.config.id)!;
    expect(attentionMatch.parentChatId).toBe(copilotParent.config.id);
    expect(attentionMatch.parentChatName).toBe(copilotParent.config.name);

    const parentDuringQuestion = (await application.json<ChatRecord>(`/api/chats/${copilotParent.config.id}`)).data;
    expect(parentDuringQuestion.state.status).toBe("idle");

    // 4. Individual deletion removes only that Side chat; trashing parent cascades to remaining Side chats.
    await application.json(`/api/chats/${copilotParent.config.id}/side-chats/${moved.sideChat.config.id}`, {
      method: "DELETE",
    });
    const remainingAfterDelete = (await application.json<{ sideChats: ChatRecord[] }>(`/api/chats/${copilotParent.config.id}/side-chats`)).data.sideChats;
    expect(remainingAfterDelete.some((entry) => entry.config.id === moved.sideChat.config.id)).toBe(false);
    expect(remainingAfterDelete.some((entry) => entry.config.id === questionSideChat.config.id)).toBe(true);

    // Trash parent -> cascades to remaining Side chats and removes them from attention feed.
    await application.json(`/api/chats/${copilotParent.config.id}`, {
      method: "DELETE",
    });
    const attentionAfterTrash = (await application.json<{ items: SideChatAttentionRecord[] }>("/api/side-chats/attention")).data.items;
    expect(attentionAfterTrash.some((entry) => entry.parentChatId === copilotParent.config.id)).toBe(false);

    // Keep unused variables referenced cleanly.
    expect(copilotWorkspaceId.length).toBeGreaterThan(0);
    expect(copilotModel.providerID).toBe("copilot");
  } finally {
    await application.cleanup();
  }
}, 60_000);

test("side chat retains persisted initial request across fork failure, deduplicates submissionId, and recovers on retry", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();

    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");

    const workspaceDir = join(application.runDirectory, "ws-side-chat-retry");
    await mkdir(workspaceDir, { recursive: true });
    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Workspace side-chat retry",
        directory: workspaceDir,
        executionHost: host.ref,
        workspaceType: "directory",
        allowWorktrees: false,
        serverSettings: { agent: { adapter: "codex", provider: "codex" } },
      }),
    }, 201)).data;

    const models = (await application.json<Array<{ connected: boolean; providerID: string; modelID: string }>>(
      `/api/models?workspaceId=${workspace.id}`,
    )).data;
    const model = models.find((entry) => entry.connected);
    if (!model) throw new Error("Connected codex model unavailable");
    const modelConfig = { providerID: model.providerID, modelID: model.modelID, variant: "" };

    const parent = (await application.json<ChatRecord>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Parent retry test",
        workspaceId: workspace.id,
        useWorktree: false,
        model: modelConfig,
      }),
    }, 201)).data;

    await application.json(`/api/chats/${parent.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Initialize parent for fork failure test" }),
    });
    await pollUntil(
      async () => (await application.json<ChatRecord>(`/api/chats/${parent.config.id}`)).data,
      (current) => current.state.status === "idle" && Boolean(current.state.session?.id),
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "parent chat initialized" },
    );

    // Upload an attachment to verify blob retention across failed bootstrap and retry.
    const bytes = new TextEncoder().encode("retained-side-chat-payload");
    const uploadBase = `/api/chats/${encodeURIComponent(parent.config.id)}/attachments/upload`;
    const { uploadId } = (await application.json<{ uploadId: string }>(uploadBase, {
      method: "POST",
      body: JSON.stringify({ filename: "notes.txt", mimeType: "text/plain", size: bytes.byteLength }),
    }, 201)).data;
    await application.json(`${uploadBase}/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=0`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
    });
    const attachment = (await application.json<{
      attachment: { id: string; blobId: string; filename: string; mimeType: string; size: number };
    }>(`${uploadBase}/complete`, {
      method: "POST",
      body: JSON.stringify({ uploadId }),
    })).data.attachment;

    const failForkMarker = join(workspaceDir, ".clanky-fail-fork");
    await writeFile(failForkMarker, "1");

    const submissionId = crypto.randomUUID();
    const created = (await application.json<{ sideChat: ChatRecord }>(`/api/chats/${parent.config.id}/side-chats`, {
      method: "POST",
      body: JSON.stringify({
        message: "Persist me across fork failure",
        attachments: [attachment],
        submissionId,
      }),
    }, 201)).data.sideChat;

    expect(created.state.status).toBe("starting");
    expect(created.state.queuedMessages).toHaveLength(1);
    expect(created.state.queuedMessages?.[0]?.content).toBe("Persist me across fork failure");

    // Re-submitting with the same submissionId returns the existing Side chat without duplicating it.
    const duplicate = (await application.json<{ sideChat: ChatRecord }>(`/api/chats/${parent.config.id}/side-chats`, {
      method: "POST",
      body: JSON.stringify({
        message: "Persist me across fork failure",
        attachments: [attachment],
        submissionId,
      }),
    }, 201)).data.sideChat;
    expect(duplicate.config.id).toBe(created.config.id);

    // Wait for background fork to fail; initial queued message must still be persisted.
    const failed = await pollUntil(
      async () => (await application.json<ChatRecord>(`/api/chats/${created.config.id}`)).data,
      (current) => current.state.status === "failed",
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "side chat failed during fork" },
    );
    expect(failed.state.session?.id).toBeUndefined();
    expect(failed.state.queuedMessages).toHaveLength(1);
    expect(failed.state.queuedMessages?.[0]?.content).toBe("Persist me across fork failure");

    // Clear fork failure and retry via the dedicated retry endpoint.
    await rm(failForkMarker, { force: true });
    const retried = (await application.json<{ sideChat: ChatRecord }>(
      `/api/chats/${parent.config.id}/side-chats/${created.config.id}/retry`,
      { method: "POST" },
    )).data.sideChat;
    expect(retried.state.status).toBe("starting");

    const recovered = await pollUntil(
      async () => (await application.json<ChatRecord & { transcript: { messages: Array<{ role: string; content: string }> } }>(
        `/api/chats/${created.config.id}/snapshot`,
      )).data,
      (snap) => snap.state.status === "idle" && Boolean(snap.state.session?.id) && (snap.state.queuedMessages?.length ?? 0) === 0,
      { timeoutMs: LIFECYCLE_TIMEOUT_MS, description: "retried side chat forked and dispatched initial message" },
    );
    expect(recovered.transcript.messages.some(
      (message) => message.role === "user" && message.content.includes("Persist me across fork failure"),
    )).toBe(true);
    expect(recovered.transcript.messages.some((message) => message.role === "assistant")).toBe(true);
  } finally {
    await application.cleanup();
  }
}, 60_000);
