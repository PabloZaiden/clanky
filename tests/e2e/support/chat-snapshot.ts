import { expect } from "bun:test";
import type { E2EApplication } from "./application";
import { pollUntil } from "./polling";
import { LIFECYCLE_TIMEOUT_MS } from "./timeouts";

export interface Snapshot {
  state: { status: string; worktree?: { worktreePath?: string } };
  transcript: { messages: Array<{ id: string; role: string; content: string }> };
}

export async function waitForIdleSnapshot(
  application: E2EApplication,
  chatId: string,
  description: string,
): Promise<Snapshot> {
  const chatPath = `/api/chats/${encodeURIComponent(chatId)}`;
  const chat = await pollUntil(
    async (signal) => (await application.json<{ state: Snapshot["state"] }>(chatPath, { signal })).data,
    (value) => ["idle", "failed", "stopped"].includes(value.state.status),
    {
      description,
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
      formatLastObserved: (value) => JSON.stringify(value.state),
    },
  );
  expect(chat.state.status, JSON.stringify(chat.state)).toBe("idle");
  return (await application.json<Snapshot>(`${chatPath}/snapshot?full=1`)).data;
}

export async function runAutomationPrompt(
  application: E2EApplication,
  workspaceId: string,
  model: { providerID: string; modelID: string; variant: string },
  name: string,
  prompt: string,
): Promise<Snapshot> {
  const automation = (await application.json<{ config: { id: string } }>("/api/automations", {
    method: "POST",
    body: JSON.stringify({
      name,
      workspaceId,
      prompt,
      model,
      useWorktree: false,
      enabled: false,
      schedule: { startAtLocal: "2025-01-01T00:00", timezone: "UTC", interval: { value: 1, unit: "days" } },
    }),
  }, 201)).data;
  const run = (await application.json<{ id: string }>(
    `/api/automations/${encodeURIComponent(automation.config.id)}/run`,
    { method: "POST" },
    202,
  )).data;
  const completed = await pollUntil(
    async (signal) => (await application.json<{ status: string; chatId?: string; error?: string }>(
      `/api/automation-runs/${encodeURIComponent(run.id)}`,
      { signal },
    )).data,
    (value) => ["completed", "failed"].includes(value.status),
    {
      description: `automation "${name}" completion`,
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
      formatLastObserved: (value) => JSON.stringify(value),
    },
  );
  expect(completed.status, JSON.stringify(completed)).toBe("completed");
  expect(completed.chatId).toBeTruthy();
  return await waitForIdleSnapshot(application, completed.chatId!, `automation "${name}" snapshot`);
}
