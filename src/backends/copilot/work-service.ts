/**
 * Controls only tasks registered under an owned native conversation.
 */

import type { CopilotSession } from "@microsoft/copilot-sdk";
import type { HarnessActivityStopResult, HarnessCleanupResult } from "@/shared/harness-control";
import { HarnessError } from "../harness-errors";

export const COPILOT_WORK_RPC_TIMEOUT_MS = 5_000;
const COPILOT_WORK_SETTLE_TIMEOUT_MS = 15_000;

export async function withCopilotWorkTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const remaining = Math.max(1, timeoutMs);
  void operation.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HarnessError("harness_request_failed", message)), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function rpcTimeout(deadline: number): number {
  return Math.min(COPILOT_WORK_RPC_TIMEOUT_MS, Math.max(1, deadline - Date.now()));
}

export async function stopCopilotActivity(
  session: CopilotSession,
  activityId: string,
  deadline = Date.now() + COPILOT_WORK_SETTLE_TIMEOUT_MS,
): Promise<HarnessActivityStopResult> {
  const task = (await withCopilotWorkTimeout(
    session.rpc.tasks.list(),
    rpcTimeout(deadline),
    "Copilot activity lookup timed out.",
  )).tasks.find((entry) => entry.id === activityId);
  if (!task || task.type === "client") {
    throw new HarnessError("harness_activity_not_owned", "This native activity has no verified Clanky control scope.");
  }
  if (["cancelled", "completed", "failed"].includes(task.status)) return { status: "stopped", activityId };
  await withCopilotWorkTimeout(
    session.rpc.tasks.cancel({ id: task.id }),
    rpcTimeout(deadline),
    "Copilot activity cancellation timed out.",
  );
  while (Date.now() < deadline) {
    await withCopilotWorkTimeout(
      session.rpc.tasks.refresh(),
      rpcTimeout(deadline),
      "Copilot activity refresh timed out.",
    );
    const observed = (await withCopilotWorkTimeout(
      session.rpc.tasks.list(),
      rpcTimeout(deadline),
      "Copilot activity lookup timed out.",
    )).tasks.find((entry) => entry.id === activityId);
    if (observed && ["cancelled", "completed", "failed"].includes(observed.status)) {
      return { status: "stopped", activityId };
    }
    if (!observed) return { status: "unknown", activityId };
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await Bun.sleep(Math.min(100, remaining));
  }
  return { status: "stopping", activityId };
}

export async function settleCopilotWork(session: CopilotSession): Promise<HarnessCleanupResult> {
  const deadline = Date.now() + COPILOT_WORK_SETTLE_TIMEOUT_MS;
  const initialProcessing = await withCopilotWorkTimeout(
    session.rpc.metadata.isProcessing(),
    rpcTimeout(deadline),
    "Copilot processing check timed out.",
  );
  if (initialProcessing.processing) {
    await withCopilotWorkTimeout(
      session.abort(),
      rpcTimeout(deadline),
      "Copilot session abort timed out.",
    );
  }
  let activityIds: string[] = [];
  do {
    await withCopilotWorkTimeout(
      session.rpc.tasks.refresh(),
      rpcTimeout(deadline),
      "Copilot task refresh timed out.",
    );
    const listing = await withCopilotWorkTimeout(
      session.rpc.tasks.list(),
      rpcTimeout(deadline),
      "Copilot task listing timed out.",
    );
    const owned = listing.tasks.filter((task) => task.type !== "client" && ["running", "idle"].includes(task.status));
    for (const task of owned) await stopCopilotActivity(session, task.id, deadline);
    await withCopilotWorkTimeout(
      session.rpc.tasks.refresh(),
      rpcTimeout(deadline),
      "Copilot task refresh timed out.",
    );
    const [remaining, processing] = await withCopilotWorkTimeout(
      Promise.all([session.rpc.tasks.list(), session.rpc.metadata.isProcessing()]),
      rpcTimeout(deadline),
      "Copilot settlement check timed out.",
    );
    activityIds = remaining.tasks.filter((task) => task.type !== "client" && ["running", "idle", "orphaned"].includes(task.status)).map((task) => task.id);
    if (processing.processing) activityIds.push(session.sessionId);
    if (activityIds.length === 0) return { status: "settled", observedAt: new Date().toISOString() };
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await Bun.sleep(Math.min(100, remainingMs));
  } while (Date.now() < deadline);
  return { status: "pending", activityIds };
}
