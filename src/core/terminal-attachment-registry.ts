import { TerminalRuntime } from "./terminal/terminal-runtime";
import { DomainError } from "../domain/domain-error";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { createLogger } from "@pablozaiden/webapp/server";

const log = createLogger("core:terminal-attachment-registry");
const MAX_ACTIVE_TERMINALS = 64;
const runtimes = new Map<string, TerminalRuntime>();
const meshAttachments = new Map<string, { close: () => Promise<void>; ownerId: string; nodeId: string }>();
const blockedSessions = new Set<string>();
let stopping = false;

export function getOrCreateTerminalRuntime(
  sessionId: string,
  create: ConstructorParameters<typeof TerminalRuntime>[1],
): TerminalRuntime {
  assertTerminalAttachmentAvailable(sessionId);
  const existing = runtimes.get(sessionId);
  if (existing) return existing;
  if (runtimes.size >= MAX_ACTIVE_TERMINALS) {
    throw new DomainError("terminal_connection_unavailable", "Too many terminals are running. Close a terminal before opening another.");
  }
  const runtime = new TerminalRuntime(sessionId, create, () => {
    if (runtimes.get(sessionId) === runtime) runtimes.delete(sessionId);
  });
  runtimes.set(sessionId, runtime);
  return runtime;
}

export function registerMeshTerminalAttachment(sessionId: string, nodeId: string, close: () => Promise<void>): () => void {
  assertTerminalAttachmentAvailable(sessionId);
  const entry = { close, ownerId: requireExecutionOwnerUserId(), nodeId };
  meshAttachments.set(sessionId, entry);
  return () => {
    if (meshAttachments.get(sessionId) === entry) meshAttachments.delete(sessionId);
  };
}

function assertTerminalAttachmentAvailable(sessionId: string): void {
  if (stopping || blockedSessions.has(sessionId)) {
    throw new DomainError("terminal_session_closing", "The terminal session is no longer available.");
  }
}

export async function blockAndCloseTerminalAttachment(sessionId: string): Promise<void> {
  blockedSessions.add(sessionId);
  await runtimes.get(sessionId)?.dispose();
  const meshAttachment = meshAttachments.get(sessionId);
  if (meshAttachment) {
    meshAttachments.delete(sessionId);
    // Close the browser socket synchronously; remote Mesh lease release is best-effort and tracked on the connection.
    try {
      void meshAttachment.close().catch((error: unknown) => {
        log.warn("Failed to close Mesh terminal attachment during session cleanup", {
          terminalSessionId: sessionId,
          nodeId: meshAttachment.nodeId,
          error: String(error),
        });
      });
    } catch (error) {
      log.warn("Failed to close Mesh terminal attachment during session cleanup", {
        terminalSessionId: sessionId,
        nodeId: meshAttachment.nodeId,
        error: String(error),
      });
    }
  }
}

export function unblockTerminalAttachment(sessionId: string): void {
  blockedSessions.delete(sessionId);
}

export function isTerminalAttachmentBlocked(sessionId: string): boolean {
  return blockedSessions.has(sessionId);
}

export async function closeAllTerminalRuntimes(): Promise<void> {
  stopping = true;
  await finishCleanup([
    ...[...runtimes.values()].map(async (runtime) => {
      await runtime.dispose();
      await Promise.allSettled([runtime.waitForStartup()]);
    }),
    ...[...meshAttachments.values()].map(({ close }) => close()),
  ]);
}

export async function closeTerminalAttachmentsForMeshWorker(ownerId: string, nodeId: string): Promise<void> {
  await finishCleanup([...meshAttachments.values()]
    .filter((entry) => entry.ownerId === ownerId && entry.nodeId === nodeId)
    .map(({ close }) => close()));
}

async function finishCleanup(tasks: Promise<void>[]): Promise<void> {
  const outcomes = await Promise.allSettled(tasks);
  const failures = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
  if (failures.length > 0) throw new AggregateError(failures, "Terminal shutdown failed.");
}
