import type { E2EApplication } from "./application";

interface Model {
  providerID: string;
  modelID: string;
}

export async function createLocalWorkspace(
  application: E2EApplication,
  { name, description, adapter, provider, allowClankyContext }: {
    name: string;
    description?: string;
    adapter: string;
    provider: string;
    allowClankyContext: boolean;
  },
) {
  const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
    .data.find((entry) => entry.ref["kind"] === "local");
  if (!host) throw new Error("Local execution host unavailable");
  const workspace = (await application.json<{ id: string; description?: string }>("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({
      name,
      ...(description !== undefined ? { description } : {}),
      directory: application.runDirectory, executionHost: host.ref,
      workspaceType: "directory", allowWorktrees: false, allowClankyContext,
      serverSettings: { agent: { adapter, provider } },
    }),
  }, 201)).data;
  const connected = (await application.json<Array<Model & { connected: boolean }>>(
    `/api/models?workspaceId=${workspace.id}`,
  )).data.find((entry) => entry.connected);
  if (!connected) throw new Error(`${adapter} model unavailable for ${name}`);
  return { workspace, connected };
}

export async function createLocalChat(
  application: E2EApplication,
  workspaceId: string,
  { providerID, modelID }: Model,
  name: string,
) {
  const chat = (await application.json<{ config: { id: string; name: string } }>("/api/chats", {
    method: "POST",
    body: JSON.stringify({
      name, workspaceId, useWorktree: false,
      model: { providerID, modelID, variant: "" },
    }),
  }, 201)).data;
  return chat.config;
}
