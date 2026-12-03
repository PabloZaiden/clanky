/**
 * Canonical signed payload for Mesh terminal session handshakes.
 */

import type { MeshTerminalSessionRequest, MeshTerminalStopRequest } from "@/contracts/schemas/mesh-terminal";
import { MESH_RETAINED_TERMINAL_CAPABILITY } from "@/shared/mesh-terminal";

type Unsigned<T> = T extends unknown ? Omit<T, "signature"> : never;
export type UnsignedMeshTerminalSessionRequest = Unsigned<MeshTerminalSessionRequest>;

export function buildMeshTerminalSessionSigningPayload(
  request: UnsignedMeshTerminalSessionRequest,
): string {
  return JSON.stringify([
    `clanky-mesh-terminal-session-v${request.protocolVersion}`,
    request.protocolVersion,
    request.capability,
    request.requestId,
    request.callerNodeId,
    request.callerPublicKey,
    request.callerFingerprint,
    request.callerEncryptionPublicKey,
    request.targetNodeId,
    request.workspaceId,
    request.executionRoot,
    request.directory,
    request.provider,
    request.terminalSessionId,
    request.remoteSessionName,
    request.connectionMode,
    request.useTmux,
    request.allowPersistentSessionCreate,
    request.environment ?? null,
    request.nonce,
    request.expiresAt,
    ...(request.capability === MESH_RETAINED_TERMINAL_CAPABILITY ? [request.intent, request.restore] : []),
  ]);
}

export function buildMeshTerminalStopSigningPayload(request: Omit<MeshTerminalStopRequest, "signature">): string {
  return JSON.stringify([
    `clanky-mesh-terminal-stop-v${request.protocolVersion}`,
    request.capability,
    request.requestId,
    request.callerNodeId,
    request.callerPublicKey,
    request.callerFingerprint,
    request.callerEncryptionPublicKey,
    request.targetNodeId,
    request.terminalSessionId,
    request.nonce,
    request.expiresAt,
  ]);
}
