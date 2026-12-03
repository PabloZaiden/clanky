/**
 * Resource-owning Mesh peer gateway for interactive terminal sessions.
 */

import { randomBytes } from "node:crypto";
import { createLogger } from "@pablozaiden/webapp/server";
import type {
  MeshTerminalClientFrame,
  MeshTerminalServerFrame,
  MeshTerminalSessionRequest,
  MeshTerminalStopRequest,
} from "@/contracts/schemas/mesh-terminal";
import { MeshTerminalClientFrameSchema } from "@/contracts/schemas/mesh-terminal";
import {
  MESH_RETAINED_TERMINAL_CAPABILITY,
  MESH_RETAINED_TERMINAL_REQUEST_TTL_MS,
  MESH_TERMINAL_LEASE_CHECK_INTERVAL_MS,
  MESH_TERMINAL_MAX_CLIPBOARD_BYTES,
  MESH_TERMINAL_MAX_FRAME_BYTES,
  MESH_TERMINAL_MAX_HANDSHAKE_BYTES,
  MESH_TERMINAL_MAX_OUTPUT_BYTES,
  MESH_TERMINAL_SESSION_TTL_MS,
  type MeshTerminalProtocolVersion,
} from "@/shared/mesh-terminal";
import { getControllerGrant } from "../persistence/mesh";
import {
  ensureLocalMeshNodeIdentity,
  requireLocalMeshExecutionCapability,
  verifyMeshPayloadSignature,
} from "../persistence/mesh-node-identity";
import { requireTrustedSignedController } from "./mesh-peer-auth";
import { buildMeshTerminalSessionSigningPayload, buildMeshTerminalStopSigningPayload } from "./mesh-terminal-protocol";
import {
  resolveMeshExecutionPath,
  resolveTrustedExecutionRoot,
} from "./mesh-execution-gateway";
import {
  executionPathStyleForPlatform,
  isAbsoluteExecutionPath,
} from "./execution-path";
import { getMeshWorkerDirectory } from "./mesh-runtime";
import { CommandExecutorImpl } from "./remote-command-executor";
import { DomainError, isDomainError } from "../domain/domain-error";
import { parseManagedContextEnvironment } from "./managed-context-environment";
import { LocalTerminalConnection } from "./terminal";
import type { InteractiveTerminalCallbacks, InteractiveTerminalConnection } from "./terminal";
import { TerminalRuntime } from "./terminal/terminal-runtime";
import { TerminalView } from "./terminal/terminal-view";
import { meshInboundResourceRegistry } from "./mesh-inbound-resource-registry";
import { countMeshProtocolSessions } from "./mesh-protocol-version";

const MAX_TERMINAL_SESSIONS = 64;
const MAX_USED_NONCES = 512;
const CLEANUP_RETRY_MIN_MS = 1_000;
const CLEANUP_RETRY_MAX_MS = 30_000;
const MAX_CLEANUP_RETRY_ATTEMPTS = 5;
const log = createLogger("core:mesh-terminal-gateway");

export interface MeshTerminalSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  getBufferedAmount?(): number;
}

type RetainedTerminalRequest = Extract<MeshTerminalSessionRequest, { intent: string }>;
type RetainedTerminalContext = Pick<RetainedTerminalRequest,
  "callerNodeId" | "workspaceId" | "executionRoot" | "directory" | "remoteSessionName">;

interface MeshTerminalLease {
  sessionId: string;
  sessionToken: string;
  callerNodeId: string;
  expiresAt: number;
  request: MeshTerminalSessionRequest;
  environment?: Record<string, string>;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

interface MeshTerminalRelay {
  socket: MeshTerminalSocket;
  connection: Pick<InteractiveTerminalConnection, "sendInput" | "resize" | "dispose">;
  view?: TerminalView;
  validationTimer: ReturnType<typeof setInterval>;
  cleanupRetryTimer?: ReturnType<typeof setTimeout>;
  cleanupRetryAttempts?: number;
}

interface UsedMeshTerminalNonce {
  expiresAt: number;
  reserved: boolean;
}

interface MeshTerminalCloseState {
  promise: Promise<void>;
  closeSocket: boolean;
  closeCode: number;
  closeReason: string;
}

export interface MeshTerminalSessionResponse {
  protocolVersion: MeshTerminalProtocolVersion;
  capability: MeshTerminalSessionRequest["capability"];
  sessionId: string;
  sessionToken: string;
  expiresAt: string;
}

export function splitUtf8(value: string, maximumBytes: number): string[] {
  if (Buffer.byteLength(value, "utf8") <= maximumBytes) {
    return [value];
  }
  const chunks: string[] = [];
  let currentChunk = "";
  let currentBytes = 0;
  for (const codePoint of value) {
    const codePointBytes = Buffer.byteLength(codePoint, "utf8");
    if (currentChunk && currentBytes + codePointBytes > maximumBytes) {
      chunks.push(currentChunk);
      currentChunk = "";
      currentBytes = 0;
    }
    currentChunk += codePoint;
    currentBytes += codePointBytes;
  }
  if (currentChunk) {
    chunks.push(currentChunk);
  }
  return chunks;
}

export class MeshTerminalGateway {
  getProtocolSessionCounts() {
    return countMeshProtocolSessions(this.leases.values(), (lease) => ({
      protocolVersion: lease.request.protocolVersion,
      expiresAt: this.relays.has(lease.sessionId) ? Number.POSITIVE_INFINITY : lease.expiresAt,
    }));
  }

  private readonly leases = new Map<string, MeshTerminalLease>();
  private readonly relays = new Map<string, MeshTerminalRelay>();
  private readonly opening = new Map<string, Promise<void>>();
  private readonly openingSockets = new Map<string, MeshTerminalSocket>();
  private readonly closing = new Set<string>();
  private readonly closePromises = new Map<string, MeshTerminalCloseState>();
  private readonly usedNonces = new Map<string, UsedMeshTerminalNonce>();
  private readonly runtimes = new Map<string, { context: RetainedTerminalContext; runtime: TerminalRuntime }>();
  private readonly stoppingRuntimes = new Set<string>();
  private readonly stoppedRuntimes = new Map<string, number>();

  async createSession(request: MeshTerminalSessionRequest): Promise<MeshTerminalSessionResponse> {
    this.pruneExpired();
    await requireLocalMeshExecutionCapability("interactiveTerminal");
    if (Buffer.byteLength(JSON.stringify(request), "utf8") > MESH_TERMINAL_MAX_HANDSHAKE_BYTES) {
      throw new DomainError("mesh_terminal_handshake_too_large", "The Mesh terminal handshake exceeds the size limit.");
    }
    return await this.withSignedRequest(request, async (expiresAtRequest) => {
      const pathStyle = executionPathStyleForPlatform(process.platform);
      if (!pathStyle) {
        throw new DomainError(
          "mesh_execution_path_invalid",
          "The worker operating system does not provide supported path semantics.",
        );
      }
      const trustedRoot = await resolveTrustedExecutionRoot(getMeshWorkerDirectory(), request.executionRoot, pathStyle);
      const directory = resolveMeshExecutionPath(trustedRoot, request.directory);
      request = { ...request, executionRoot: trustedRoot.executionRoot, directory };
      if (request.capability === MESH_RETAINED_TERMINAL_CAPABILITY) this.findRetainedRuntime(request);
      if (this.leases.size >= MAX_TERMINAL_SESSIONS) {
        throw new DomainError("mesh_terminal_capacity", "Too many terminal stream admissions on the worker.");
      }
      const environment = parseManagedContextEnvironment(request.environment, "mesh_terminal_environment_invalid");
      const expiresAt = Math.min(expiresAtRequest, Date.now() + MESH_TERMINAL_SESSION_TTL_MS);
      const sessionId = crypto.randomUUID();
      const lease: MeshTerminalLease = {
        sessionId,
        sessionToken: randomBytes(32).toString("base64url"),
        callerNodeId: request.callerNodeId,
        expiresAt,
        request,
        environment,
      };
      const expiryTimer = setTimeout(() => {
        this.closeInBackground(sessionId, true, 1000, "Mesh terminal session expired");
      }, Math.max(1, expiresAt - Date.now()));
      expiryTimer.unref?.();
      lease.expiryTimer = expiryTimer;
      this.leases.set(sessionId, lease);
      return {
        protocolVersion: request.protocolVersion,
        capability: request.capability,
        sessionId,
        sessionToken: lease.sessionToken,
        expiresAt: new Date(expiresAt).toISOString(),
      };
    });
  }

  async stopRuntime(request: MeshTerminalStopRequest): Promise<void> {
    this.pruneExpired();
    await requireLocalMeshExecutionCapability("interactiveTerminal");
    await this.withSignedRequest(request, (expiresAt) => this.stopRetainedRuntime(request, expiresAt));
  }

  private async withSignedRequest<T>(
    request: MeshTerminalSessionRequest | MeshTerminalStopRequest,
    operation: (expiresAt: number) => Promise<T>,
  ): Promise<T> {
    const expiresAtRequest = new Date(request.expiresAt).getTime();
    if (!Number.isFinite(expiresAtRequest) || expiresAtRequest <= Date.now()) {
      throw new DomainError("mesh_terminal_session_expired", "The Mesh terminal session request has expired.");
    }
    const retained = request.capability === MESH_RETAINED_TERMINAL_CAPABILITY;
    const ttl = retained ? 2 * MESH_RETAINED_TERMINAL_REQUEST_TTL_MS : MESH_TERMINAL_SESSION_TTL_MS;
    if (expiresAtRequest > Date.now() + ttl) {
      throw new DomainError("mesh_terminal_session_expiry_invalid", "The Mesh terminal session expiry is too far in the future.");
    }
    const nonceKey = JSON.stringify([request.callerNodeId, request.nonce]);
    if (this.usedNonces.has(nonceKey)) {
      throw new DomainError("mesh_terminal_replay", "The Mesh terminal session nonce has already been used.");
    }
    if (this.usedNonces.size >= MAX_USED_NONCES) {
      throw new DomainError("mesh_terminal_capacity", "The Mesh terminal nonce capacity has been reached.");
    }
    const nonceReservation: UsedMeshTerminalNonce = {
      expiresAt: expiresAtRequest,
      reserved: true,
    };
    this.usedNonces.set(nonceKey, nonceReservation);
    let trusted = false;
    try {
      const { signature, ...unsigned } = request;
      if (!verifyMeshPayloadSignature(
        "intent" in unsigned && unsigned.intent === "stop"
          ? buildMeshTerminalStopSigningPayload(unsigned)
          : buildMeshTerminalSessionSigningPayload(unsigned),
        signature,
        request.callerPublicKey,
      )) {
        throw new DomainError("mesh_peer_signature_invalid", "The Mesh terminal session signature is invalid.");
      }
      await this.assertTrustedCaller(request);
      trusted = true;
      return await operation(expiresAtRequest);
    } finally {
      if (trusted) nonceReservation.reserved = false;
      else this.usedNonces.delete(nonceKey);
    }
  }

  private runtimeKey(request: Pick<MeshTerminalSessionRequest, "callerNodeId" | "terminalSessionId">): string {
    return JSON.stringify([request.callerNodeId, request.terminalSessionId]);
  }

  private findRetainedRuntime(request: RetainedTerminalRequest): TerminalRuntime | undefined {
    const key = this.runtimeKey(request);
    if (this.stoppingRuntimes.has(key) || this.stoppedRuntimes.has(key)) {
      throw new DomainError("terminal_session_closing", "The terminal session is no longer available.");
    }
    const entry = this.runtimes.get(key);
    if (entry && (
      entry.context.workspaceId !== request.workspaceId
      || entry.context.executionRoot !== request.executionRoot
      || entry.context.directory !== request.directory
      || entry.context.remoteSessionName !== request.remoteSessionName
    )) {
      throw new DomainError("mesh_terminal_context_changed", "The retained terminal does not match the requested execution context.");
    }
    if (!entry && request.intent === "attach") {
      throw new DomainError("mesh_terminal_runtime_not_found", "There is no running terminal to reattach on the worker.");
    }
    if (!entry && this.runtimes.size >= MAX_TERMINAL_SESSIONS) {
      throw new DomainError("mesh_terminal_capacity", "Too many terminals are running on the worker.");
    }
    return entry?.runtime;
  }

  private async stopRetainedRuntime(request: MeshTerminalStopRequest, expiresAt: number): Promise<void> {
    const key = this.runtimeKey(request);
    if (this.stoppingRuntimes.has(key)) {
      throw new DomainError("terminal_session_closing", "The terminal session is already stopping.");
    }
    this.stoppingRuntimes.add(key);
    // Prevent an already dispatched start request from reopening a deleted terminal.
    this.stoppedRuntimes.set(key, expiresAt);
    try {
      const tasks = [...this.leases.values()]
        .filter((lease) => this.runtimeKey(lease.request) === key)
        .map((lease) => this.close(lease.sessionId, true, 1000, "Mesh terminal stopped"));
      const runtime = this.runtimes.get(key)?.runtime;
      if (runtime) tasks.push(this.disposeRuntime(runtime));
      await this.finishCleanup(tasks);
    } finally {
      this.stoppingRuntimes.delete(key);
    }
  }

  private async disposeRuntime(runtime: TerminalRuntime): Promise<void> {
    await runtime.dispose();
    await Promise.allSettled([runtime.waitForStartup()]);
  }

  private async finishCleanup(tasks: Promise<void>[]): Promise<void> {
    const outcomes = await Promise.allSettled(tasks);
    const errors = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Failed to clean up Mesh terminals.");
  }

  async authorize(sessionId: string, sessionToken: string): Promise<MeshTerminalProtocolVersion> {
    return (await this.requireValidatedLease(sessionId, sessionToken)).request.protocolVersion;
  }

  getSessionProtocolVersion(sessionId: string, sessionToken: string): MeshTerminalProtocolVersion | undefined {
    const lease = this.leases.get(sessionId);
    if (lease && lease.sessionToken !== sessionToken) {
      throw new DomainError("mesh_terminal_session_invalid", "The Mesh terminal session is invalid.");
    }
    return lease?.request.protocolVersion;
  }

  async releaseSession(
    sessionId: string,
    sessionToken: string,
  ): Promise<void> {
    if (this.getSessionProtocolVersion(sessionId, sessionToken) === undefined) {
      await this.closePromises.get(sessionId)?.promise;
      return;
    }
    await this.close(sessionId, true, 1000, "Mesh terminal session released");
  }

  async open(
    socket: MeshTerminalSocket,
    sessionId: string,
    sessionToken: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.relays.has(sessionId) || this.opening.has(sessionId)) {
      throw new DomainError("mesh_terminal_session_in_use", "The Mesh terminal session is already connected.");
    }
    this.openingSockets.set(sessionId, socket);
    const pending = Promise.resolve().then(
      async () => await this.openInternal(socket, sessionId, sessionToken),
    );
    this.opening.set(sessionId, pending);
    const abortHandler = (): void => {
      this.closeInBackground(
        sessionId,
        false,
        1000,
        "Mesh terminal opening aborted",
        socket,
      );
    };
    if (signal?.aborted) {
      abortHandler();
    } else {
      signal?.addEventListener("abort", abortHandler, { once: true });
    }
    try {
      await pending;
    } finally {
      signal?.removeEventListener("abort", abortHandler);
      if (this.opening.get(sessionId) === pending) {
        this.opening.delete(sessionId);
      }
      if (this.openingSockets.get(sessionId) === socket) {
        this.openingSockets.delete(sessionId);
      }
    }
  }

  private async openInternal(
    socket: MeshTerminalSocket,
    sessionId: string,
    sessionToken: string,
  ): Promise<void> {
    const lease = await this.requireValidatedLease(sessionId, sessionToken);
    if (this.relays.has(sessionId)) {
      throw new DomainError("mesh_terminal_session_in_use", "The Mesh terminal session is already connected.");
    }
    const pathStyle = executionPathStyleForPlatform(process.platform);
    if (
      !pathStyle
      || !isAbsoluteExecutionPath(lease.request.directory, pathStyle)
    ) {
      throw new DomainError(
        "mesh_execution_path_invalid",
        "The validated Mesh terminal directory must be an absolute host path.",
      );
    }
    if (this.closing.has(sessionId)) return;
    if (lease.request.capability === MESH_RETAINED_TERMINAL_CAPABILITY) {
      this.openRetained(socket, lease, lease.request);
      return;
    }
    const connection = this.createLocalConnection(lease, {
      onOutput: (chunk) => {
        for (const boundedChunk of splitUtf8(chunk, MESH_TERMINAL_MAX_OUTPUT_BYTES)) {
          this.sendFrame(sessionId, { type: "terminal.output", data: boundedChunk }, socket);
        }
      },
      onClipboardCopy: (text) => this.sendFrame(sessionId, { type: "terminal.clipboard", text }, socket),
      onError: (error) => {
        const payload = isDomainError(error)
          ? { code: error.code, message: error.message }
          : { message: "The terminal process failed." };
        this.sendFrame(sessionId, { type: "terminal.error", ...payload }, socket);
      },
      onExit: (code, signal) => {
        this.sendFrame(sessionId, { type: "terminal.exit", code, signal }, socket);
        if (this.relays.get(sessionId)?.socket === socket) {
          this.closeInBackground(sessionId, true, 1000, "Terminal process exited", socket);
        }
      },
    });
    this.setRelay(lease, sessionToken, { socket, connection });
    try {
      const result = await connection.connect();
      if (this.closing.has(sessionId) || !this.relays.has(sessionId)) {
        await this.cleanup(sessionId);
        return;
      }
      this.sendFrame(sessionId, { type: "terminal.ready", ...result });
    } catch (error) {
      if (isDomainError(error)) {
        this.sendFrame(sessionId, { type: "terminal.error", code: error.code, message: error.message }, socket);
      }
      await this.cleanup(sessionId, socket);
      throw error;
    }
  }

  private openRetained(
    socket: MeshTerminalSocket,
    lease: MeshTerminalLease,
    request: RetainedTerminalRequest,
  ): void {
    const key = this.runtimeKey(request);
    const { sessionId } = lease;
    let runtime: TerminalRuntime | undefined;
    try {
      runtime = this.findRetainedRuntime(request);
    } catch (error) {
      if (request.intent !== "start" || !isDomainError(error)) throw error;
      socket.send(JSON.stringify({
        type: "terminal.error", code: error.code, message: error.message, launchRejected: true,
      } satisfies MeshTerminalServerFrame));
      this.closeInBackground(sessionId, true, 1011, "Mesh terminal launch rejected", socket);
      return;
    }
    let launchedRuntime: TerminalRuntime | undefined;
    if (!runtime) {
      const created = new TerminalRuntime(request.terminalSessionId,
        async (callbacks) => this.createLocalConnection(lease, callbacks),
        () => {
          if (this.runtimes.get(key)?.runtime === created) this.runtimes.delete(key);
        });
      const { callerNodeId, workspaceId, executionRoot, directory, remoteSessionName } = request;
      this.runtimes.set(key, {
        context: { callerNodeId, workspaceId, executionRoot, directory, remoteSessionName },
        runtime: created,
      });
      runtime = created;
      launchedRuntime = created;
    }
    const view = new TerminalView(runtime, {
      send: (frame) => this.sendFrame(sessionId, frame, socket),
      fail: (error) => {
        log.warn("Mesh terminal view failed", { sessionId, error: String(error) });
        const payload = isDomainError(error)
          ? { code: error.code, message: error.message }
          : { message: "The terminal view failed." };
        this.sendFrame(sessionId, { type: "terminal.error", ...payload }, socket);
        this.closeInBackground(sessionId, true, 1011, "Mesh terminal view failed", socket);
      },
      close: () => this.closeInBackground(sessionId, true, 1000, "Mesh terminal view ended", socket),
    });
    this.setRelay(lease, lease.sessionToken, {
      socket, view, connection: {
        sendInput: (data) => view.sendInput(data),
        resize: (cols, rows) => view.resize(cols, rows),
        dispose: async () => { view.detach(); },
      },
    });
    void view.attach(request.restore).catch((error: unknown) => {
      if (!this.relays.has(sessionId) || this.closePromises.has(sessionId)) return;
      log.warn("Could not attach the Mesh terminal view", { sessionId, error: String(error) });
      const payload = isDomainError(error) ? { code: error.code, message: error.message } : { message: "The terminal view failed." };
      this.sendFrame(sessionId, {
        type: "terminal.error", ...payload,
        ...(launchedRuntime?.startupFailed ? { launchRejected: true } : {}),
      }, socket);
      this.closeInBackground(sessionId, true, 1011, "Mesh terminal view failed", socket);
    });
  }

  private createLocalConnection(lease: MeshTerminalLease, callbacks: InteractiveTerminalCallbacks): LocalTerminalConnection {
    const { request } = lease;
    return new LocalTerminalConnection({
      sessionId: request.terminalSessionId,
      remoteSessionName: request.remoteSessionName,
      directory: request.directory,
      connectionMode: request.connectionMode,
      useTmux: request.useTmux,
      allowPersistentSessionCreate: request.allowPersistentSessionCreate,
      executor: new CommandExecutorImpl({ directory: request.executionRoot }),
      environment: lease.environment,
      callbacks,
    });
  }

  private setRelay(
    lease: MeshTerminalLease,
    sessionToken: string,
    relay: Omit<MeshTerminalRelay, "validationTimer">,
  ): void {
    const { sessionId } = lease;
    const validationTimer = setInterval(() => {
      void this.requireValidatedLease(sessionId, sessionToken, true).catch(() => {
        this.closeInBackground(
          sessionId,
          true,
          1008,
          "Mesh terminal authority changed",
        );
      });
    }, MESH_TERMINAL_LEASE_CHECK_INTERVAL_MS);
    validationTimer.unref?.();
    this.relays.set(sessionId, { ...relay, validationTimer });
    // The ticket bounds admission. The admitted socket remains subject to grant validation.
    clearTimeout(lease.expiryTimer);
    lease.expiryTimer = undefined;
  }

  async message(
    sessionId: string,
    sessionToken: string,
    value: string | Buffer,
    socket?: MeshTerminalSocket,
  ): Promise<void> {
    this.assertSocketOwner(sessionId, socket);
    const opening = this.opening.get(sessionId);
    if (opening) {
      await opening;
    }
    this.assertSocketOwner(sessionId, socket);
    await this.requireValidatedLease(sessionId, sessionToken, true);
    this.assertSocketOwner(sessionId, socket);
    const relay = this.relays.get(sessionId);
    if (!relay) {
      throw new DomainError("mesh_terminal_connection_unavailable", "The Mesh terminal connection is unavailable.");
    }
    const text = typeof value === "string" ? value : value.toString("utf8");
    if (Buffer.byteLength(text, "utf8") > MESH_TERMINAL_MAX_FRAME_BYTES) {
      throw new DomainError("mesh_terminal_frame_too_large", "The Mesh terminal frame exceeds the size limit.");
    }
    let frame: MeshTerminalClientFrame;
    try {
      frame = MeshTerminalClientFrameSchema.parse(JSON.parse(text) as unknown);
    } catch (error) {
      throw new DomainError("mesh_terminal_frame_invalid", "The Mesh terminal frame is invalid.", {
        cause: error,
      });
    }
    switch (frame.type) {
      case "terminal.input":
        relay.connection.sendInput(frame.data);
        return;
      case "terminal.resize":
        await relay.connection.resize(frame.cols, frame.rows);
        return;
      case "terminal.restore.ack":
        if (!relay.view) throw new DomainError("mesh_terminal_frame_invalid", "The Mesh terminal did not request a restore acknowledgement.");
        relay.view.acknowledge(frame.sequence);
        return;
      case "terminal.close":
        await this.close(sessionId, true, 1000, "Terminal closed", socket);
        return;
      case "ping":
        this.sendFrame(sessionId, { type: "pong" });
    }
  }

  async close(
    sessionId: string,
    closeSocket = false,
    closeCode = 1000,
    closeReason = "Mesh terminal closed",
    ownerSocket?: MeshTerminalSocket,
  ): Promise<void> {
    if (!this.isSocketOwner(sessionId, ownerSocket)) {
      return;
    }
    const existing = this.closePromises.get(sessionId);
    if (existing) {
      if (closeSocket) {
        existing.closeSocket = true;
        existing.closeCode = closeCode;
        existing.closeReason = closeReason;
      }
      await existing.promise;
      return;
    }
    const state: MeshTerminalCloseState = {
      promise: Promise.resolve(),
      closeSocket,
      closeCode,
      closeReason,
    };
    state.promise = this.closeInternal(sessionId, state).finally(() => {
      if (this.closePromises.get(sessionId) === state) {
        this.closePromises.delete(sessionId);
      }
    });
    this.closePromises.set(sessionId, state);
    await state.promise;
  }

  closeInBackground(
    sessionId: string,
    closeSocket = false,
    closeCode = 1000,
    closeReason = "Mesh terminal closed",
    ownerSocket?: MeshTerminalSocket,
  ): void {
    void this.close(
      sessionId,
      closeSocket,
      closeCode,
      closeReason,
      ownerSocket,
    ).catch((error: Error) => {
      log.error("Failed to close the Mesh terminal session", {
        sessionId,
        closeReason,
        error: String(error),
      });
    });
  }

  private async closeInternal(
    sessionId: string,
    state: MeshTerminalCloseState,
  ): Promise<void> {
    const relay = this.relays.get(sessionId);
    const socket = relay?.socket ?? this.openingSockets.get(sessionId);
    const opening = this.opening.get(sessionId);
    const teardownErrors: unknown[] = [];
    if (opening && !this.closing.has(sessionId)) {
      this.closing.add(sessionId);
      if (relay) {
        try {
          await relay.connection.dispose();
        } catch (error) {
          teardownErrors.push(error);
        }
      }
      try {
        await opening;
      } catch {
        // The opening failure is surfaced to its original caller.
      } finally {
        this.closing.delete(sessionId);
      }
    }
    const socketToClose = this.relays.get(sessionId)?.socket ?? socket;
    try {
      await this.cleanup(sessionId);
    } catch (error) {
      teardownErrors.push(error);
    } finally {
      if (state.closeSocket && socketToClose) {
        try {
          socketToClose.close(state.closeCode, state.closeReason);
        } catch {
          // The transport may already be closed.
        }
      }
    }
    if (teardownErrors.length === 1) {
      throw teardownErrors[0];
    }
    if (teardownErrors.length > 1) {
      throw new AggregateError(
        teardownErrors,
        "Failed to fully terminate the Mesh terminal session.",
      );
    }
  }

  async closeAll(): Promise<void> {
    const sessionIds = new Set([
      ...this.leases.keys(),
      ...this.relays.keys(),
      ...this.opening.keys(),
      ...this.closePromises.keys(),
    ]);
    await this.finishCleanup([
      ...[...sessionIds].map((sessionId) => this.close(sessionId, true, 1001, "Mesh terminal gateway stopped")),
      ...[...this.runtimes.values()].map(({ runtime }) => this.disposeRuntime(runtime)),
    ]);
    this.usedNonces.clear();
    this.stoppedRuntimes.clear();
  }

  async closeSessionsForCaller(callerNodeId: string): Promise<void> {
    const sessions = [...this.leases.values()].filter((lease) => lease.callerNodeId === callerNodeId);
    await this.finishCleanup([
      ...sessions.map(({ sessionId }) => this.close(sessionId, true, 1008, "Mesh terminal authority changed")),
      ...[...this.runtimes.values()].filter(({ context }) => context.callerNodeId === callerNodeId)
        .map(({ runtime }) => this.disposeRuntime(runtime)),
    ]);
  }

  private async assertTrustedCaller(request: MeshTerminalSessionRequest | MeshTerminalStopRequest): Promise<void> {
    const identity = await ensureLocalMeshNodeIdentity();
    if (request.targetNodeId !== identity.nodeId) {
      throw new DomainError("mesh_terminal_target_invalid", "The terminal request targets another Mesh node.");
    }
    await requireTrustedSignedController({
      controllerNodeId: request.callerNodeId,
      publicKey: request.callerPublicKey,
      fingerprint: request.callerFingerprint,
      encryptionPublicKey: request.callerEncryptionPublicKey,
      context: "terminal caller",
    });
  }

  private async requireValidatedLease(
    sessionId: string,
    sessionToken: string,
    admitted = false,
  ): Promise<MeshTerminalLease> {
    await requireLocalMeshExecutionCapability("interactiveTerminal");
    this.pruneExpired();
    const lease = this.leases.get(sessionId);
    if (!lease || lease.sessionToken !== sessionToken) {
      throw new DomainError("mesh_terminal_session_invalid", "The Mesh terminal session is invalid.");
    }
    const active = this.relays.has(sessionId);
    if (lease.expiresAt <= Date.now() && !(admitted && active)) {
      if (!active) await this.closeInvalidLease(sessionId, 1000, "Mesh terminal session expired");
      throw new DomainError("mesh_terminal_session_expired", "The Mesh terminal session has expired.");
    }
    const grant = await getControllerGrant(lease.callerNodeId);
    if (!grant || grant.grantStatus !== "active") {
      await this.closeInvalidLease(
        sessionId,
        1008,
        "Mesh terminal authority changed",
      );
      throw new DomainError("mesh_terminal_context_changed", "The Mesh terminal controller grant is no longer active.");
    }
    return lease;
  }

  private async closeInvalidLease(
    sessionId: string,
    closeCode: number,
    closeReason: string,
  ): Promise<void> {
    if (this.opening.has(sessionId)) {
      this.closeInBackground(sessionId, true, closeCode, closeReason);
      return;
    }
    await this.close(sessionId, true, closeCode, closeReason);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [key, expiresAt] of this.stoppedRuntimes) {
      if (expiresAt <= now) this.stoppedRuntimes.delete(key);
    }
    for (const [nonce, entry] of this.usedNonces) {
      if (!entry.reserved && entry.expiresAt <= now) {
        this.usedNonces.delete(nonce);
      }
    }
    for (const [sessionId, lease] of this.leases) {
      if (!this.relays.has(sessionId) && lease.expiresAt <= now) {
        this.closeInBackground(
          sessionId,
          true,
          1000,
          "Mesh terminal session expired",
        );
      }
    }
  }

  private deleteLease(sessionId: string): void {
    const lease = this.leases.get(sessionId);
    this.leases.delete(sessionId);
    if (lease?.expiryTimer) {
      clearTimeout(lease.expiryTimer);
      lease.expiryTimer = undefined;
    }
  }

  private async cleanup(sessionId: string, ownerSocket?: MeshTerminalSocket): Promise<void> {
    const relay = this.relays.get(sessionId);
    if (ownerSocket && relay && relay.socket !== ownerSocket) {
      return;
    }
    if (!relay) {
      this.deleteLease(sessionId);
      return;
    }
    if (relay.cleanupRetryTimer !== undefined) {
      clearTimeout(relay.cleanupRetryTimer);
      relay.cleanupRetryTimer = undefined;
    }
    clearInterval(relay.validationTimer);
    try {
      await relay.connection.dispose();
    } catch (error) {
      if (!this.scheduleCleanupRetry(sessionId, relay)) {
        this.abandonRelayAfterCleanupFailure(sessionId, relay, error);
      }
      throw error;
    }
    if (this.relays.get(sessionId) !== relay) {
      return;
    }
    this.relays.delete(sessionId);
    this.deleteLease(sessionId);
  }

  private scheduleCleanupRetry(
    sessionId: string,
    relay: MeshTerminalRelay,
  ): boolean {
    if (
      this.relays.get(sessionId) !== relay
      || relay.cleanupRetryTimer !== undefined
      || (relay.cleanupRetryAttempts ?? 0) >= MAX_CLEANUP_RETRY_ATTEMPTS
    ) {
      return false;
    }
    const attempt = relay.cleanupRetryAttempts ?? 0;
    const delayMs = Math.min(
      CLEANUP_RETRY_MIN_MS * (2 ** attempt),
      CLEANUP_RETRY_MAX_MS,
    );
    relay.cleanupRetryAttempts = attempt + 1;
    relay.cleanupRetryTimer = setTimeout(() => {
      relay.cleanupRetryTimer = undefined;
      this.closeInBackground(
        sessionId,
        false,
        1000,
        "Retrying Mesh terminal cleanup",
      );
    }, delayMs);
    relay.cleanupRetryTimer.unref?.();
    return true;
  }

  private abandonRelayAfterCleanupFailure(
    sessionId: string,
    relay: MeshTerminalRelay,
    error: unknown,
  ): void {
    if (this.relays.get(sessionId) !== relay) {
      return;
    }
    if (relay.cleanupRetryTimer !== undefined) {
      clearTimeout(relay.cleanupRetryTimer);
      relay.cleanupRetryTimer = undefined;
    }
    clearInterval(relay.validationTimer);
    this.relays.delete(sessionId);
    this.deleteLease(sessionId);
    try {
      relay.socket.close(1011, "Terminal cleanup could not be confirmed");
    } catch (closeError) {
      log.warn("Failed to close the abandoned Mesh terminal socket", {
        sessionId,
        error: String(closeError),
      });
    }
    log.error("Abandoned the Mesh terminal relay after bounded cleanup failed", {
      sessionId,
      attempts: relay.cleanupRetryAttempts ?? 0,
      error: String(error),
    });
  }

  private sendFrame(
    sessionId: string,
    frame: MeshTerminalServerFrame,
    ownerSocket?: MeshTerminalSocket,
  ): void {
    const relay = this.relays.get(sessionId);
    if (!relay || (ownerSocket && relay.socket !== ownerSocket)) {
      return;
    }
    if ((relay.socket.getBufferedAmount?.() ?? 0) > MESH_TERMINAL_MAX_FRAME_BYTES) {
      this.closeInBackground(sessionId, true, 1013, "The Mesh terminal client is too slow", ownerSocket);
      return;
    }
    if (frame.type === "terminal.clipboard" && Buffer.byteLength(frame.text, "utf8") > MESH_TERMINAL_MAX_CLIPBOARD_BYTES) {
      frame = {
        type: "terminal.error", code: "mesh_terminal_clipboard_too_large",
        message: "The terminal clipboard payload exceeds the size limit.",
      };
    }
    const serialized = JSON.stringify(frame);
    if (Buffer.byteLength(serialized, "utf8") > MESH_TERMINAL_MAX_FRAME_BYTES) {
      this.closeInBackground(
        sessionId,
        true,
        1009,
        "Mesh terminal frame too large",
        ownerSocket,
      );
      return;
    }
    try {
      relay.socket.send(serialized);
    } catch {
      this.closeInBackground(
        sessionId,
        false,
        1000,
        "Mesh terminal closed",
        ownerSocket,
      );
    }
  }

  private isSocketOwner(
    sessionId: string,
    ownerSocket?: MeshTerminalSocket,
  ): boolean {
    if (!ownerSocket) {
      return true;
    }
    const relay = this.relays.get(sessionId);
    const openingSocket = this.openingSockets.get(sessionId);
    return !(
      (relay && relay.socket !== ownerSocket)
      || (!relay && openingSocket && openingSocket !== ownerSocket)
    );
  }

  private assertSocketOwner(sessionId: string, socket?: MeshTerminalSocket): void {
    if (!this.isSocketOwner(sessionId, socket)) {
      throw new DomainError("mesh_terminal_session_in_use", "The Mesh terminal session is already connected.");
    }
  }
}

export const meshTerminalGateway = new MeshTerminalGateway();

meshInboundResourceRegistry.register({
  id: "terminal",
  capabilities: ["interactiveTerminal"],
  close: async () => await meshTerminalGateway.closeAll(),
});
