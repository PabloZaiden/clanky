/**
 * Canonical signed payload for Mesh terminal session handshakes.
 */

import type { MeshTerminalSessionRequest, MeshTerminalStopRequest } from "@/contracts/schemas/mesh-terminal";
export type UnsignedMeshTerminalSessionRequest = Omit<MeshTerminalSessionRequest, "signature">;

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
    request.terminalSessionId,
    request.environment ?? null,
    request.nonce,
    request.expiresAt,
    request.intent,
    request.restore,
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
