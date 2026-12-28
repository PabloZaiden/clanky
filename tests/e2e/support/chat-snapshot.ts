import { expect } from "bun:test";
import type { E2EApplication } from "./application";
import { pollUntil } from "./polling";
import { LIFECYCLE_TIMEOUT_MS } from "./timeouts";

export interface Snapshot {
  state: { status: string; worktree?: { worktreePath?: string } };
  transcript: {
    messages: Array<{ id: string; role: string; content: string }>;
    toolCalls?: Array<{ id: string; name: string; kind: string; summary: string; outputLabel: string }>;
  };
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
