/**
 * Local pairing lifecycle; the accepting user owns only credentials and trust.
 */

import type {
  CollaborationConnection,
  CollaborationConnectionChange,
} from "@/shared/collaboration";
import {
  type CreateCollaborationConnection,
} from "@/contracts/schemas/collaboration";
import { createPendingCollaborationPairing } from "../client-sdk/collaboration/pairing-state";
import {
  activateCollaborationConnection,
  deleteCollaborationConnection,
  getCollaborationConnectionPrivateKeyInternal,
  insertCollaborationConnection,
  listActiveCollaborationConnectionsInternal,
  listCollaborationConnections,
  migrateCollaborationConnectionIdentity,
  requireCollaborationConnection,
  revokeCollaborationConnection,
  updateCollaborationConnectionPeerIdentities,
} from "../persistence/collaboration-connections";
import {
  createP384KeyPair,
  createSigningKeyMigrationProof,
  getSigningKeyAlgorithm,
} from "../lib/key-algorithms";
import type { SigningKeyMigrationProof } from "@/contracts/schemas/crypto-migration";
import { requireCollaborationLocalUserId } from "./collaboration-authority";
import {
  createCollaborationSigner,
  generateCollaborationIdentity,
  validateCollaborationIdentity,
} from "./collaboration-identity";
import { CollaborationSubscriptions } from "./collaboration-subscriptions";

export interface CollaborationConnectionIdentity {
  connection: CollaborationConnection;
  sign(payload: string): Promise<string>;
}

export class CollaborationConnections {
  private readonly changes = new CollaborationSubscriptions<CollaborationConnectionChange>();

  async createPendingConnection(input: CreateCollaborationConnection): Promise<CollaborationConnection> {
    const localUserId = await requireCollaborationLocalUserId();
    const generated = generateCollaborationIdentity();
    const connection = await createPendingCollaborationPairing(input, generated.identity);
    await insertCollaborationConnection(localUserId, connection, generated.privateKey);
    return connection;
  }

  async activateConnection(connectionId: string, guestId: string, expectedRevision: string): Promise<CollaborationConnection> {
    const localUserId = await requireCollaborationLocalUserId();
    const active = await activateCollaborationConnection(localUserId, connectionId, guestId, expectedRevision);
    this.changes.publish({ localUserId, connectionId, status: "active" });
    return active;
  }

  async listConnections(): Promise<CollaborationConnection[]> {
    return listCollaborationConnections(await requireCollaborationLocalUserId());
  }

  listActiveConnectionsInternal(): Promise<{ localUserId: string; connection: CollaborationConnection }[]> {
    return listActiveCollaborationConnectionsInternal();
  }

  async loadConnectionIdentity(connectionId: string): Promise<CollaborationConnectionIdentity> {
    return await this.loadConnectionIdentityInternal(connectionId, await requireCollaborationLocalUserId());
  }

  async loadConnectionIdentityInternal(
    connectionId: string,
    localUserId: string,
  ): Promise<CollaborationConnectionIdentity> {
    const connection = await requireCollaborationConnection(localUserId, connectionId);
    validateCollaborationIdentity(connection.controller);
    const privateKey = await getCollaborationConnectionPrivateKeyInternal(localUserId, connectionId, new Date().toISOString());
    const signer = createCollaborationSigner(connection.identity, privateKey);
    return {
      connection,
      async sign(payload: string): Promise<string> {
        await getCollaborationConnectionPrivateKeyInternal(localUserId, connectionId, new Date().toISOString());
        return signer(payload);
      },
    };
  }

  async updateConnectionPeerIdentities(
    connectionId: string,
    expectedRevision: string,
    update: {
      controller?: { publicKey: string; fingerprint: string };
      relayFingerprint?: string;
    },
  ): Promise<CollaborationConnection> {
    const localUserId = await requireCollaborationLocalUserId();
    return await updateCollaborationConnectionPeerIdentities(
      localUserId,
      connectionId,
      expectedRevision,
      update,
    );
  }

  async prepareConnectionIdentityMigrationInternal(
    connectionId: string,
    localUserId: string,
  ): Promise<{
    nextIdentity: { nodeId: string; publicKey: string; fingerprint: string };
    nextPrivateKey: string;
    sign(payload: string): Promise<string>;
    proof: SigningKeyMigrationProof;
  } | null> {
    const connection = await requireCollaborationConnection(localUserId, connectionId);
    if (getSigningKeyAlgorithm(connection.identity.publicKey) !== "ed25519") {
      return null;
    }
    const previousPrivateKey = await getCollaborationConnectionPrivateKeyInternal(
      localUserId,
      connectionId,
      new Date().toISOString(),
    );
    const next = createP384KeyPair();
    const nextIdentity = {
      nodeId: connection.identity.nodeId,
      publicKey: next.publicKey,
      fingerprint: next.fingerprint,
    };
    const proof = createSigningKeyMigrationProof({
      scope: "collaboration-client",
      nodeId: connection.identity.nodeId,
      previousPublicKey: connection.identity.publicKey,
      previousPrivateKey,
      nextPublicKey: next.publicKey,
      nextPrivateKey: next.privateKey,
    });
    const signer = createCollaborationSigner(nextIdentity, next.privateKey);
    return {
      nextIdentity,
      nextPrivateKey: next.privateKey,
      sign: async (payload: string) => signer(payload),
      proof,
    };
  }

  async commitConnectionIdentityMigration(
    connectionId: string,
    expectedRevision: string,
    next: { publicKey: string; fingerprint: string; privateKey: string },
  ): Promise<CollaborationConnection> {
    const localUserId = await requireCollaborationLocalUserId();
    return await migrateCollaborationConnectionIdentity(
      localUserId,
      connectionId,
      expectedRevision,
      next,
    );
  }

  async revokeConnection(connectionId: string, expectedRevision: string): Promise<void> {
    const localUserId = await requireCollaborationLocalUserId();
    await revokeCollaborationConnection(localUserId, connectionId, expectedRevision);
    this.changes.publish({ localUserId, connectionId, status: "revoked" });
  }

  async deleteConnection(connectionId: string, expectedRevision: string): Promise<void> {
    const localUserId = await requireCollaborationLocalUserId();
    await deleteCollaborationConnection(localUserId, connectionId, expectedRevision);
    this.changes.publish({ localUserId, connectionId, status: "deleted" });
  }

  onConnectionChanged(listener: (event: CollaborationConnectionChange) => void): () => void {
    return this.changes.subscribe(listener);
  }
}
