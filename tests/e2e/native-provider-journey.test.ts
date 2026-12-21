import { expect, test } from "bun:test";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { pollUntil } from "./support/polling";
import {
  installExternalCodexProvider,
  installExternalNativeCopilotProvider,
  installExternalNativeOpenCodeProvider,
  installExternalNativeClaudeProvider,
} from "./support/provider";
import { BACKGROUND_DELEGATED } from "./providers/background-work";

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
  transcript: { messages: Array<{ role: string; content: string }> };
}

const providers = [
  { adapter: "copilot", provider: "copilot", install: installExternalNativeCopilotProvider },
  { adapter: "codex", provider: "codex", install: installExternalCodexProvider },
  { adapter: "opencode2", provider: "opencode", install: installExternalNativeOpenCodeProvider },
  { adapter: "claude", provider: "claude", install: installExternalNativeClaudeProvider },
] as const;

for (const provider of providers) {
  test(`${provider.adapter} users chat with their native provider and read their project`, async () => {
    const application = await E2EApplication.create();
    const receivedNotifications: Array<{ contentType: string | null; body: unknown }> = [];
    const receiver = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        receivedNotifications.push({ contentType: request.headers.get("content-type"), body: await request.json() });
        return new Response(null, { status: 204 });
      },
    });
    try {
      await provider.install(application.providerBinDirectory);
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
      const readChat = async () => (await application.json<Chat>(`/api/chats/${chat.config.id}`)).data;
      const idle = async () => {
        const state = await pollUntil(readChat,
          (value) => ["idle", "failed", "stopped"].includes(value.state.status),
          { description: `${provider.adapter} native response`, timeoutMs: 10_000, formatLastObserved: JSON.stringify });
        expect(state.state.status).toBe("idle");
        return (await application.json<Snapshot>(`/api/chats/${chat.config.id}/snapshot?full=1`)).data;
      };
      await application.json(`/api/chats/${chat.config.id}/messages`, {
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
        { description: `${provider.adapter} subscription limits`, timeoutMs: 10_000, formatLastObserved: JSON.stringify },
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
      const releasePath = join(application.runDirectory, `${provider.adapter}-continuation-release.txt`);
      const notificationPayload = {
        title: `${provider.adapter} build finished`,
        shortDescription: "Background monitor completed.",
        markdownContent: "Pipeline **10701150** succeeded.",
      };
      await application.json(`/api/chats/${chat.config.id}/messages`, {
        method: "POST",
        body: JSON.stringify({
          message: [
            `Monitor the background task. [background-result:${resultPath}] [continuation-release:${releasePath}]`,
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
          { description: "codex subscription limit reset/decrease", timeoutMs: 10_000, formatLastObserved: JSON.stringify },
        );
        expect(resetChat.state.usage!.subscriptionLimits!.items).toEqual([
          expect.objectContaining({ label: "5-hour", usedPercent: 5 }),
          expect.objectContaining({ label: "Weekly", usedPercent: 12 }),
        ]);
      }
      await Bun.write(resultPath, "Pipeline 10701150 succeeded.");
      await Bun.write(releasePath, "release");
      const continuationSnapshot = await pollUntil(
        async () => {
          const current = await readChat();
          const snapshot = (await application.json<Snapshot>(`/api/chats/${chat.config.id}/snapshot?full=1`)).data;
          return { status: current.state.status, snapshot };
        },
        (observed) => observed.status === "idle" && observed.snapshot.transcript.messages.some((message) =>
          message.role === "assistant" && message.content.includes("Background control results: ")),
        { description: `${provider.adapter} background continuation control tools`, timeoutMs: 10_000, formatLastObserved: JSON.stringify },
      );
      const reportMessage = continuationSnapshot.snapshot.transcript.messages.find((message) =>
        message.role === "assistant" && message.content.includes("Background control results: "))!;
      const controlResults = JSON.parse(reportMessage.content.split("Background control results: ")[1]!) as Array<Record<string, unknown>>;
      expect(controlResults[0]).toMatchObject({ ok: true, completion: "completed", status: "accepted" });
      expect(controlResults[1]).toMatchObject({
        ok: false,
        error: expect.objectContaining({ code: "control_client_unavailable" }),
      });
      expect(receivedNotifications).toEqual([{ contentType: "application/json", body: notificationPayload }]);

      if (provider.adapter === "copilot" || provider.adapter === "claude") {
        const identifier = "project-cli-token";
        await application.json(`/api/chats/${chat.config.id}/messages`, {
          method: "POST", body: JSON.stringify({
            message: `Secret request: ${JSON.stringify({
              identifier, label: "CLI token", reason: "Authenticate the project CLI.",
            })}`,
          }),
        });
        const waiting = await pollUntil(readChat,
          (value) => value.state.harness?.questions?.some((question) =>
            question.status === "pending" && question.secretIdentifier === identifier) === true,
          { description: "private CLI input request", timeoutMs: 10_000, formatLastObserved: JSON.stringify });
        const question = waiting.state.harness!.questions!.find((entry) =>
          entry.status === "pending" && entry.secretIdentifier === identifier)!;
        const secret = `sanity-private-${crypto.randomUUID()}`;
        await application.json(`/api/chats/${chat.config.id}/secrets/${question.requestId}`, {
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
