import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { createLocalChat, createLocalWorkspace } from "./support/local-chat";
import { pollUntil } from "./support/polling";
import {
  installExternalNativeGrokProvider,
  installProviderAuthFixtures,
} from "./support/provider";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface Chat {
  config: { id: string };
  state: {
    status: string;
    queuedMessages?: Array<{ id: string; content: string }>;
    harness?: {
      questions?: Array<{
        requestId: string;
        status: string;
        questions?: Array<{ question: string }>;
      }>;
      activity?: {
        observation?: string;
        activities?: Array<{
          id: string;
          kind: string;
          status: string;
          description?: string;
        }>;
      };
    };
  };
}

interface Snapshot {
  state: Chat["state"];
  transcript: {
    messages: Array<{ role: string; content: string }>;
    toolCalls?: Array<{ name: string; status: string }>;
  };
}

test.concurrent("grok supports interactive questions, mid-turn steering, and strict subagent control-tool isolation", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalNativeGrokProvider(application.providerBinDirectory);
    await application.start();

    const { workspace, connected } = await createLocalWorkspace(application, {
      name: "Grok parity workspace",
      adapter: "grok",
      provider: "grok",
      allowClankyContext: false,
    });
    expect(connected.providerID).toBe("grok");

    // Verify descending CLI reasoningEfforts are normalized to ascending slider order.
    const workspaceModels = (await application.json<Array<{
      providerID: string;
      modelID: string;
      variants?: string[];
    }>>(`/api/models?workspaceId=${workspace.id}`)).data;
    expect(workspaceModels.find((m) => m.providerID === "grok" && m.modelID === "grok-4")?.variants).toEqual([
      "",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(workspaceModels.find((m) => m.providerID === "grok" && m.modelID === "grok-4-fast")?.variants).toEqual([
      "",
      "low",
      "high",
    ]);

    const { id: chatId } = await createLocalChat(application, workspace.id, connected, "Grok parity chat");
    const path = `/api/chats/${chatId}`;
    const readChat = async (signal: AbortSignal) => (await application.json<Chat>(path, { signal })).data;
    const readSnapshot = async () => (await application.json<Snapshot>(`${path}/snapshot?full=1`)).data;
    const waitIdle = async (description: string) => {
      const chat = await pollUntil(
        readChat,
        (value) => ["idle", "failed", "stopped"].includes(value.state.status),
        { description, timeoutMs: LIFECYCLE_TIMEOUT_MS },
      );
      expect(chat.state.status).toBe("idle");
      return await readSnapshot();
    };

    // 1. Interactive question (`_x.ai/ask_user_question`).
    await application.json(`${path}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Deploy the service [ask-question]" }),
    });
    const pendingQuestion = await pollUntil(
      async (signal) => (await readChat(signal)).state.harness?.questions?.find((entry) => entry.status === "pending"),
      (entry) => entry !== undefined,
      { description: "grok pending question", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    await application.json(`${path}/questions/${encodeURIComponent(pendingQuestion.requestId)}`, {
      method: "POST",
      body: JSON.stringify({ answers: [["Staging"]] }),
    });
    const afterQuestion = await waitIdle("grok question completion");
    expect(afterQuestion.transcript.messages.some((message) =>
      message.role === "assistant" && message.content.includes("Question answered: Staging"))).toBe(true);

    // 2. Mid-turn steering (`_x.ai/interject`).
    await application.json(`${path}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Start long work [wait-for-steer]" }),
    });
    await pollUntil(
      readChat,
      (value) => value.state.status === "streaming" || value.state.status === "waiting",
      { description: "grok busy before steer", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    await application.json(`${path}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Focus on tests first" }),
    });
    const queued = await pollUntil(
      async (signal) => (await readChat(signal)).state.queuedMessages?.[0],
      (entry) => entry !== undefined,
      { description: "grok queued message to steer", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    await application.json(`${path}/queued-messages/${encodeURIComponent(queued.id)}/steer`, {
      method: "POST",
    });
    const afterSteer = await waitIdle("grok steered completion");
    expect(afterSteer.transcript.messages.some((message) =>
      message.role === "assistant" && message.content.includes("Steered with: Focus on tests first"))).toBe(true);

    // 3. Subagent tracking + strict PreToolUse isolation denying Clanky control tools to subagents.
    await application.json(`${path}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Delegate exploration [spawn-subagent-isolation]" }),
    });
    const afterSubagent = await waitIdle("grok subagent isolation turn");
    expect(afterSubagent.transcript.messages.some((message) =>
      message.role === "assistant" && message.content.includes("Subagent completed; control denied:"))).toBe(true);
    const subagents = (await application.json<{
      items: Array<{ id: string; parentId?: string; title?: string; status?: string }>;
    }>(`${path}/subagents`)).data;
    expect(subagents.items.length).toBeGreaterThanOrEqual(1);
    const childSubagent = subagents.items[0]!;
    // Direct child of root must never become its own parent.
    expect(childSubagent.parentId).toBeUndefined();

    // 4. Native usage mapping + auth status via `_x.ai/auth/info`.
    const usageChat = await pollUntil(
      async (signal) => (await application.json<{
        state: {
          usage?: {
            inputTokens?: number;
            outputTokens?: number;
            cacheReadTokens?: number;
            reasoningTokens?: number;
          };
        };
      }>(path, { signal })).data,
      (value) => typeof value.state.usage?.inputTokens === "number",
      { description: "grok native usage snapshot", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    expect(usageChat.state.usage?.inputTokens).toBe(120);
    expect(usageChat.state.usage?.outputTokens).toBe(45);
    expect(usageChat.state.usage?.cacheReadTokens).toBe(20);
    expect(usageChat.state.usage?.reasoningTokens).toBe(15);

    const hosts = (await application.json<Array<{ ref: { kind: string; nodeId: string } }>>("/api/execution-hosts")).data;
    const localHost = hosts.find((entry) => entry.ref.kind === "local")!;
    const authStatus = (await application.json<{
      providers: Array<{ providerID: string; state: string }>;
    }>(`/api/execution-hosts/local/${encodeURIComponent(localHost.ref.nodeId)}/provider-auth`)).data;
    expect(authStatus.providers.find((entry) => entry.providerID === "grok")?.state).toBe("authenticated");

    // 5. Fork (`_x.ai/session/fork`) via Side chat.
    const sideChat = (await application.json<{
      sideChat: { config: { id: string } };
    }>(`${path}/side-chats`, {
      method: "POST",
      body: JSON.stringify({ message: "Forked follow-up check" }),
    }, 201)).data.sideChat;
    const sideChatReady = await pollUntil(
      async (signal) => (await application.json<Chat>(`/api/chats/${sideChat.config.id}`, { signal })).data,
      (value) => ["idle", "failed", "stopped"].includes(value.state.status),
      { description: "grok forked side chat idle", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    expect(sideChatReady.state.status).toBe("idle");

    // 6. Cold server restart: durable message IDs preserve resumed responses and completed-child history remains readable.
    await application.restart();
    await application.json(`${path}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Post-restart follow-up message" }),
    });
    const afterRestart = await waitIdle("grok resumed turn after restart");
    expect(afterRestart.transcript.messages.some((message) =>
      message.role === "assistant" && message.content.includes("Post-restart follow-up message"))).toBe(true);

    const childSnapshot = (await application.json<{
      transcript: { messages: Array<{ role: string; content: string }> };
    }>(`${path}/subagents/${encodeURIComponent(childSubagent.id)}/snapshot`)).data;
    expect(childSnapshot.transcript.messages.some((message) =>
      message.content.includes("Subagent inspecting files."))).toBe(true);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("grok supports interactive device-code and API-key sign-in and discovers models after login", async () => {
  const application = await E2EApplication.create();
  try {
    await installProviderAuthFixtures(application.providerBinDirectory);
    await application.start();

    const hosts = (await application.json<Array<{
      ref: { kind: string; nodeId: string };
      harnessAdapters: string[];
      capabilities: { grokHarness?: number; providerAuth?: number };
    }>>("/api/execution-hosts")).data;
    const localHost = hosts.find((entry) => entry.ref.kind === "local")!;
    expect(localHost.capabilities.grokHarness).toBe(1);
    expect(localHost.harnessAdapters).toContain("grok");

    const hostBase = `/api/execution-hosts/local/${encodeURIComponent(localHost.ref.nodeId)}`;
    const authBase = `${hostBase}/provider-auth`;

    const initial = (await application.json<{
      supported: boolean;
      providers: Array<{ providerID: string; state: string; signInSupported: boolean; methods?: string[] }>;
    }>(authBase)).data;
    const grokInitial = initial.providers.find((entry) => entry.providerID === "grok")!;
    expect(grokInitial.state).toBe("unauthenticated");
    expect(grokInitial.signInSupported).toBe(true);
    expect(grokInitial.methods).toEqual(["grok_device_code", "grok_api_key"]);

    // 1. Device-code flow (`grok login --device-auth`).
    const started = (await application.json<{
      sessionId: string;
      state: string;
      verificationUrl?: string;
      userCode?: string;
    }>(`${authBase}/sessions`, {
      method: "POST",
      body: JSON.stringify({ providerID: "grok", method: "grok_device_code" }),
    }, 201)).data;
    expect(started.state).toBe("device_code");
    expect(started.verificationUrl).toBe("https://accounts.x.ai/device");
    expect(started.userCode).toBe("GRK-9090");

    const authStateDir = join(application.homeDirectory, ".e2e-provider-auth");
    await mkdir(authStateDir, { recursive: true, mode: 0o700 });
    await Bun.write(join(authStateDir, "grok-approved.json"), JSON.stringify({ approved: true }));

    const completed = await pollUntil(
      async (signal) => (await application.json<{ state: string; account?: { email?: string } }>(
        `${authBase}/sessions/${started.sessionId}`, { signal },
      )).data,
      (snapshot) => snapshot.state === "completed" || snapshot.state === "failed",
      { description: "grok device code completion", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    expect(completed.state).toBe("completed");
    expect(completed.account?.email).toBe("grok-e2e@example.com");

    // 2. Model discovery sees authenticated Grok models.
    const models = (await application.json<Array<{ providerID: string; modelID: string }>>(
      `${hostBase}/chat-models`,
      {
        method: "POST",
        body: JSON.stringify({ directory: application.runDirectory, providerID: "grok" }),
      },
    )).data;
    expect(models.some((model) => model.providerID === "grok" && model.modelID === "e2e-grok-authed-model")).toBe(true);

    // 3. API-key flow (`_x.ai/setApiKey`).
    const apiKeySession = (await application.json<{ state: string }>(`${authBase}/sessions`, {
      method: "POST",
      body: JSON.stringify({ providerID: "grok", method: "grok_api_key", apiKey: "xai-test-key-12345" }),
    }, 201)).data;
    expect(apiKeySession.state).toBe("completed");
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("grok discovers and imports external CLI sessions while excluding Clanky-owned sessions", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalNativeGrokProvider(application.providerBinDirectory);
    await application.start();

    const { workspace, connected } = await createLocalWorkspace(application, {
      name: "Grok import workspace",
      adapter: "grok",
      provider: "grok",
      allowClankyContext: false,
    });

    // Seed an external Grok CLI session directly under $HOME/.grok/e2e-grok-state/sessions.
    const externalSessionId = "grok-external-cli-1";
    const sessionsDir = join(application.homeDirectory, ".grok", "e2e-grok-state", "sessions");
    await mkdir(sessionsDir, { recursive: true, mode: 0o700 });
    await Bun.write(
      join(sessionsDir, `${externalSessionId}.json`),
      JSON.stringify({
        sessionId: externalSessionId,
        cwd: application.runDirectory,
        title: "External Grok debugging session",
        model: "grok-4",
        reasoningEffort: "medium",
        createdAt: "2026-04-01T10:00:00.000Z",
        updatedAt: "2026-04-01T10:05:00.000Z",
        sdkServers: [],
        hookIds: [],
        askUserQuestion: true,
        updates: [
          { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Explain the build failure" } },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The missing symbol was in parser.ts." } },
        ],
      }),
    );

    // Also create a Clanky-owned Grok chat so we verify it is excluded from external CLI sessions.
    const { id: clankyChatId } = await createLocalChat(application, workspace.id, connected, "Owned Grok chat");
    await application.json(`/api/chats/${clankyChatId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Hello from Clanky" }),
    });
    await pollUntil(
      async (signal) => (await application.json<Chat>(`/api/chats/${clankyChatId}`, { signal })).data,
      (chat) => ["idle", "failed", "stopped"].includes(chat.state.status),
      { description: "owned grok chat idle", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );

    const hosts = (await application.json<Array<{ ref: { kind: string; nodeId: string } }>>("/api/execution-hosts")).data;
    const localHost = hosts.find((entry) => entry.ref.kind === "local")!;
    const hostBase = `/api/execution-hosts/local/${encodeURIComponent(localHost.ref.nodeId)}`;

    const listed = (await application.json<{
      sessions: Array<{ sessionId: string; title: string }>;
    }>(`${hostBase}/cli-sessions?provider=grok`)).data;
    expect(listed.sessions.map((entry) => entry.sessionId)).toEqual([externalSessionId]);

    const imported = (await application.json<{
      config: { id: string; workspaceId?: string };
    }>("/api/chats/import-cli-session", {
      method: "POST",
      body: JSON.stringify({
        source: {
          hostKind: "local",
          hostId: localHost.ref.nodeId,
          provider: "grok",
          sessionId: externalSessionId,
        },
        workspaceId: workspace.id,
        model: { providerID: "grok", modelID: connected.modelID, variant: "" },
        useWorktree: false,
      }),
    }, 201)).data;

    const snapshot = (await application.json<Snapshot>(`/api/chats/${imported.config.id}/snapshot?full=1`)).data;
    expect(snapshot.transcript.messages.some((message) =>
      message.role === "user" && message.content.includes("Explain the build failure"))).toBe(true);
    expect(snapshot.transcript.messages.some((message) =>
      message.role === "assistant" && message.content.includes("parser.ts"))).toBe(true);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("grok binary probe and native update flow work end-to-end", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "clanky-grok-bin-"));
  const registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (decodeURIComponent(url.pathname) === "/@xai-official/grok/latest") {
        return Response.json({ name: "@xai-official/grok", version: "1.0.130" });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  const application = await E2EApplication.create();
  try {
    const versionFile = join(tempDir, "grok.version");
    await writeFile(versionFile, "1.0.122", "utf8");
    const grokBin = join(application.providerBinDirectory, "grok");
    await mkdir(application.providerBinDirectory, { recursive: true, mode: 0o700 });
    await writeFile(
      grokBin,
      `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  printf 'grok %s\\n' "$(cat '${versionFile}')"
  exit 0
fi
if [ "\${1:-}" = "update" ]; then
  printf '1.0.130' > '${versionFile}'
  printf 'Updated Grok CLI to 1.0.130\\n'
  exit 0
fi
exit 1
`,
      { encoding: "utf8", mode: 0o755 },
    );
    await chmod(grokBin, 0o755);

    await application.start({
      env: { npm_config_registry: `http://127.0.0.1:${registry.port}` },
    });

    const hosts = (await application.json<Array<{ ref: { kind: string; nodeId: string } }>>("/api/execution-hosts")).data;
    const localHost = hosts.find((entry) => entry.ref.kind === "local")!;
    const binBase = `/api/execution-hosts/local/${encodeURIComponent(localHost.ref.nodeId)}/provider-binaries`;

    const before = (await application.json<{
      binaries: Array<{ adapter: string; installedVersion: string | null; latestVersion: string | null; status: string; canUpdate: boolean }>;
    }>(binBase)).data;
    const grokBefore = before.binaries.find((entry) => entry.adapter === "grok")!;
    expect(grokBefore.installedVersion).toBe("1.0.122");
    expect(grokBefore.latestVersion).toBe("1.0.130");
    expect(grokBefore.status).toBe("update_available");
    expect(grokBefore.canUpdate).toBe(true);

    const updated = (await application.json<{
      updated: boolean;
      previousVersion: string | null;
      binary: { installedVersion: string | null; status: string };
    }>(`${binBase}/update`, {
      method: "POST",
      body: JSON.stringify({ adapter: "grok" }),
    })).data;
    expect(updated.updated).toBe(true);
    expect(updated.previousVersion).toBe("1.0.122");
    expect(updated.binary.installedVersion).toBe("1.0.130");
    expect(updated.binary.status).toBe("up_to_date");
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    registry.stop(true);
    await application.cleanup();
    await rm(tempDir, { recursive: true, force: true });
  }
});
