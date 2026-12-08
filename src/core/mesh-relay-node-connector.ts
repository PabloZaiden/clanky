/**
 * Server-owned node identity and logging adapter for portable relay connections.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import {
  ensureLocalMeshNodeIdentity,
  getLocalMeshSigningMigrationState,
  resolveMeshSigningCredentials,
  signMeshPayload,
} from "../persistence/mesh-node-identity";
import { MeshRelayConnector, type MeshRelayConnectorIdentity, type MeshRelayConnectorOptions } from "./mesh-relay-connector";

const log = createLogger("core:mesh-relay-connector");

export type MeshNodeRelayConnectorOptions = Omit<MeshRelayConnectorOptions, "identity"> & {
  identity?: MeshRelayConnectorOptions["identity"];
};

export async function loadMeshNodeRelayIdentity(): Promise<MeshRelayConnectorIdentity> {
  const [identity, state] = await Promise.all([
    ensureLocalMeshNodeIdentity(),
    getLocalMeshSigningMigrationState(),
  ]);
  return {
    nodeId: identity.nodeId,
    publicKey: identity.publicKey,
    fingerprint: identity.fingerprint,
    sign: signMeshPayload,
    ...(state.legacy ? { signingKeyMigration: state.legacy.migrationProof } : {}),
  };
}

export async function loadMeshNodeRelayIdentityForProtocol(
  protocolVersion: number,
  confirmedFingerprint?: string | null,
): Promise<MeshRelayConnectorIdentity> {
  if (protocolVersion < 9) {
    const signing = await resolveMeshSigningCredentials(confirmedFingerprint ?? null);
    return {
      nodeId: signing.nodeId,
      publicKey: signing.publicKey,
      fingerprint: signing.fingerprint,
      sign: signing.sign,
    };
  }
  return await loadMeshNodeRelayIdentity();
}

export function createMeshNodeRelayConnector(options: MeshNodeRelayConnectorOptions): MeshRelayConnector {
  return new MeshRelayConnector({
    ...options,
    identity: options.identity ?? (() => loadMeshNodeRelayIdentityForProtocol(
      options.config.protocolVersion ?? 9,
    )),
    logger: options.logger ?? log,
  });
}
