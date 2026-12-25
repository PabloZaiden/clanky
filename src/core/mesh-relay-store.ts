/**
 * Process-local relay trust state rebuilt by the controller after connection.
 */

import type { MeshRelayPeerIdentity } from "@/shared/mesh-relay";

function copyIdentity(identity: MeshRelayPeerIdentity): MeshRelayPeerIdentity {
  return {
    nodeId: identity.nodeId,
    publicKey: identity.publicKey,
    fingerprint: identity.fingerprint,
  };
}

function buildAuthorizedPeers(
  role: "worker" | "client",
  peers: readonly MeshRelayPeerIdentity[],
): Map<string, MeshRelayPeerIdentity> {
  const next = new Map<string, MeshRelayPeerIdentity>();
  const fingerprints = new Set<string>();
  for (const peer of peers) {
    if (next.has(peer.nodeId) || fingerprints.has(peer.fingerprint)) {
      throw new Error(`Relay authorization contains duplicate ${role} identities.`);
    }
    next.set(peer.nodeId, copyIdentity(peer));
    fingerprints.add(peer.fingerprint);
  }
  return next;
}

export class MeshRelayStore {
  private controller: MeshRelayPeerIdentity | undefined;
  private authorizedWorkers = new Map<string, MeshRelayPeerIdentity>();
  private authorizedClients = new Map<string, MeshRelayPeerIdentity>();

  getController(): MeshRelayPeerIdentity | undefined {
    return this.controller ? copyIdentity(this.controller) : undefined;
  }

  pairController(identity: MeshRelayPeerIdentity): void {
    const existing = this.controller;
    if (
      existing
      && (
        existing.nodeId !== identity.nodeId
        || existing.publicKey !== identity.publicKey
        || existing.fingerprint !== identity.fingerprint
      )
    ) {
      throw new Error("The relay is already paired with a different controller identity.");
    }
    this.controller = copyIdentity(identity);
  }

  migrateController(identity: MeshRelayPeerIdentity): void {
    const existing = this.controller;
    if (existing && existing.nodeId !== identity.nodeId) {
      throw new Error("The relay is already paired with a different controller node.");
    }
    this.controller = copyIdentity(identity);
  }

  migrateAuthorizedPeer(role: "worker" | "client", identity: MeshRelayPeerIdentity): void {
    const target = role === "client" ? this.authorizedClients : this.authorizedWorkers;
    if (!target.has(identity.nodeId)) return;
    target.set(identity.nodeId, copyIdentity(identity));
  }

  listAuthorizedClients(): MeshRelayPeerIdentity[] {
    return [...this.authorizedClients.values()].map(copyIdentity);
  }

  getAuthorizedWorker(nodeId: string): MeshRelayPeerIdentity | undefined {
    const worker = this.authorizedWorkers.get(nodeId);
    return worker ? copyIdentity(worker) : undefined;
  }

  listAuthorizedWorkers(): MeshRelayPeerIdentity[] {
    return [...this.authorizedWorkers.values()].map(copyIdentity);
  }

  getAuthorizedClient(nodeId: string): MeshRelayPeerIdentity | undefined {
    const client = this.authorizedClients.get(nodeId);
    return client ? copyIdentity(client) : undefined;
  }

  replaceAuthorizedClients(clients: readonly MeshRelayPeerIdentity[]): void {
    this.authorizedClients = buildAuthorizedPeers("client", clients);
  }

  replaceAuthorizedWorkers(workers: readonly MeshRelayPeerIdentity[]): void {
    this.authorizedWorkers = buildAuthorizedPeers("worker", workers);
  }
}
