import { expect, test } from "bun:test";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";
import {
  installExternalCodexProvider,
  installExternalNativeOpenCodeProvider,
  installExternalNativeClaudeProvider,
} from "./support/provider";
import { BACKGROUND_DELEGATED, publishBackgroundResult } from "./providers/background-work";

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
  transcript: { messages: Array<{ role: string; content: string }> };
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
      const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
        .data.find((entry) => entry.ref["kind"] === "local");
      if (!host) throw new Error("Local execution host unavailable");
      const workspace = (await application.json<{ id: string }>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({
          name: "Native project", directory: application.runDirectory, executionHost: host.ref,
          workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
          serverSettings: { agent: { adapter: provider.adapter, provider: provider.provider } },
        }),
      }, 201)).data;
      const connected = (await application.json<Array<{
        providerID: string; modelID: string; connected: boolean;
      }>>(`/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected);
      if (!connected) throw new Error(`${provider.adapter} model unavailable`);

      const initialWorkspaceLimits = (await application.json<{
        supported: boolean;
        limits: {
          items: Array<{ id: string; label: string; usedPercent?: number; detail?: string }>;
        } | null;
      }>(`/api/workspaces/${workspace.id}/subscription-limits`)).data;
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
        const refreshedWorkspaceLimits = (await application.json<{
          supported: boolean;
          limits: {
            items: Array<{ id: string; label: string; usedPercent?: number; detail?: string }>;
          } | null;
        }>(`/api/workspaces/${workspace.id}/subscription-limits/refresh`, { method: "POST" })).data;
        expect(refreshedWorkspaceLimits.supported).toBe(true);
        const refreshedItems = refreshedWorkspaceLimits.limits?.items;
        if (provider.adapter === "copilot") {
          expect(refreshedItems).toEqual([
            expect.objectContaining({ label: "Premium requests", usedPercent: 35, detail: "130 of 200 requests left" }),
            expect.objectContaining({ label: "Code review", usedPercent: 20, detail: "80 of 100 requests left" }),
          ]);
        } else if (provider.adapter === "codex") {
          expect(refreshedItems).toEqual([
            expect.objectContaining({ label: "5-hour", usedPercent: 35 }),
            expect.objectContaining({ label: "Weekly", usedPercent: 12 }),
          ]);
        } else {
          expect(refreshedItems).toEqual([
            expect.objectContaining({ label: "5-hour", usedPercent: 28 }),
            expect.objectContaining({ label: "Weekly", usedPercent: 9 }),
            expect.objectContaining({ label: "Monthly", usedPercent: 4 }),
          ]);
        }
        const cachedWorkspaceLimits = (await application.json<{
          supported: boolean;
          limits: {
            items: Array<{ id: string; label: string; usedPercent?: number; detail?: string }>;
          } | null;
        }>(`/api/workspaces/${workspace.id}/subscription-limits`)).data;
        expect(cachedWorkspaceLimits).toEqual(refreshedWorkspaceLimits);
      }

      const chat = (await application.json<Chat>("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          name: "Project discussion", workspaceId: workspace.id, useWorktree: false,
          model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        }),
      }, 201)).data;
      const path = `/api/chats/${chat.config.id}`;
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
          message: 'List this project.\nControl request: [{"name":"clanky_list_workspaces","input":{}}]',
        }),
      });
      expect((await idle()).transcript.messages.some((message) =>
        message.role === "assistant" && message.content.includes(workspace.id))).toBe(true);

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
        expect(limitItems).toEqual([
          expect.objectContaining({ label: "5-hour", usedPercent: 35 }),
          expect.objectContaining({ label: "Weekly", usedPercent: 12 }),
        ]);
      } else if (provider.adapter === "claude") {
        expect(limitItems).toEqual([
          expect.objectContaining({ label: "5-hour", usedPercent: 42 }),
          expect.objectContaining({ label: "Weekly", usedPercent: 18 }),
        ]);
      } else {
        expect(limitItems).toEqual([
          expect.objectContaining({ label: "5-hour", usedPercent: 28 }),
          expect.objectContaining({ label: "Weekly", usedPercent: 9 }),
          expect.objectContaining({ label: "Monthly", usedPercent: 4 }),
        ]);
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

      if (provider.adapter === "copilot" || provider.adapter === "claude") {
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
    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");
    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "OpenCode 2.6.7 project", directory: application.runDirectory, executionHost: host.ref,
        workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
        serverSettings: { agent: { adapter: "opencode2", provider: "opencode" } },
      }),
    }, 201)).data;
    const connected = (await application.json<Array<{
      providerID: string; modelID: string; connected: boolean;
    }>>(`/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected);
    if (!connected) throw new Error("opencode2 model unavailable");
    const chat = (await application.json<Chat>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "OpenCode reconnect", workspaceId: workspace.id, useWorktree: false,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
      }),
    }, 201)).data;
    const path = `/api/chats/${chat.config.id}`;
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
    await application.restart({ env: emptyLogEnv });
    const secondPrompt = 'List this project after restart.\nControl request: [{"name":"clanky_list_workspaces","input":{}}]';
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
