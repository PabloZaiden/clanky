/**
 * Scoped pairing persistence and host-owned exclusive connection leases.
 */

import type { CreateCollaborationConnection } from "@/contracts/schemas/collaboration";
import type { SigningKeyMigrationProof } from "@/contracts/schemas/crypto-migration";
import type { CollaborationConnection, CollaborationGuestGrant } from "@/shared/collaboration";
import type { CollaborationSigningIdentity } from "./types";

export interface CollaborationPairingSnapshot {
  connection: CollaborationConnection;
  revision: string;
}

export interface CollaborationPeerIdentityUpdate {
  controller?: { publicKey: string; fingerprint: string };
  relayFingerprint?: string;
}

export interface PreparedCollaborationSigningKeyMigration {
  nextIdentity: CollaborationSigningIdentity;
  proof: SigningKeyMigrationProof;
}

export interface CollaborationPairingStore {
  readonly scope: string;
  list(): Promise<CollaborationConnection[]>;
  get(connectionId: string): Promise<CollaborationPairingSnapshot>;
  createPending(input: CreateCollaborationConnection): Promise<CollaborationPairingSnapshot>;
  loadIdentity(snapshot: CollaborationPairingSnapshot): Promise<CollaborationSigningIdentity>;
  activate(snapshot: CollaborationPairingSnapshot, grant: CollaborationGuestGrant): Promise<CollaborationPairingSnapshot>;
  updatePeerIdentities?(
    snapshot: CollaborationPairingSnapshot,
    update: CollaborationPeerIdentityUpdate,
  ): Promise<CollaborationPairingSnapshot>;
  prepareSigningKeyMigration?(
    snapshot: CollaborationPairingSnapshot,
  ): Promise<PreparedCollaborationSigningKeyMigration | null>;
  commitSigningKeyMigration?(
    snapshot: CollaborationPairingSnapshot,
    nextFingerprint: string,
  ): Promise<CollaborationPairingSnapshot>;
  revoke(snapshot: CollaborationPairingSnapshot): Promise<void>;
  forget(snapshot: CollaborationPairingSnapshot): Promise<void>;
}

export interface CollaborationConnectionLease {
  release(): Promise<void>;
}

export interface CollaborationConnectionOwnership {
  acquire(kind: "destination" | "connection", key: string): Promise<CollaborationConnectionLease>;
}
