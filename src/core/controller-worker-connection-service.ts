import { createLogger } from "@pablozaiden/webapp/server";
import { isMeshOutboundRoute } from "@/shared/mesh";
import { MESH_PROTOCOL_VERSION } from "@/shared/mesh-protocol";
import { signPayloadWithKey } from "../lib/key-algorithms";
import { listControllerWorkerTransportIdentities } from "../persistence/controller-relay-pairing";
import { listAllActiveWorkerRegistrations, migrateWorkerSigningKey } from "../persistence/mesh";
import {
  ensureLocalMeshNodeIdentity,
  getLocalMeshSigningKey,
  getLocalMeshSigningMigrationState,
} from "../persistence/mesh-node-identity";
import { DomainError } from "../domain/domain-error";
import { meshStateEventEmitter } from "./event-emitter";
import { needsMeshWorkerMigrationSync } from "./mesh-identity-migration";
import { createMeshLocalBrokerSocketFactory } from "./mesh-local-broker-socket";
import { MeshRelayBroker } from "./mesh-relay-broker";
import { MeshRelayConnectorManager } from "./mesh-relay-connector-manager";
import { MeshRelayStore } from "./mesh-relay-store";
import { createRelayWebSocketHandler } from "./mesh-relay-server";
import { setMeshOutboundTransport } from "./mesh-peer-transport";
import { createMeshStreamPeerTransport } from "./mesh-relay-transport";
import { discoverMeshWorkerGeneration } from "./mesh-worker-generation";

const log = createLogger("core:controller-worker-connections");
const LOCAL_BROKER_ORIGIN = "https://controller.mesh.invalid";

class ControllerWorkerConnectionService {
  private broker?: MeshRelayBroker;
  private manager?: MeshRelayConnectorManager;
  private unsubscribe?: () => void;
  private refresh = Promise.resolve();
  private authorizationUpdate = Promise.resolve();
  private readonly migrationSyncs = new Map<string, Promise<void>>();
  private fingerprint?: string;
  private webSocketHandler?: ReturnType<typeof createRelayWebSocketHandler>;

  getBroker(): MeshRelayBroker {
    if (!this.broker) throw new DomainError("mesh_worker_connection_unavailable", "Controller worker connections are not running.");
    return this.broker;
  }

  getWebSocketHandler(): ReturnType<typeof createRelayWebSocketHandler> {
    if (!this.webSocketHandler) {
      throw new DomainError("mesh_worker_connection_unavailable", "Controller worker connections are not running.");
    }
    return this.webSocketHandler;
  }

  async startRuntime(
    dispatch: (request: Request) => Promise<Response | undefined>,
    options?: {
      onWorkerAuthenticated?: (workerNodeId: string) => void;
    },
  ): Promise<void> {
    const [identity, key, migrationState] = await Promise.all([
      ensureLocalMeshNodeIdentity(),
      getLocalMeshSigningKey(),
      getLocalMeshSigningMigrationState(),
    ]);
    const legacyKey = migrationState.legacy
      ? await getLocalMeshSigningKey({ useLegacy: true })
      : null;
    this.fingerprint = identity.fingerprint;
    const broker = new MeshRelayBroker({
      identity: {
        publicKey: identity.publicKey,
        fingerprint: identity.fingerprint,
        createdAt: identity.createdAt,
        algorithm: migrationState.primary.algorithm,
        sign: (payload) => signPayloadWithKey(payload, key),
        ...(migrationState.legacy && legacyKey ? {
          legacy: {
            publicKey: migrationState.legacy.publicKey,
            fingerprint: migrationState.legacy.fingerprint,
            proof: migrationState.legacy.migrationProof,
            sign: (payload) => signPayloadWithKey(payload, legacyKey),
          },
        } : {}),
      },
      store: new MeshRelayStore(),
      controllerFingerprint: identity.fingerprint,
      onPeerIdentityMigrated: async (role, peerIdentity, proof) => {
        if (role !== "worker") return;
        const workers = await listAllActiveWorkerRegistrations();
        for (const worker of workers) {
          if (
            worker.workerNodeId !== peerIdentity.nodeId
            || worker.workerFingerprint !== proof.previousFingerprint
          ) {
            continue;
          }
          await migrateWorkerSigningKey(worker, {
            publicKey: peerIdentity.publicKey,
            fingerprint: peerIdentity.fingerprint,
          });
        }
      },
      onPeerAuthenticated: (role, peerIdentity, protocolVersion) => {
        if (role !== "worker") return;
        if (protocolVersion >= 9) {
          this.scheduleWorkerMigrationSync(peerIdentity.nodeId);
        }
        options?.onWorkerAuthenticated?.(peerIdentity.nodeId);
      },
    });
    this.broker = broker;
    this.webSocketHandler = createRelayWebSocketHandler(broker);
    const manager = new MeshRelayConnectorManager({
      manageTransport: false,
      socketFactory: createMeshLocalBrokerSocketFactory(broker),
    });
    this.manager = manager;
    manager.start({
      config: {
        relayUrl: LOCAL_BROKER_ORIGIN,
        relayFingerprint: identity.fingerprint,
        role: "controller",
        protocolVersion: MESH_PROTOCOL_VERSION,
      },
      dispatch,
      refreshProtocol: async () => MESH_PROTOCOL_VERSION,
      onAuthenticated: () => {
        this.synchronizeAuthorization();
      },
    });
    this.unsubscribe = meshStateEventEmitter.subscribe((event) => {
      if (event.reason !== "health") this.synchronizeAuthorization();
    });
    setMeshOutboundTransport(createMeshStreamPeerTransport((route) => {
      if (!isMeshOutboundRoute(route)) throw new DomainError("mesh_transport_route_invalid", "An outbound worker route is required.");
      return manager.resolveConnector({
        kind: "relay",
        relayUrl: LOCAL_BROKER_ORIGIN,
        relayFingerprint: identity.fingerprint,
        targetNodeId: route.targetNodeId,
      });
    }));
    try {
      await manager.waitUntilConnected();
      await this.authorizationUpdate;
    } catch (error) {
      await this.stopRuntime();
      throw error;
    }
  }

  private synchronizeAuthorization(): void {
    const manager = this.manager;
    const fingerprint = this.fingerprint;
    if (!manager || !fingerprint) return;
    this.authorizationUpdate = this.refresh.then(async () => {
      if (this.manager !== manager || manager.status !== "connected") return;
      const workers = await listControllerWorkerTransportIdentities({
        relayUrl: LOCAL_BROKER_ORIGIN,
        relayFingerprint: fingerprint,
        directOutbound: true,
      });
      if (this.manager !== manager || manager.status !== "connected") return;
      await manager.replaceAuthorization(workers);
    });
    this.refresh = this.authorizationUpdate.catch((error: unknown) => {
      log.error("Outbound worker authorization could not be synchronized", { error: String(error) });
      manager.closeCurrentConnection(1011, "Worker authorization synchronization failed");
    });
  }

  private scheduleWorkerMigrationSync(workerNodeId: string): void {
    if (this.migrationSyncs.has(workerNodeId)) return;
    const broker = this.broker;
    const task = (async () => {
      const localState = await getLocalMeshSigningMigrationState();
      const workers = (await listAllActiveWorkerRegistrations()).filter(
        (worker) =>
          worker.workerNodeId === workerNodeId
          && isMeshOutboundRoute(worker.route)
          && needsMeshWorkerMigrationSync(worker, localState.primary.fingerprint),
      );
      for (const worker of workers) {
        if (this.broker !== broker) return;
        try {
          await discoverMeshWorkerGeneration(worker);
        } catch (error) {
          log.warn("Automatic worker P-384 migration sync failed", {
            workerNodeId: worker.workerNodeId,
            error: String(error),
          });
        }
      }
      if (this.broker === broker) {
        const refreshed = await getLocalMeshSigningMigrationState();
        if (!refreshed.legacy) {
          broker?.clearLegacyIdentity();
        }
      }
    })().finally(() => {
      if (this.migrationSyncs.get(workerNodeId) === task) {
        this.migrationSyncs.delete(workerNodeId);
      }
    });
    this.migrationSyncs.set(workerNodeId, task);
  }

  async stopRuntime(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.migrationSyncs.clear();
    setMeshOutboundTransport(null);
    const manager = this.manager;
    this.manager = undefined;
    try {
      await this.refresh;
      await manager?.stop();
    } finally {
      this.broker?.stop();
      // Physical socket close callbacks still use this broker-bound handler.
      this.broker = undefined;
      this.fingerprint = undefined;
    }
  }
}

export const controllerWorkerConnectionService = new ControllerWorkerConnectionService();
