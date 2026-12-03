import { isDomainError } from "../../domain/domain-error";
import { createLogger } from "@pablozaiden/webapp/server";
import { runWithCurrentUser } from "../../context/user-context";
import type { WebSocketData } from "./types";
import {
  createMeshTerminalAttachment,
  createTerminalConnection,
  resolveTerminal,
  type ResolvedTerminal,
} from "../../core/terminal-connection";
import { getOrCreateTerminalRuntime, registerMeshTerminalAttachment } from "../../core/terminal-attachment-registry";
import { TerminalView } from "../../core/terminal/terminal-view";
import { resolveDomainErrorHttpMapping } from "../domain-error-policy";

const log = createLogger("api:websocket");
const SAFE_TERMINAL_ERROR_MESSAGE = "Terminal connection failed";
const MAX_PENDING_OUTPUT_BYTES = 512 * 1_024;

export interface TerminalSocket {
  readonly data: Pick<WebSocketData,
    "terminalSessionId" | "terminalBridge" | "terminalRestore" | "user">;
  send(data: string): void;
  getBufferedAmount?(): number;
  close(code?: number, reason?: string): void;
}

const activeTerminalSockets = new Map<string, TerminalSocket>();
const resolvingTerminalSockets = new WeakSet<TerminalSocket>();

export function closeTerminalBridge(ws: TerminalSocket): void {
  resolvingTerminalSockets.delete(ws);
  const sessionId = ws.data.terminalSessionId;
  if (sessionId && activeTerminalSockets.get(sessionId) === ws) activeTerminalSockets.delete(sessionId);
  ws.data.terminalBridge?.detach();
  ws.data.terminalBridge = undefined;
}

export interface TerminalBridge {
  acknowledge(sequence: number): void;
  sendInput(data: string): void;
  resize(cols: number, rows: number): Promise<void>;
  detach(): void;
}

function closeTerminalSocket(ws: TerminalSocket, code: number, reason: string): void {
  closeTerminalBridge(ws);
  try {
    ws.close(code, reason);
  } catch (error) {
    log.debug("Failed to close terminal socket", { terminalSessionId: ws.data.terminalSessionId, error: String(error) });
  }
}

function sendFrame(ws: TerminalSocket, frame: object): void {
  if (!ws.data.terminalBridge) return;
  if ((ws.getBufferedAmount?.() ?? 0) > MAX_PENDING_OUTPUT_BYTES) {
    closeTerminalSocket(ws, 1013, "Terminal client is too slow");
    return;
  }
  try {
    ws.send(JSON.stringify(frame));
  } catch (error) {
    log.debug("Failed to send terminal frame", { terminalSessionId: ws.data.terminalSessionId, error: String(error) });
    closeTerminalSocket(ws, 1011, "Terminal stream unavailable");
  }
}

function failAttachment(ws: TerminalSocket, error: unknown): void {
  if (!ws.data.terminalBridge) return;
  log.warn("Terminal attachment failed", { terminalSessionId: ws.data.terminalSessionId, error: String(error) });
  try {
    sendFrame(ws, { type: "terminal.error", ...getTerminalErrorPayload(error) });
  } finally {
    closeTerminalSocket(ws, 1011, "Terminal attachment failed");
  }
}

async function attachMeshTerminal(ws: TerminalSocket, resolved: ResolvedTerminal, nodeId: string, isCurrent: () => boolean) {
  const { connection, acknowledge } = await createMeshTerminalAttachment(resolved, {
    restore: ws.data.terminalRestore === true,
    onRestore: (frame) => sendFrame(ws, frame),
    onDisconnect: () => closeTerminalSocket(ws, 1000, "Mesh terminal detached"),
    callbacks: {
      onOutput: (data) => sendFrame(ws, { type: "terminal.output", data }),
      onClipboardCopy: (text) => sendFrame(ws, { type: "terminal.clipboard", text }),
      onError: (error) => failAttachment(ws, error),
      onExit: (code, signal) => {
        sendFrame(ws, { type: "terminal.closed", code, signal });
        closeTerminalSocket(ws, 1000, "Mesh terminal exited");
      },
    },
  });
  if (!isCurrent()) return;
  let detached: Promise<void> | undefined;
  const close = () => detached ??= connection.dispose();
  const release = registerMeshTerminalAttachment(resolved.session.config.id, nodeId, () => {
    closeTerminalSocket(ws, 1000, "Mesh terminal detached");
    return close();
  });
  let ready = false;
  ws.data.terminalBridge = {
    acknowledge,
    sendInput: (data) => { if (ready) connection.sendInput(data); },
    resize: async (cols, rows) => { if (ready) await connection.resize(cols, rows); },
    detach: () => {
      release();
      void close().catch((error: unknown) => log.warn("Mesh terminal detach failed", {
        terminalSessionId: resolved.session.config.id, error: String(error),
      }));
    },
  };
  void connection.connect().then((result) => {
    ready = true;
    sendFrame(ws, {
      type: "terminal.connected", terminalSessionId: resolved.session.config.id,
      transport: "mesh", runtimeConnectionMode: result.runtimeConnectionMode, notice: result.notice ?? null,
    });
  }).catch((error: unknown) => failAttachment(ws, error));
}

export async function startTerminalBridge(ws: TerminalSocket): Promise<void> {
  const terminalSessionId = ws.data.terminalSessionId;
  if (!terminalSessionId || ws.data.terminalBridge || resolvingTerminalSockets.has(ws)) return;
  if (!ws.data.user) {
    sendTerminalAuthError(ws, "Authenticated user context is required for terminal connections");
    return;
  }

  resolvingTerminalSockets.add(ws);
  const isCurrent = () => activeTerminalSockets.get(terminalSessionId) === ws;
  try {
    await runWithCurrentUser(ws.data.user, async () => {
      const resolved = await resolveTerminal(terminalSessionId);
      if (!resolvingTerminalSockets.has(ws)) return;
      const previous = activeTerminalSockets.get(terminalSessionId);
      activeTerminalSockets.set(terminalSessionId, ws);
      if (previous && previous !== ws) {
        closeTerminalBridge(previous);
        try {
          previous.close(1000, "Terminal reattached");
        } catch (error) {
          log.debug("Failed to close a superseded terminal socket", { terminalSessionId, error: String(error) });
        }
      }
      const host = resolved.executionHostBinding.host;
      if (host.kind === "mesh") {
        await attachMeshTerminal(ws, resolved, host.nodeId, isCurrent);
        return;
      }
      const runtime = getOrCreateTerminalRuntime(terminalSessionId, (callbacks) => createTerminalConnection(resolved, callbacks));
      const view = new TerminalView(runtime, {
        send: (frame) => {
          if (frame.type === "terminal.ready") {
            sendFrame(ws, {
              type: "terminal.connected", terminalSessionId, transport: "local",
              runtimeConnectionMode: frame.runtimeConnectionMode, notice: frame.notice ?? null,
            });
          } else if (frame.type === "terminal.exit") {
            sendFrame(ws, { ...frame, type: "terminal.closed" });
          } else {
            sendFrame(ws, frame);
          }
        },
        fail: (error) => failAttachment(ws, error),
        close: () => closeTerminalSocket(ws, 1000, "Terminal runtime stopped"),
      });
      ws.data.terminalBridge = view;
      void view.attach(ws.data.terminalRestore === true).catch((error: unknown) => failAttachment(ws, error));
    });
  } catch (error) {
    if (!isCurrent() && !resolvingTerminalSockets.has(ws)) return;
    const payload = getTerminalErrorPayload(error);
    log.error("Failed to connect workspace terminal", {
      terminalSessionId,
      error: String(error),
    });
    try {
      ws.send(JSON.stringify({ type: "terminal.error", ...payload }));
    } finally {
      closeTerminalBridge(ws);
      ws.close(1011, "Terminal connection failed");
    }
  } finally {
    resolvingTerminalSockets.delete(ws);
  }
}

export interface TerminalErrorPayload {
  code?: string;
  message: string;
}

export function getTerminalErrorPayload(
  error: unknown,
  fallbackMessage = SAFE_TERMINAL_ERROR_MESSAGE,
): TerminalErrorPayload {
  if (isDomainError(error)) {
    const mapping = resolveDomainErrorHttpMapping(error, {
      policy: "transport",
      fallback: { message: fallbackMessage },
    });
    if (!mapping) {
      return { message: fallbackMessage };
    }
    return {
      code: error.code,
      message: mapping.message ?? fallbackMessage,
    };
  }

  return { message: fallbackMessage };
}

export function sendTerminalAuthError(
  ws: TerminalSocket,
  message: string,
  code?: string,
): void {
  try {
    ws.send(JSON.stringify({
      type: "terminal.error",
      ...(code ? { code } : {}),
      message,
    }));
  } catch (sendError) {
    log.trace("Failed to send terminal auth error", { error: String(sendError) });
  }

  try {
    ws.close(1008, message);
  } catch (closeError) {
    log.trace("Failed to close terminal websocket after auth error", {
      error: String(closeError),
    });
  }
}
