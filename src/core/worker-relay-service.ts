/**
 * Worker-owned persistent outbound connection lifecycle.
 */

import { watch, type FSWatcher } from "node:fs";
import { createLogger } from "@pablozaiden/webapp/server";
import { isMeshOutboundRoute, type MeshControllerGrant, type MeshOutboundPeerRoute, type MeshRelayPeerRoute } from "@/shared/mesh";
import { normalizeMeshRelayOrigin } from "@/shared/mesh-relay";
import { getDataDir } from "../persistence/database";
import {
  listControllerGrants,
  MESH_GRANTS_STAMP_FILENAME,
  migrateControllerGrantRelayFingerprint,
  migrateControllerGrantSigningKey,
} from "../persistence/mesh";
import { isValidSigningKeyMigrationProof } from "../lib/key-algorithms";
import { DomainError } from "../domain/domain-error";
import { MeshRelayConnectorManager } from "./mesh-relay-connector-manager";
import { requireMeshRuntimeRole } from "./mesh-runtime";
import { discoverMeshEnrollmentTarget } from "./mesh-target-discovery";
import { negotiateMeshDescriptorGeneration } from "./mesh-protocol-version";
import { MESH_PROTOCOL_VERSION, meshTransportProtocolVersions } from "@/shared/mesh-protocol";
import { createMeshTlsFetch, openMeshDirectSocket, setMeshOutboundTransport } from "./mesh-peer-transport";
import { sameMeshTlsTrust } from "./mesh-tls-trust";
import { refreshControllerTlsPin } from "./mesh-tls-rotation";
import { createMeshStreamPeerTransport } from "./mesh-relay-transport";

type RelayDispatch = (request: Request) => Promise<Response | undefined>;

const log = createLogger("core:worker-relay-service");
const GRANT_REFRESH_INTERVAL_MS = 5_000;

function activeRelayGrant(
  grants: MeshControllerGrant[],
): { grant: MeshControllerGrant; route: MeshRelayPeerRoute } | null {
  const relayed = grants.flatMap((grant) => (
    grant.grantStatus === "active" && grant.controllerRoute?.kind === "relay"
      ? [{ grant, route: grant.controllerRoute }]
      : []
  ));
  if (relayed.length === 0) {
    return null;
  }
  const first = relayed[0]!;
  try {
    normalizeMeshRelayOrigin(first.route.relayUrl);
  } catch (error) {
    throw new DomainError(
      "mesh_worker_relay_url_invalid",
      "The active worker relay must use HTTPS.",
      { cause: error },
    );
  }
  for (const candidate of relayed) {
    try {
      normalizeMeshRelayOrigin(candidate.route.relayUrl);
    } catch (error) {
      throw new DomainError(
        "mesh_worker_relay_url_invalid",
        "The active worker relay must use HTTPS.",
        { cause: error },
      );
    }
    if (
      candidate.grant.controllerNodeId !== first.grant.controllerNodeId
      || candidate.route.targetNodeId !== first.route.targetNodeId
      || candidate.route.relayUrl !== first.route.relayUrl
      || candidate.route.relayFingerprint !== first.route.relayFingerprint
    ) {
      throw new DomainError(
        "mesh_worker_relay_grants_inconsistent",
        "Active relay controller grants disagree on the relay or target controller.",
      );
    }
  }
  if (first.route.targetNodeId !== first.grant.controllerNodeId) {
    throw new DomainError(
      "mesh_worker_relay_grants_inconsistent",
      "The active relay route targets a different controller than its grant.",
    );
  }
  return first;
}

export class WorkerRelayService {
  private dispatch?: RelayDispatch;
  private lifecycle = Promise.resolve();
  private refreshTimer?: ReturnType<typeof setInterval>;
  private grantWatcher?: FSWatcher;
  private periodicRefresh?: Promise<void>;
  private refreshQueued = false;
  private readonly directManagers = new Map<string, {
    manager: MeshRelayConnectorManager;
    endpoint: string;
    fingerprint: string;
    route: MeshOutboundPeerRoute;
  }>();

  constructor(
    private readonly manager: MeshRelayConnectorManager =
      new MeshRelayConnectorManager(),
  ) {}

  private scheduleRefresh(): void {
    if (!this.dispatch) return;
    if (this.periodicRefresh) {
      this.refreshQueued = true;
      return;
    }
    const refresh = this.refresh().catch((error: unknown) => {
      log.error("Worker outbound grants could not be refreshed", {
        error: String(error),
      });
    }).finally(() => {
      if (this.periodicRefresh === refresh) {
        this.periodicRefresh = undefined;
      }
      if (this.refreshQueued) {
        this.refreshQueued = false;
        this.scheduleRefresh();
      }
    });
    this.periodicRefresh = refresh;
  }

  async startRuntime(dispatch: RelayDispatch): Promise<void> {
    await this.runLifecycle(async () => {
      requireMeshRuntimeRole("worker");
      this.dispatch = dispatch;
      try {
        await this.reconcile();
        clearInterval(this.refreshTimer);
        this.grantWatcher?.close();
        this.grantWatcher = undefined;
        // CLI enrollment persists grants in another process; watch the stamp file for
        // immediate pickup and retain the periodic timer as a cross-platform fallback.
        try {
          this.grantWatcher = watch(getDataDir(), (_event, filename) => {
            if (!filename || filename === MESH_GRANTS_STAMP_FILENAME) {
              this.scheduleRefresh();
            }
          });
          this.grantWatcher.on("error", () => {
            this.grantWatcher?.close();
            this.grantWatcher = undefined;
          });
          this.grantWatcher.unref?.();
        } catch {
          this.grantWatcher = undefined;
        }
        this.refreshTimer = setInterval(() => {
          this.scheduleRefresh();
        }, GRANT_REFRESH_INTERVAL_MS);
        this.refreshTimer.unref();
      } catch (error) {
        await this.stopConnections();
        log.error("Worker relay runtime could not be started", {
          error: String(error),
        });
        throw error;
      }
    });
  }

  async refresh(): Promise<void> {
    await this.runLifecycle(async () => {
      if (!this.dispatch) {
        return;
      }
      requireMeshRuntimeRole("worker");
      await this.reconcile();
    });
  }

  async assertRouteCompatible(
    controllerNodeId: string,
    route: MeshRelayPeerRoute,
  ): Promise<void> {
    const selected = activeRelayGrant(await listControllerGrants());
    if (
      selected
      && selected.grant.controllerNodeId !== controllerNodeId
    ) {
      throw new DomainError(
        "mesh_worker_relay_grants_inconsistent",
        "A worker may have only one active relay controller association.",
      );
    }
    if (route.targetNodeId !== controllerNodeId) {
      throw new DomainError(
        "mesh_worker_relay_grants_inconsistent",
        "The relay route must target the controller that owns the grant.",
      );
    }
  }

  async stopRuntime(): Promise<void> {
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    this.grantWatcher?.close();
    this.grantWatcher = undefined;
    this.refreshQueued = false;
    await this.runLifecycle(async () => {
      await this.stopConnections();
      this.dispatch = undefined;
    });
  }

  private async reconcile(): Promise<void> {
    const grants = await listControllerGrants();
    await this.reconcileDirect(grants);
    const selected = activeRelayGrant(grants);
    if (!selected) {
      await this.manager.stop();
      return;
    }
    let currentRelayFingerprint = selected.route.relayFingerprint;
    let currentControllerFingerprint = selected.grant.controllerFingerprint;
    const refreshProtocol = async () => {
      const discovered = await discoverMeshEnrollmentTarget(selected.route.relayUrl);
      if (discovered.descriptor.role !== "relay") {
        throw new DomainError("mesh_worker_relay_grants_inconsistent", "Relay discovery does not match the enrolled controller route.");
      }
      const version = negotiateMeshDescriptorGeneration(discovered.descriptor, meshTransportProtocolVersions(selected.route.relayUrl));
      if (!version) throw new DomainError("mesh_execution_protocol_mismatch", "The worker and relay have no supported generation.");
      if (discovered.descriptor.fingerprint !== currentRelayFingerprint) {
        const relayMigrated = version >= 9
          && discovered.descriptor.signingKeyMigration !== undefined
          && isValidSigningKeyMigrationProof(discovered.descriptor.signingKeyMigration, {
            scope: "mesh-relay",
            nodeId: "relay",
            previousFingerprint: currentRelayFingerprint,
            nextFingerprint: discovered.descriptor.fingerprint,
            nextPublicKey: discovered.descriptor.publicKey,
          });
        if (!relayMigrated) {
          throw new DomainError("mesh_worker_relay_grants_inconsistent", "Relay discovery does not match the enrolled controller route.");
        }
        await migrateControllerGrantRelayFingerprint(
          selected.grant.controllerNodeId,
          currentRelayFingerprint,
          discovered.descriptor.fingerprint,
        );
        currentRelayFingerprint = discovered.descriptor.fingerprint;
        selected.route.relayFingerprint = currentRelayFingerprint;
      }
      if (discovered.descriptor.controllerFingerprint !== currentControllerFingerprint) {
        const controllerProof = discovered.descriptor.controllerSigningKeyMigration;
        const controllerMigrated = version >= 9
          && controllerProof !== undefined
          && isValidSigningKeyMigrationProof(controllerProof, {
            scope: "mesh-node",
            nodeId: selected.grant.controllerNodeId,
            previousPublicKey: selected.grant.controllerPublicKey,
            previousFingerprint: currentControllerFingerprint,
            nextFingerprint: discovered.descriptor.controllerFingerprint,
          });
        if (!controllerMigrated) {
          throw new DomainError("mesh_worker_relay_grants_inconsistent", "Relay discovery does not match the enrolled controller route.");
        }
        await migrateControllerGrantSigningKey(selected.grant, {
          publicKey: controllerProof.nextPublicKey,
          fingerprint: discovered.descriptor.controllerFingerprint,
        });
        currentControllerFingerprint = discovered.descriptor.controllerFingerprint;
        selected.grant.controllerFingerprint = currentControllerFingerprint;
        selected.grant.controllerPublicKey = controllerProof.nextPublicKey;
      }
      if (
        discovered.descriptor.controllerNodeId !== null
        && discovered.descriptor.controllerNodeId !== selected.grant.controllerNodeId
      ) {
        throw new DomainError("mesh_worker_relay_grants_inconsistent", "Relay discovery does not match the enrolled controller route.");
      }
      return { protocolVersion: version, relayFingerprint: currentRelayFingerprint };
    };
    const expected = {
      relayUrl: selected.route.relayUrl,
      relayFingerprint: currentRelayFingerprint,
      role: "worker" as const,
      targetNodeId: selected.grant.controllerNodeId,
      // Only a seed: the manager discovers the version before opening a socket.
      protocolVersion: selected.grant.controllerNegotiatedProtocolVersion ?? MESH_PROTOCOL_VERSION,
    };
    const active = this.manager.activeConfig;
    if (
      active
      && active.relayUrl === expected.relayUrl
      && active.relayFingerprint === expected.relayFingerprint
      && active.role === expected.role
      && active.targetNodeId === expected.targetNodeId
    ) {
      return;
    }
    await this.manager.stop();
    this.manager.start({
      config: expected,
      refreshProtocol,
      dispatch: this.dispatch!,
      shouldMaintain: async () => {
        const current = activeRelayGrant(await listControllerGrants());
        return current !== null
          && current.grant.controllerNodeId === selected.grant.controllerNodeId
          && current.route.relayUrl === selected.route.relayUrl
          && current.route.relayFingerprint === currentRelayFingerprint
          && current.route.targetNodeId === expected.targetNodeId;
      },
    });
  }

  private async reconcileDirect(grants: MeshControllerGrant[]): Promise<void> {
    const active = grants.filter((grant) => grant.grantStatus === "active" && isMeshOutboundRoute(grant.controllerRoute));
    for (const [id, runtime] of this.directManagers) {
      const grant = active.find((candidate) => candidate.controllerNodeId === id);
      if (!runtime.manager.activeConfig || !grant || !isMeshOutboundRoute(grant.controllerRoute)
        || grant.controllerRoute.endpoint !== runtime.endpoint
        || grant.controllerFingerprint !== runtime.fingerprint
        || !sameMeshTlsTrust(grant.controllerRoute, runtime.route)) {
        await runtime.manager.stop();
        this.directManagers.delete(id);
      }
    }
    for (const grant of active) {
      const route = grant.controllerRoute;
      if (!isMeshOutboundRoute(route)) continue;
      if (route.targetNodeId !== grant.controllerNodeId) {
        throw new DomainError("mesh_enrollment_controller_mismatch", "The outbound route targets a different controller than its grant.");
      }
      if (this.directManagers.has(grant.controllerNodeId)) continue;
      const manager = new MeshRelayConnectorManager({
        manageTransport: false,
        socketFactory: (url) => openMeshDirectSocket(route, url),
      });
      const runtimeEntry = {
        manager, endpoint: route.endpoint, fingerprint: grant.controllerFingerprint, route,
      };
      this.directManagers.set(grant.controllerNodeId, runtimeEntry);
      manager.start({
        config: {
          relayUrl: route.endpoint, relayFingerprint: grant.controllerFingerprint,
          role: "worker", targetNodeId: grant.controllerNodeId,
          protocolVersion: grant.controllerNegotiatedProtocolVersion ?? MESH_PROTOCOL_VERSION,
        },
        dispatch: this.dispatch!,
        refreshProtocol: async () => {
          await refreshControllerTlsPin(grant);
          const discovered = await discoverMeshEnrollmentTarget(route.endpoint, {
            fetchFn: createMeshTlsFetch(route.endpoint, route.tlsCertificate ?? undefined),
          });
          if (discovered.descriptor.role !== "controller"
            || discovered.descriptor.outboundWorker !== 1
            || discovered.descriptor.nodeId !== grant.controllerNodeId) {
            throw new DomainError("mesh_enrollment_controller_mismatch", "Controller discovery does not match the outbound worker grant.");
          }
          if (
            discovered.descriptor.fingerprint !== grant.controllerFingerprint
            || discovered.descriptor.publicKey !== grant.controllerPublicKey
          ) {
            const migrated = discovered.negotiatedProtocolVersion >= 9
              && discovered.descriptor.signingKeyMigration !== undefined
              && isValidSigningKeyMigrationProof(discovered.descriptor.signingKeyMigration, {
                scope: "mesh-node",
                nodeId: grant.controllerNodeId,
                previousPublicKey: grant.controllerPublicKey,
                previousFingerprint: grant.controllerFingerprint,
                nextFingerprint: discovered.descriptor.fingerprint,
                nextPublicKey: discovered.descriptor.publicKey,
              });
            if (!migrated) {
              throw new DomainError("mesh_enrollment_controller_mismatch", "Controller discovery does not match the outbound worker grant.");
            }
            await migrateControllerGrantSigningKey(grant, {
              publicKey: discovered.descriptor.publicKey,
              fingerprint: discovered.descriptor.fingerprint,
            });
            grant.controllerPublicKey = discovered.descriptor.publicKey;
            grant.controllerFingerprint = discovered.descriptor.fingerprint;
            runtimeEntry.fingerprint = discovered.descriptor.fingerprint;
          }
          return {
            protocolVersion: discovered.negotiatedProtocolVersion,
            relayFingerprint: grant.controllerFingerprint,
          };
        },
        shouldMaintain: async () => (await listControllerGrants()).some((candidate) => (
          candidate.grantStatus === "active" && candidate.controllerNodeId === grant.controllerNodeId
          && candidate.controllerFingerprint === runtimeEntry.fingerprint
          && isMeshOutboundRoute(candidate.controllerRoute)
          && candidate.controllerRoute.endpoint === route.endpoint
          && sameMeshTlsTrust(candidate.controllerRoute, route)
        )),
      });
    }
    setMeshOutboundTransport(this.directManagers.size ? createMeshStreamPeerTransport((route) => {
      if (!isMeshOutboundRoute(route)) throw new DomainError("mesh_transport_route_invalid", "An outbound controller route is required.");
      const runtime = this.directManagers.get(route.targetNodeId);
      if (!runtime || runtime.endpoint !== route.endpoint || !sameMeshTlsTrust(runtime.route, route)) {
        throw new DomainError("mesh_worker_connection_unavailable", "The outbound controller connection is not available.");
      }
      return runtime.manager.resolveConnector({
        kind: "relay", targetNodeId: route.targetNodeId,
        relayUrl: runtime.endpoint, relayFingerprint: runtime.fingerprint,
      });
    }) : null);
  }

  private async stopConnections(): Promise<void> {
    setMeshOutboundTransport(null);
    await Promise.all([
      this.manager.stop(),
      ...[...this.directManagers.values()].map((runtime) => runtime.manager.stop()),
    ]);
    this.directManagers.clear();
  }

  private async runLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycle;
    let release!: () => void;
    this.lifecycle = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

export const workerRelayService = new WorkerRelayService();
