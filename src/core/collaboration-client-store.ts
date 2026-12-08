/**
 * The shared client's explicitly user-scoped Bun persistence adapter.
 */

import type { CreateCollaborationConnection } from "@/contracts/schemas/collaboration";
import type { CollaborationGuestGrant } from "@/shared/collaboration";
import {
  assertCollaborationPairingRevision, collaborationPairingRevision,
} from "../client-sdk/collaboration/pairing-state";
import type {
  CollaborationPairingSnapshot,
  CollaborationPairingStore,
  CollaborationPeerIdentityUpdate,
  PreparedCollaborationSigningKeyMigration,
} from "../client-sdk/collaboration/store";
import type { CollaborationSigningIdentity } from "../client-sdk/collaboration/types";
import { runWithCurrentUser } from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import { getCollaborationOwnerUser } from "../persistence/collaboration-storage";
import { collaborationService } from "./collaboration-service";

export class BunCollaborationPairingStore implements CollaborationPairingStore {
  private readonly pendingMigrations = new Map<string, {
    publicKey: string;
    fingerprint: string;
    privateKey: string;
    prepared: PreparedCollaborationSigningKeyMigration;
  }>();

  constructor(readonly scope: string) {}

  private async withUser<T>(operation: () => T): Promise<Awaited<T>> {
    const user = await getCollaborationOwnerUser(this.scope);
    if (!user) throw new DomainError("collaboration_user_unavailable", "The local user is unavailable.");
    return await runWithCurrentUser(user, operation);
  }

  async list() {
    return this.withUser(() => collaborationService.listConnections());
  }

  async get(connectionId: string): Promise<CollaborationPairingSnapshot> {
    return this.withUser(async () => {
      const connection = (await collaborationService.listConnections()).find((candidate) => candidate.id === connectionId);
      if (!connection) throw new DomainError("collaboration_connection_not_found", "Connection not found.");
      return { connection, revision: collaborationPairingRevision(connection) };
    });
  }

  async createPending(input: CreateCollaborationConnection): Promise<CollaborationPairingSnapshot> {
    const connection = await this.withUser(() => collaborationService.createPendingConnection(input));
    return { connection, revision: collaborationPairingRevision(connection) };
  }

  async loadIdentity(snapshot: CollaborationPairingSnapshot): Promise<CollaborationSigningIdentity> {
    const identity = await collaborationService.loadConnectionIdentityInternal(snapshot.connection.id, this.scope);
    const current = await this.get(snapshot.connection.id);
    assertCollaborationPairingRevision(identity.connection, snapshot.revision);
    assertCollaborationPairingRevision(current.connection, snapshot.revision);
    return {
      ...identity.connection.identity,
      sign: async (payload: string) => identity.sign(payload),
    };
  }

  async activate(snapshot: CollaborationPairingSnapshot, grant: CollaborationGuestGrant): Promise<CollaborationPairingSnapshot> {
    const connection = await this.withUser(() => collaborationService.activateConnection(
      snapshot.connection.id, grant.id, snapshot.revision,
    ));
    return { connection, revision: collaborationPairingRevision(connection) };
  }

  async updatePeerIdentities(
    snapshot: CollaborationPairingSnapshot,
    update: CollaborationPeerIdentityUpdate,
  ): Promise<CollaborationPairingSnapshot> {
    const connection = await this.withUser(() => collaborationService.updateConnectionPeerIdentities(
      snapshot.connection.id, snapshot.revision, update,
    ));
    return { connection, revision: collaborationPairingRevision(connection) };
  }

  async prepareSigningKeyMigration(
    snapshot: CollaborationPairingSnapshot,
  ): Promise<PreparedCollaborationSigningKeyMigration | null> {
    const existing = this.pendingMigrations.get(snapshot.connection.id);
    if (existing && existing.prepared.proof.previousFingerprint === snapshot.connection.identity.fingerprint) {
      return existing.prepared;
    }
    const migration = await collaborationService.prepareConnectionIdentityMigrationInternal(
      snapshot.connection.id,
      this.scope,
    );
    if (!migration) return null;
    const prepared: PreparedCollaborationSigningKeyMigration = {
      nextIdentity: { ...migration.nextIdentity, sign: migration.sign },
      proof: migration.proof,
    };
    this.pendingMigrations.set(snapshot.connection.id, {
      publicKey: migration.nextIdentity.publicKey,
      fingerprint: migration.nextIdentity.fingerprint,
      privateKey: migration.nextPrivateKey,
      prepared,
    });
    return prepared;
  }

  async commitSigningKeyMigration(
    snapshot: CollaborationPairingSnapshot,
    nextFingerprint: string,
  ): Promise<CollaborationPairingSnapshot> {
    const pending = this.pendingMigrations.get(snapshot.connection.id);
    if (!pending || pending.fingerprint !== nextFingerprint) {
      throw new DomainError("collaboration_identity_unavailable", "The pending signing key migration is unavailable.");
    }
    const connection = await this.withUser(() => collaborationService.commitConnectionIdentityMigration(
      snapshot.connection.id,
      snapshot.revision,
      {
        publicKey: pending.publicKey,
        fingerprint: pending.fingerprint,
        privateKey: pending.privateKey,
      },
    ));
    this.pendingMigrations.delete(snapshot.connection.id);
    return { connection, revision: collaborationPairingRevision(connection) };
  }

  async revoke(snapshot: CollaborationPairingSnapshot): Promise<void> {
    await this.withUser(() => collaborationService.revokeConnection(snapshot.connection.id, snapshot.revision));
  }

  async forget(snapshot: CollaborationPairingSnapshot): Promise<void> {
    await this.withUser(() => collaborationService.deleteConnection(snapshot.connection.id, snapshot.revision));
  }
}
