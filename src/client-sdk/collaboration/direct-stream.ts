import {
  WORKSPACE_DIRECT_PATH, WORKSPACE_DIRECT_PROTOCOL_VERSION, WorkspaceDirectReadySchema, workspaceDirectReadyPayload,
} from "@/contracts/schemas/mesh-client";
import type { MeshRelayPeerIdentity } from "@/shared/mesh-relay";
import { DomainError } from "../../domain/domain-error";
import { openMeshDataStream } from "../../core/mesh-relay-data-stream";
import { normalizeMeshEnrollmentTarget } from "../../core/mesh-target-discovery";
import {
  getClientKeyFingerprint,
  verifyClientSignature,
  verifyClientSigningKeyMigrationProof,
} from "./crypto";
import { readWorkspaceClientProof } from "./proof";
import type { CollaborationClientLogger } from "./types";

export async function openWorkspaceDirectStream(input: {
  controllerUrl: string;
  controller: MeshRelayPeerIdentity;
  identity: MeshRelayPeerIdentity;
  kind: "http" | "socket" | "probe";
  headers: Record<string, string>;
  signal?: AbortSignal;
  logger?: CollaborationClientLogger;
  onControllerIdentityMigrated?(next: { publicKey: string; fingerprint: string }): Promise<void> | void;
}) {
  const url = new URL(WORKSPACE_DIRECT_PATH, normalizeMeshEnrollmentTarget(input.controllerUrl));
  url.protocol = "wss:";
  const proof = readWorkspaceClientProof(new Headers(input.headers));
  const streamId = crypto.randomUUID();
  return await openMeshDataStream({
    url: url.toString(), requestId: proof.requestId, streamId,
    protocolVersion: WORKSPACE_DIRECT_PROTOCOL_VERSION,
    openingFrame: JSON.stringify({
      type: "workspace.open", protocolVersion: WORKSPACE_DIRECT_PROTOCOL_VERSION,
      requestId: proof.requestId, streamId, kind: input.kind,
      identity: {
        nodeId: input.identity.nodeId, publicKey: input.identity.publicKey,
        fingerprint: input.identity.fingerprint,
      },
      expectedControllerFingerprint: input.controller.fingerprint,
      headers: input.headers,
    }),
    signal: input.signal, logger: input.logger,
    verifyReady: async (raw) => {
      const ready = WorkspaceDirectReadySchema.parse(raw);
      if (await getClientKeyFingerprint(input.controller.publicKey) !== input.controller.fingerprint) {
        throw new DomainError("collaboration_controller_mismatch", "The direct controller identity does not match the invitation.");
      }
      const payload = workspaceDirectReadyPayload(ready);
      if (await verifyClientSignature(payload, ready.signature, input.controller.publicKey)) {
        return;
      }
      if (
        ready.protocolVersion >= 9
        && ready.signingKeyMigration
        && ready.signingKeyMigration.previousFingerprint === input.controller.fingerprint
        && await verifyClientSigningKeyMigrationProof(ready.signingKeyMigration, {
          scope: "mesh-node",
          nodeId: input.controller.nodeId,
          previousPublicKey: input.controller.publicKey,
          previousFingerprint: input.controller.fingerprint,
        })
        && await verifyClientSignature(payload, ready.signature, ready.signingKeyMigration.nextPublicKey)
      ) {
        await input.onControllerIdentityMigrated?.({
          publicKey: ready.signingKeyMigration.nextPublicKey,
          fingerprint: ready.signingKeyMigration.nextFingerprint,
        });
        return;
      }
      throw new DomainError("collaboration_controller_mismatch", "The direct controller identity does not match the invitation.");
    },
  });
}
