import { expect, test } from "bun:test";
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

interface Chat {
  config: { id: string };
  state: { status: string };
}

interface Snapshot {
  state: Chat["state"];
  transcript: {
    messages: Array<{ role: string; content: string }>;
  };
}

const providers = [
  { adapter: "copilot", provider: "copilot" },
  { adapter: "codex", provider: "codex", install: installExternalCodexProvider },
  { adapter: "opencode2", provider: "opencode", install: installExternalNativeOpenCodeProvider },
  { adapter: "claude", provider: "claude", install: installExternalNativeClaudeProvider },
  { adapter: "grok", provider: "grok", install: installExternalNativeGrokProvider },
] as const;

for (const provider of providers) {
  test.concurrent(`${provider.adapter} users chat with their native provider and read their project`, async () => {
    const application = await E2EApplication.create();
    try {
      if ("install" in provider) await provider.install(application.providerBinDirectory);
      await application.start();
      const { workspace, connected } = await createLocalWorkspace(application, {
        name: "Native project", adapter: provider.adapter, provider: provider.provider, allowClankyContext: false,
      });
      const { id: chatId } = await createLocalChat(application, workspace.id, connected, "Project discussion");
      const path = `/api/chats/${chatId}`;
      await application.json(`${path}/messages`, {
        method: "POST",
        body: JSON.stringify({
          message: 'List this project.\nControl request: [{"name":"clanky_list_workspaces","input":{"cursor":null,"limit":null}}]',
        }),
      });
      const state = await pollUntil(
        async (signal) => (await application.json<Chat>(path, { signal })).data,
        (value) => ["idle", "failed", "stopped"].includes(value.state.status),
        {
          description: `${provider.adapter} native response`,
          timeoutMs: LIFECYCLE_TIMEOUT_MS,
          formatLastObserved: (value) => value.state.status,
        },
      );
      expect(state.state.status).toBe("idle");
      const snapshot = (await application.json<Snapshot>(`${path}/snapshot?full=1`)).data;
      expect(snapshot.transcript.messages.some((message) =>
        message.role === "assistant" && message.content.includes(workspace.id))).toBe(true);
    } catch (error) {
      console.error(await application.diagnostics());
      throw error;
    } finally {
      await application.cleanup();
    }
  });
}
