import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { E2E_IMAGE_DATA } from "./providers/image-input";
import { E2EApplication } from "./support/application";
import { createLocalChat, createLocalWorkspace } from "./support/local-chat";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";
import {
  installExternalCodexProvider,
  installExternalNativeOpenCodeProvider,
  installExternalNativeClaudeProvider,
  installExternalNativeGrokProvider,
} from "./support/provider";
import { BACKGROUND_DELEGATED, publishBackgroundResult } from "./providers/background-work";

interface WorkspaceLimits {
  supported: boolean;
  limits: {
    items: Array<{ id: string; label: string; usedPercent?: number; detail?: string }>;
  } | null;
}

interface Chat {
  config: { id: string };
  state: {
    status: string;
    usage?: {
      subscriptionLimits?: {
        plan?: string;
        items: Array<{ id: string; label: string; usedPercent?: number; valueText?: string; resetsAt?: string }>;
      };
    };
    harness?: { questions?: Array<{ requestId: string; status: string; secretIdentifier?: string }> };
  };
}

interface Snapshot {
  state: Chat["state"];
  transcript: {
    messages: Array<{ role: string; content: string }>;
    toolCalls?: Array<{ name: string; kind: string; summary: string; outputLabel: string }>;
  };
}

function describeChat({ state }: Chat): string {
  return JSON.stringify({
    status: state.status, limits: state.usage?.subscriptionLimits?.items,
    questions: state.harness?.questions?.map((entry) => entry.status),
  });
}

const providers = [
  { adapter: "copilot", provider: "copilot" },
  { adapter: "codex", provider: "codex", install: installExternalCodexProvider },
  { adapter: "opencode2", provider: "opencode", install: installExternalNativeOpenCodeProvider },
  { adapter: "claude", provider: "claude", install: installExternalNativeClaudeProvider },
  { adapter: "grok", provider: "grok", install: installExternalNativeGrokProvider },
] as const;

for (const provider of providers) {
  test(`${provider.adapter} users chat with their native provider and read their project`, async () => {
    const application = await E2EApplication.create();
    const receivedNotifications: Array<{ method: string; path: string; contentType: string | null; body: unknown }> = [];
    const receiver = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        receivedNotifications.push({
          method: request.method, path: new URL(request.url).pathname,
          contentType: request.headers.get("content-type"), body: await request.json(),
        });
        return new Response(null, { status: 204 });
      },
    });
    try {
      if ("install" in provider) await provider.install(application.providerBinDirectory);
      await application.start();
      await application.json("/api/preferences/notifications", {
        method: "PUT", body: JSON.stringify({ webhookUrl: `http://127.0.0.1:${receiver.port}/webhook` }),
      });
      const { workspace, connected } = await createLocalWorkspace(application, {
        name: "Native project", adapter: provider.adapter, provider: provider.provider, allowClankyContext: false,
      });

      const codexLimitItems = [
        expect.objectContaining({ label: "5-hour", usedPercent: 35 }),
        expect.objectContaining({ label: "Weekly", usedPercent: 12 }),
      ];
      const openCodeLimitItems = [
        expect.objectContaining({ label: "5-hour", usedPercent: 28 }),
        expect.objectContaining({ label: "Weekly", usedPercent: 9 }),
        expect.objectContaining({ label: "Monthly", usedPercent: 4 }),
      ];
      const initialWorkspaceLimits = (await application.json<WorkspaceLimits>(
        `/api/workspaces/${workspace.id}/subscription-limits`,
      )).data;
      if (provider.adapter === "claude") {
        expect(initialWorkspaceLimits).toEqual({ supported: false, limits: null });
        const unsupportedRefresh = await application.json<{ error?: string }>(
          `/api/workspaces/${workspace.id}/subscription-limits/refresh`,
          { method: "POST" },
          409,
        );
        expect(unsupportedRefresh.data.error).toBe("harness_unsupported_feature");
      } else {
        expect(initialWorkspaceLimits).toEqual({ supported: true, limits: null });
        const refreshedWorkspaceLimits = (await application.json<WorkspaceLimits>(
          `/api/workspaces/${workspace.id}/subscription-limits/refresh`, { method: "POST" },
        )).data;
        expect(refreshedWorkspaceLimits.supported).toBe(true);
        const refreshedItems = refreshedWorkspaceLimits.limits?.items;
        if (provider.adapter === "copilot") {
          expect(refreshedItems).toEqual([
            expect.objectContaining({ label: "Premium requests", usedPercent: 35, detail: "130 of 200 requests left" }),
            expect.objectContaining({ label: "Code review", usedPercent: 20, detail: "80 of 100 requests left" }),
          ]);
        } else if (provider.adapter === "codex") {
          expect(refreshedItems).toEqual(codexLimitItems);
        } else if (provider.adapter === "grok") {
          expect(refreshedItems).toEqual([
            expect.objectContaining({ label: "Monthly usage", usedPercent: 31 }),
            expect.objectContaining({ label: "Prepaid balance", valueText: "$42.50" }),
          ]);
        } else {
          expect(refreshedItems).toEqual(openCodeLimitItems);
        }
        const cachedWorkspaceLimits = (await application.json<WorkspaceLimits>(
          `/api/workspaces/${workspace.id}/subscription-limits`,
        )).data;
        expect(cachedWorkspaceLimits).toEqual(refreshedWorkspaceLimits);
      }

      const { id: chatId } = await createLocalChat(application, workspace.id, connected, "Project discussion");
      const path = `/api/chats/${chatId}`;
      const readChat = async (signal: AbortSignal) => (await application.json<Chat>(path, { signal })).data;
      const readSnapshot = async (signal?: AbortSignal) => (await application.json<Snapshot>(`${path}/snapshot?full=1`, { signal })).data;
      const idle = async () => {
        const state = await pollUntil(readChat,
          (value) => ["idle", "failed", "stopped"].includes(value.state.status),
          { description: `${provider.adapter} native response`, timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: describeChat });
        expect(state.state.status).toBe("idle");
        return await readSnapshot();
      };
      await application.json(`${path}/messages`, {
        method: "POST",
        body: JSON.stringify({
          message: 'List this project.\nControl request: [{"name":"clanky_list_workspaces","input":{"cursor":null,"limit":null}}]',
        }),
      });
      const listWorkspacesSnapshot = await idle();
      expect(listWorkspacesSnapshot.transcript.messages.some((message) =>
        message.role === "assistant" && message.content.includes(workspace.id))).toBe(true);
      expect(listWorkspacesSnapshot.transcript.toolCalls).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: "clanky_workspace",
          summary: "List workspaces",
          outputLabel: "Result",
        }),
      ]));

      const chatWithLimits = await pollUntil(
        readChat,
        (value) => (value.state.usage?.subscriptionLimits?.items.length ?? 0) > 0,
        { description: `${provider.adapter} subscription limits`, timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: describeChat },
      );
      const limitItems = chatWithLimits.state.usage!.subscriptionLimits!.items;
      if (provider.adapter === "copilot") {
        expect(limitItems).toEqual([
          expect.objectContaining({ label: "AI credits", usedPercent: 35, detail: "130 of 200 AI credits left" }),
          expect.objectContaining({ label: "Code review", usedPercent: 20, detail: "80 of 100 AI credits left" }),
        ]);
      } else if (provider.adapter === "codex") {
        expect(limitItems).toEqual(codexLimitItems);
      } else if (provider.adapter === "claude") {
        expect(limitItems).toEqual([
          expect.objectContaining({ label: "5-hour", usedPercent: 42 }),
          expect.objectContaining({ label: "Weekly", usedPercent: 18 }),
        ]);
      } else if (provider.adapter === "grok") {
        expect(limitItems).toEqual([
          expect.objectContaining({ label: "Monthly usage", usedPercent: 31 }),
          expect.objectContaining({ label: "Prepaid balance", valueText: "$42.50" }),
        ]);
      } else {
        expect(limitItems).toEqual(openCodeLimitItems);
      }

      const resultPath = join(application.runDirectory, `${provider.adapter}-background-result.txt`);
      const notificationPayload = {
        title: `${provider.adapter} build finished`,
        shortDescription: "Background monitor completed.",
        markdownContent: "Pipeline **10701150** succeeded.",
      };
      await application.json(`${path}/messages`, {
        method: "POST",
        body: JSON.stringify({
          message: [
            `Monitor the background task. [background-result:${resultPath}]`,
            `Background control request: ${JSON.stringify([
              { name: "clanky_send_notification", input: notificationPayload },
              { name: "clanky_get_ui_state", input: { section: null, cursor: null } },
            ])}`,
          ].join("\n"),
        }),
      });
      expect((await idle()).transcript.messages.some((message) =>
        message.role === "assistant" && message.content.includes(BACKGROUND_DELEGATED))).toBe(true);
      if (provider.adapter === "codex") {
        const resetChat = await pollUntil(
          readChat,
          (value) => value.state.usage?.subscriptionLimits?.items.some((item) => item.label === "5-hour" && item.usedPercent === 5) === true,
          { description: "codex subscription limit reset/decrease", timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: describeChat },
        );
        expect(resetChat.state.usage!.subscriptionLimits!.items).toEqual([
          expect.objectContaining({ label: "5-hour", usedPercent: 5 }),
          expect.objectContaining({ label: "Weekly", usedPercent: 12 }),
        ]);
      }
      await publishBackgroundResult(resultPath, "Pipeline 10701150 succeeded.");
      const report = await pollUntil(
        async (signal) => {
          const { state, transcript } = await readSnapshot(signal);
          if (["failed", "stopped"].includes(state.status)) throw new Error(`Background turn ${state.status}`);
          const reply = transcript.messages.findLast((message) => message.role === "assistant");
          return { status: state.status, reply: reply?.content };
        },
        ({ status, reply }) => status === "idle" && reply?.includes("Background control results: ") === true,
        {
          description: `${provider.adapter} background continuation control tools`, timeoutMs: LIFECYCLE_TIMEOUT_MS,
          formatLastObserved: ({ status, reply }) => `status: ${status}, reply length: ${reply?.length ?? 0}`,
        },
      );
      expect(report.reply).toContain("Pipeline 10701150 succeeded.");
      const controlResults = JSON.parse(report.reply!.split("Background control results: ")[1]!) as Array<Record<string, unknown>>;
      expect(controlResults[0]).toMatchObject({ ok: true, completion: "completed", status: "accepted" });
      expect(controlResults[1]).toMatchObject({
        status: "unavailable",
        reason: "no_originating_client",
      });
      expect(receivedNotifications).toEqual([{
        method: "POST", path: "/webhook", contentType: "application/json", body: notificationPayload,
      }]);

      if (provider.adapter === "copilot" || provider.adapter === "claude" || provider.adapter === "grok") {
        const identifier = "project-cli-token";
        await application.json(`${path}/messages`, {
          method: "POST", body: JSON.stringify({
            message: `Secret request: ${JSON.stringify({
              identifier, label: "CLI token", reason: "Authenticate the project CLI.",
            })}`,
          }),
        });
        const question = await pollUntil(
          async (signal) => (await readChat(signal)).state.harness?.questions?.find((entry) =>
            entry.status === "pending" && entry.secretIdentifier === identifier),
          (entry) => entry !== undefined,
          { description: "private CLI input request", timeoutMs: LIFECYCLE_TIMEOUT_MS },
        );
        const secret = `sanity-private-${crypto.randomUUID()}`;
        await application.json(`${path}/secrets/${question.requestId}`, {
          method: "POST", body: JSON.stringify({ value: secret }),
        });
        const snapshot = await idle();
        const digest = new Bun.CryptoHasher("sha256").update(secret).digest("hex");
        expect(snapshot.transcript.messages.some((message) =>
          message.role === "assistant" && message.content.startsWith("Secret file used: ")
          && message.content.includes(digest))).toBe(true);
        expect(JSON.stringify(snapshot)).not.toContain(secret);
      }
    } catch (error) {
      console.error(await application.diagnostics());
      throw error;
    } finally {
      try {
        await application.cleanup();
      } finally {
        await receiver.stop(true);
      }
    }
  });
}

test("opencode2 reconnects and recovers history via paginated message.list when /log emits only log.synced", async () => {
  const application = await E2EApplication.create();
  const emptyLogEnv = { OPENCODE_E2E_EMPTY_LOG: "1" };
  try {
    await installExternalNativeOpenCodeProvider(application.providerBinDirectory);
    await application.start({ env: emptyLogEnv });
    const { workspace, connected } = await createLocalWorkspace(application, {
      name: "OpenCode 2.6.7 project", adapter: "opencode2", provider: "opencode", allowClankyContext: false,
    });
    const { id: chatId } = await createLocalChat(application, workspace.id, connected, "OpenCode reconnect");
    const path = `/api/chats/${chatId}`;
    const readChat = async (signal: AbortSignal) => (await application.json<Chat>(path, { signal })).data;
    const readSnapshot = async () => (await application.json<Snapshot>(`${path}/snapshot?full=1`)).data;
    const waitForIdle = async () => {
      const state = await pollUntil(
        readChat,
        (value) => ["idle", "failed", "stopped"].includes(value.state.status),
        { description: "opencode2 turn completion", timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: describeChat },
      );
      expect(state.state.status).toBe("idle");
      return await readSnapshot();
    };

    // Turn 1 exercises live sequence-gap reconciliation when /log returns only log.synced.
    const firstPrompt = "First turn";
    await application.json(`${path}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: firstPrompt }),
    });
    const conversation = ({ transcript }: Snapshot) => transcript.messages
      .filter(({ role }) => role === "user" || role === "assistant")
      .map(({ role, content }) => ({ role, content }));
    const firstTurn = [
      { role: "user", content: firstPrompt },
      { role: "assistant", content: "Control results: []" },
    ];
    expect(conversation(await waitForIdle())).toEqual(firstTurn);

    // Cold restart forces resumeSession + readSessionHistory via paginated message.list.
    await application.restart({ env: { ...emptyLogEnv, OPENCODE_E2E_UNAVAILABLE_HISTORY: "1" } });
    const secondPrompt = 'List this project after restart.\nControl request: [{"name":"clanky_list_workspaces","input":{"cursor":null,"limit":null}}]';
    await application.json(`${path}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: secondPrompt }),
    });
    expect(conversation(await waitForIdle())).toEqual([
      ...firstTurn,
      { role: "user", content: secondPrompt },
      { role: "assistant", content: expect.stringContaining(workspace.id) },
    ]);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test("image-viewing tools attach previews to tool details without emitting standalone assistant image messages", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();

    const { workspace: copilotWorkspace, connected: copilotConnected } = await createLocalWorkspace(application, {
      name: "Copilot image tools", adapter: "copilot", provider: "copilot", allowClankyContext: false,
    });
    const { id: copilotChatId } = await createLocalChat(application, copilotWorkspace.id, copilotConnected, "Copilot view image");
    await application.json(`/api/chats/${copilotChatId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Inspect this screenshot [view-image:captures/dashboard.png] [generate-image]" }),
    });
    const copilotIdle = await pollUntil(
      async (signal) => (await application.json<Chat>(`/api/chats/${copilotChatId}`, { signal })).data,
      (value) => ["idle", "failed", "stopped"].includes(value.state.status),
      { description: "copilot image tool completion", timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: describeChat },
    );
    expect(copilotIdle.state.status).toBe("idle");

    interface RichSnapshot {
      transcript: {
        messages: Array<{ id: string; role: string; content: string; attachments?: Array<{ filename: string; mimeType: string }> }>;
        toolCalls: Array<{ id: string; name: string; kind: string; summary: string; hasImagePreview?: boolean }>;
      };
    }
    interface ToolDetailResponse {
      id: string;
      output: unknown;
      extras?: Array<{ id: string; type: string; sourcePath?: string; image: { filename: string; mimeType: string; data: string } }>;
    }

    const copilotSnapshot = (await application.json<RichSnapshot>(`/api/chats/${copilotChatId}/snapshot?full=1`)).data;
    const viewTool = copilotSnapshot.transcript.toolCalls.find((tool) => tool.name === "view");
    expect(viewTool).toMatchObject({
      kind: "view_image",
      summary: "View image captures/dashboard.png",
      hasImagePreview: true,
    });
    // Non-view tool (`render_chart`) still produces a standalone assistant image message, while `view` does not.
    const assistantImageMessages = copilotSnapshot.transcript.messages.filter(
      (message) => message.role === "assistant" && (message.attachments?.length ?? 0) > 0,
    );
    expect(assistantImageMessages).toHaveLength(1);
    expect(assistantImageMessages[0]?.attachments?.[0]).toMatchObject({
      filename: "generated-image-1.png",
      mimeType: "image/png",
    });
    const copilotDetail = (await application.json<ToolDetailResponse>(
      `/api/chats/${copilotChatId}/tool-calls/${encodeURIComponent(viewTool!.id)}`,
    )).data;
    expect(copilotDetail.extras).toEqual([
      expect.objectContaining({
        type: "image_preview",
        sourcePath: "captures/dashboard.png",
        image: expect.objectContaining({
          filename: "dashboard.png",
          mimeType: "image/png",
          data: E2E_IMAGE_DATA,
        }),
      }),
    ]);
    expect(JSON.stringify(copilotDetail.output)).not.toContain(E2E_IMAGE_DATA);

    // Codex `imageView` resolves its preview from disk into tool details without an extra assistant image message.
    const { workspace: codexWorkspace, connected: codexConnected } = await createLocalWorkspace(application, {
      name: "Codex image tools", adapter: "codex", provider: "codex", allowClankyContext: false,
    });
    const captureDir = join(application.runDirectory, "captures");
    await mkdir(captureDir, { recursive: true });
    await Bun.write(join(captureDir, "codex-shot.png"), Buffer.from(E2E_IMAGE_DATA, "base64"));

    const { id: codexChatId } = await createLocalChat(application, codexWorkspace.id, codexConnected, "Codex view image");
    await application.json(`/api/chats/${codexChatId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Inspect [codex-view-image:captures/codex-shot.png]" }),
    });
    const codexSnapshot = await pollUntil(
      async (signal) => {
        const chat = (await application.json<Chat>(`/api/chats/${codexChatId}`, { signal })).data;
        if (["failed", "stopped"].includes(chat.state.status)) {
          throw new Error(`Codex imageView chat ${chat.state.status}`);
        }
        const snapshot = (await application.json<RichSnapshot>(`/api/chats/${codexChatId}/snapshot?full=1`, { signal })).data;
        return { status: chat.state.status, snapshot };
      },
      ({ status, snapshot }) => status === "idle"
        && snapshot.transcript.toolCalls.some((tool) => tool.kind === "view_image" && tool.hasImagePreview === true),
      { description: "codex imageView disk preview", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    const codexViewTool = codexSnapshot.snapshot.transcript.toolCalls.find((tool) => tool.kind === "view_image");
    expect(codexViewTool).toMatchObject({
      name: "view_image",
      kind: "view_image",
      summary: "View image captures/codex-shot.png",
      hasImagePreview: true,
    });
    expect(codexSnapshot.snapshot.transcript.messages.filter(
      (message) => message.role === "assistant" && (message.attachments?.length ?? 0) > 0,
    )).toHaveLength(0);
    const codexDetail = (await application.json<ToolDetailResponse>(
      `/api/chats/${codexChatId}/tool-calls/${encodeURIComponent(codexViewTool!.id)}`,
    )).data;
    expect(codexDetail.extras).toEqual([
      expect.objectContaining({
        type: "image_preview",
        sourcePath: "captures/codex-shot.png",
        image: expect.objectContaining({
          filename: "codex-shot.png",
          mimeType: "image/png",
          data: E2E_IMAGE_DATA,
        }),
      }),
    ]);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
