/**
 * Controller-owned relay pairing and persistent connection lifecycle.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import {
  ControllerRelayNameSchema,
  MeshRelayWellKnownDescriptorSchema,
  type ControllerRelayPairingStatus,
  type ControllerRelayStatusItem,
} from "@/contracts/schemas/mesh-relay";
import {
  MESH_RELAY_DESCRIPTOR_PATH,
  MESH_RELAY_WORKSPACE_CLIENT_VERSION,
  normalizeMeshRelayOrigin,
  type MeshRelayPeerIdentity,
  type MeshRelayWellKnownDescriptor,
} from "@/shared/mesh-relay";
import {
  isSupportedMeshProtocolVersion, MESH_PROTOCOL_VERSION, MESH_PROTOCOL_VERSIONS_HEADER,
  meshTransportProtocolVersions, serializeMeshProtocolVersions, type MeshProtocolVersion,
} from "@/shared/mesh-protocol";
import { normalizeMeshEnrollmentTarget } from "./mesh-target-discovery";
import type { MeshEnrollmentRoute } from "@/contracts/schemas/mesh";
import type { MeshRelayPeerRoute } from "@/shared/mesh";
import { listAllActiveWorkerRegistrations } from "../persistence/mesh";
import {
  confirmControllerRelayControllerKey,
  deleteControllerRelayPairing,
  getControllerRelayPairing,
  getPrimaryControllerRelayPairing,
  InconsistentMeshWorkerIdentityError,
  listControllerWorkerTransportIdentities,
  listControllerRelayPairings,
  migrateControllerRelaySigningKey,
  restoreControllerRelayPairing,
  saveControllerRelayPairing,
  setPrimaryControllerRelayPairing,
  type ControllerRelayPairing,
} from "../persistence/controller-relay-pairing";
import {
  ensureLocalMeshNodeIdentity,
  getLocalMeshSigningMigrationState,
  maybeDiscardLocalLegacyMeshSigningKey,
} from "../persistence/mesh-node-identity";
import { isValidSigningKeyMigrationProof } from "../lib/key-algorithms";
import { DomainError } from "../domain/domain-error";
import { meshStateEventEmitter } from "./event-emitter";
import {
  MeshRelayConnector,
  validateMeshRelayAuthorization,
} from "./mesh-relay-connector";
import {
  createMeshNodeRelayConnector,
  type MeshNodeRelayConnectorOptions as MeshRelayConnectorOptions,
} from "./mesh-relay-node-connector";
import { MeshRelayStreamError } from "./mesh-relay-errors";
import {
  MeshRelayConnectorManager,
} from "./mesh-relay-connector-manager";
import { setMeshRelayTransport } from "./mesh-peer-transport";
import { createMeshRelayPeerTransport } from "./mesh-relay-transport";
import { requireMeshRuntimeRole } from "./mesh-runtime";
import { negotiateMeshDescriptorGeneration } from "./mesh-protocol-version";
import { needsMeshWorkerMigrationSync } from "./mesh-identity-migration";
import { discoverMeshWorkerGeneration } from "./mesh-worker-generation";
import type { MeshRelayInboundOptions } from "./mesh-relay-inbound";

const log = createLogger("core:controller-relay-service");

export const CONTROLLER_RELAY_DESCRIPTOR_TIMEOUT_MS = 10_000;
export const CONTROLLER_RELAY_DESCRIPTOR_MAX_BYTES = 64 * 1024;
export const CONTROLLER_RELAY_CONNECTION_TIMEOUT_MS = 30_000;
export const RELAY_CONTROLLER_FINGERPRINT_ENV =
  "CLANKY_RELAY_CONTROLLER_FINGERPRINT";

export type ControllerRelayStatus = ControllerRelayPairingStatus;

export interface MeshEnrollmentInvitationTarget {
  route: MeshEnrollmentRoute;
  target: string;
  relay?: {
    relayUrl: string;
    relayFingerprint: string;
  };
}

export interface ControllerRelayServiceOptions {
  fetchFn?: typeof fetch;
  manager?: MeshRelayConnectorManager;
  createConnector?(options: MeshRelayConnectorOptions): MeshRelayConnector;
  descriptorTimeoutMs?: number;
  descriptorMaxBytes?: number;
}

export interface ControllerRelayRuntimeOptions {
  onAuthenticated?(): void;
  onReady?(): Promise<void>;
  openWorkspaceClientSocket?: MeshRelayInboundOptions["openWorkspaceClientSocket"];
}

type RelayDispatch = (request: Request) => Promise<Response | undefined>;

interface AuthorizationWaiter {
  resolve(): void;
  reject(error: unknown): void;
  timer: ReturnType<typeof setTimeout>;
}

interface ControllerRelayRuntime {
  manager: MeshRelayConnectorManager;
  authorizationDirty: boolean;
  authorizationRefresh?: Promise<void>;
  authorizationWaiters: Set<AuthorizationWaiter>;
  runtimeError: ControllerRelayStatusItem["runtimeError"];
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new DomainError(
      "mesh_relay_descriptor_too_large",
      "The Mesh relay descriptor exceeds the allowed size.",
    );
  }
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new DomainError(
          "mesh_relay_descriptor_too_large",
          "The Mesh relay descriptor exceeds the allowed size.",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

function pairingStatus(
  pairing: ControllerRelayPairing,
  connected: boolean,
  runtimeError: ControllerRelayStatusItem["runtimeError"],
): ControllerRelayStatusItem {
  return {
    name: pairing.name,
    isPrimary: pairing.isPrimary,
    relayUrl: pairing.relayUrl,
    relayFingerprint: pairing.relayFingerprint,
    connected,
    runtimeError,
    pairedAt: pairing.pairedAt,
    updatedAt: pairing.updatedAt,
    relayBinaryVersion: pairing.relayBinaryVersion,
    relaySupportedProtocolVersions: pairing.relaySupportedProtocolVersions,
    relayPreferredProtocolVersion: pairing.relayPreferredProtocolVersion,
    relayNegotiatedProtocolVersion: isSupportedMeshProtocolVersion(pairing.relayNegotiatedProtocolVersion)
      ? pairing.relayNegotiatedProtocolVersion : null,
  };
}

export class ControllerRelayService {
  private readonly runtimes = new Map<string, ControllerRelayRuntime>();
  private dispatch?: RelayDispatch;
  private unsubscribeMesh?: () => void;
  private lifecycle = Promise.resolve();
  private usedInjectedManager = false;
  private onAuthenticated?: () => void;
  private onReady?: () => Promise<void>;
  private openWorkspaceClientSocket?: MeshRelayInboundOptions["openWorkspaceClientSocket"];
  private workspaceClients?: (
    route: { relayUrl: string; relayFingerprint: string },
  ) => MeshRelayPeerIdentity[] | Promise<MeshRelayPeerIdentity[]>;

  constructor(private readonly options: ControllerRelayServiceOptions = {}) {}

  configureWorkspaceClients(
    provider: (
      route: { relayUrl: string; relayFingerprint: string },
    ) => MeshRelayPeerIdentity[] | Promise<MeshRelayPeerIdentity[]>,
  ): void {
    this.workspaceClients = provider;
  }

  async synchronizeWorkspaceClients(): Promise<void> {
    await Promise.all([...this.runtimes.values()].map(async (runtime) => {
      if (runtime.manager.status !== "connected") return;
      this.requestAuthorizationRefresh(runtime);
      await this.waitUntilAuthorizationSynchronized(
        runtime,
        CONTROLLER_RELAY_CONNECTION_TIMEOUT_MS,
      );
    }));
  }

  async assertWorkspaceClientSupport(route: {
    relayUrl: string;
    relayFingerprint: string;
  }): Promise<void> {
    const descriptor = await this.fetchDescriptor(route.relayUrl);
    const [identity, signingState] = await Promise.all([
      ensureLocalMeshNodeIdentity(),
      getLocalMeshSigningMigrationState(),
    ]);
    const controllerMatches = descriptor.controllerFingerprint === identity.fingerprint
      || (signingState.legacy !== null && descriptor.controllerFingerprint === signingState.legacy.fingerprint);
    if (descriptor.fingerprint !== route.relayFingerprint
      || !controllerMatches
      || descriptor.controllerNodeId !== identity.nodeId
      || descriptor.workspaceClientVersion !== MESH_RELAY_WORKSPACE_CLIENT_VERSION) {
      throw new DomainError(
        "collaboration_relay_incompatible",
        "The selected relay does not support workspace clients for this controller.",
      );
    }
  }

  async getStatus(): Promise<ControllerRelayStatus> {
    requireMeshRuntimeRole("controller");
    const identity = await ensureLocalMeshNodeIdentity();
    const pairings = await listControllerRelayPairings();
    return {
      controllerFingerprint: identity.fingerprint,
      bootstrapEnvironment:
        `${RELAY_CONTROLLER_FINGERPRINT_ENV}=${identity.fingerprint}`,
      primaryName: pairings.find((pairing) => pairing.isPrimary)?.name ?? null,
      relays: pairings.map((pairing) => {
        const runtime = this.runtimes.get(pairing.name);
        return pairingStatus(
          pairing,
          runtime?.manager.status === "connected",
          runtime?.runtimeError ?? null,
        );
      }),
    };
  }

  async resolveEnrollmentInvitationTarget(
    route: MeshEnrollmentRoute,
    directTarget: string,
    relayName?: string,
  ): Promise<MeshEnrollmentInvitationTarget> {
    requireMeshRuntimeRole("controller");
    if (route === "direct") {
      if (relayName !== undefined) {
        throw new DomainError(
          "mesh_relay_name_invalid",
          "A relay can only be selected for a relay enrollment.",
        );
      }
      return { route, target: normalizeMeshEnrollmentTarget(directTarget) };
    }
    const pairing = relayName === undefined
      ? await getPrimaryControllerRelayPairing()
      : await getControllerRelayPairing(this.normalizeRelayName(relayName));
    if (!pairing) {
      throw new DomainError(
        relayName === undefined ? "mesh_relay_not_paired" : "mesh_relay_not_found",
        relayName === undefined
          ? "Select a primary relay before creating a relay enrollment invitation."
          : "The selected controller relay is not paired.",
      );
    }
    const [identity, signingState] = await Promise.all([
      ensureLocalMeshNodeIdentity(),
      getLocalMeshSigningMigrationState(),
    ]);
    const validControllerFingerprint = pairing.controllerFingerprint === identity.fingerprint
      || (signingState.legacy !== null && pairing.controllerFingerprint === signingState.legacy.fingerprint);
    if (
      pairing.controllerNodeId !== identity.nodeId
      || !validControllerFingerprint
    ) {
      throw new DomainError(
        "mesh_relay_controller_identity_changed",
        "The persisted relay pairing belongs to a different controller identity.",
      );
    }
    return {
      route,
      target: pairing.relayUrl,
      relay: {
        relayUrl: pairing.relayUrl,
        relayFingerprint: pairing.relayFingerprint,
      },
    };
  }

  async getDedicatedWorkerEnrollmentRoute(): Promise<MeshEnrollmentRoute> {
    requireMeshRuntimeRole("controller");
    return await getPrimaryControllerRelayPairing() ? "relay" : "direct";
  }

  async assertEnrollmentRelayRoute(route: {
    relayUrl: string;
    relayFingerprint: string;
  }): Promise<ControllerRelayPairing> {
    requireMeshRuntimeRole("controller");
    const pairing = (await listControllerRelayPairings()).find(
      (candidate) => candidate.relayUrl === route.relayUrl
        && candidate.relayFingerprint === route.relayFingerprint,
    );
    if (!pairing) {
      throw new DomainError(
        "mesh_enrollment_relay_mismatch",
        "The enrollment relay route does not match a controller pairing.",
      );
    }
    return pairing;
  }

  async pair(name: string, relayUrl: string): Promise<ControllerRelayStatus> {
    return await this.runLifecycle(async () => {
      requireMeshRuntimeRole("controller");
      name = this.normalizeRelayName(name);
      const normalizedRelayUrl = this.normalizeRelayUrl(relayUrl);
      const [identity, signingState] = await Promise.all([
        ensureLocalMeshNodeIdentity(),
        getLocalMeshSigningMigrationState(),
      ]);
      const descriptor = await this.fetchDescriptor(normalizedRelayUrl);
      const validController = descriptor.controllerFingerprint === identity.fingerprint
        || (signingState.legacy !== null && descriptor.controllerFingerprint === signingState.legacy.fingerprint);
      if (!validController) {
        throw new DomainError(
          "mesh_relay_controller_mismatch",
          "The relay is configured for a different controller fingerprint.",
        );
      }
      if ((await listControllerRelayPairings()).some((pairing) => (
        pairing.name !== name
        && (
          pairing.relayUrl === normalizedRelayUrl
          || pairing.relayFingerprint === descriptor.fingerprint
        )
      ))) {
        throw new DomainError(
          "mesh_relay_already_paired",
          "The relay is already paired under another name.",
        );
      }

      const connectorFactory = this.options.createConnector
        ?? createMeshNodeRelayConnector;
      const connector = connectorFactory({
        config: {
          relayUrl: normalizedRelayUrl,
          relayFingerprint: descriptor.fingerprint,
          role: "controller",
          protocolVersion: descriptor.negotiatedProtocolVersion,
        },
      });
      try {
        await connector.connect();
      } catch (error) {
        throw new DomainError(
          "mesh_relay_pairing_auth_failed",
          "The controller could not authenticate with the relay.",
          { cause: error },
        );
      } finally {
        connector.close(1000, "Controller relay pairing authentication complete");
      }

      const previousPairing = await getControllerRelayPairing(name);
      const confirmedFingerprint = descriptor.negotiatedProtocolVersion >= 9
        ? identity.fingerprint
        : descriptor.controllerFingerprint;
      const pairing = await saveControllerRelayPairing({
        name,
        relayUrl: normalizedRelayUrl,
        relayPublicKey: descriptor.publicKey,
        relayFingerprint: descriptor.fingerprint,
        controllerNodeId: identity.nodeId,
        controllerFingerprint: confirmedFingerprint,
        controllerKeyConfirmedFingerprint: confirmedFingerprint,
        relayBinaryVersion: descriptor.binaryVersion,
        relaySupportedProtocolVersions: descriptor.supportedProtocolVersions,
        relayPreferredProtocolVersion: descriptor.preferredProtocolVersion,
        relayNegotiatedProtocolVersion: descriptor.negotiatedProtocolVersion,
      });
      const runtime = this.dispatch ? this.getOrCreateRuntime(name) : undefined;
      if (runtime) {
        runtime.runtimeError = null;
      }
      if (this.dispatch) {
        try {
          await this.restartManager(runtime!, pairing, true);
        } catch (error) {
          await this.stopManager(runtime!);
          if (previousPairing) {
            await restoreControllerRelayPairing(previousPairing);
            try {
              await this.restartManager(runtime!, previousPairing, false);
            } catch (restoreError) {
              this.setRuntimeError(runtime!, restoreError);
              log.error("Previous controller relay runtime could not be restored", {
                relayName: name,
                error: String(restoreError),
              });
            }
          } else {
            await deleteControllerRelayPairing(name);
            this.runtimes.delete(name);
          }
          throw error;
        }
      }
      return await this.getStatus();
    });
  }

  async unpair(name: string): Promise<ControllerRelayStatus> {
    return await this.runLifecycle(async () => {
      requireMeshRuntimeRole("controller");
      name = this.normalizeRelayName(name);
      if (!(await getControllerRelayPairing(name))) {
        throw new DomainError("mesh_relay_not_found", "The controller relay is not paired.");
      }
      const runtime = this.runtimes.get(name);
      if (runtime) {
        await this.stopManager(runtime);
        this.runtimes.delete(name);
      }
      await deleteControllerRelayPairing(name);
      await maybeDiscardLocalLegacyMeshSigningKey();
      return await this.getStatus();
    });
  }

  async selectPrimary(name: string): Promise<ControllerRelayStatus> {
    return await this.runLifecycle(async () => {
      requireMeshRuntimeRole("controller");
      name = this.normalizeRelayName(name);
      if (!(await setPrimaryControllerRelayPairing(name))) {
        throw new DomainError("mesh_relay_not_found", "The controller relay is not paired.");
      }
      return await this.getStatus();
    });
  }

  async startRuntime(
    dispatch: RelayDispatch,
    options: ControllerRelayRuntimeOptions = {},
  ): Promise<void> {
    await this.runLifecycle(async () => {
      requireMeshRuntimeRole("controller");
      this.dispatch = dispatch;
      this.onAuthenticated = options.onAuthenticated;
      this.onReady = options.onReady;
      this.openWorkspaceClientSocket = options.openWorkspaceClientSocket;
      this.unsubscribeMesh ??= meshStateEventEmitter.subscribe((event) => {
        if (event.reason === "health") {
          return;
        }
        this.requestRuntimeRefresh();
      });
      setMeshRelayTransport(createMeshRelayPeerTransport(
        (route) => this.resolveConnector(route),
      ));
      for (const pairing of await listControllerRelayPairings()) {
        const runtime = this.getOrCreateRuntime(pairing.name);
        try {
          await this.restartManager(runtime, pairing, false);
        } catch (error) {
          await this.stopManager(runtime);
          this.setRuntimeError(runtime, error);
          log.error("Controller relay runtime could not be started", {
            relayName: pairing.name,
            error: String(error),
          });
        }
      }
    });
  }

  async stopRuntime(): Promise<void> {
    await this.runLifecycle(async () => {
      this.unsubscribeMesh?.();
      this.unsubscribeMesh = undefined;
      await Promise.all(
        [...this.runtimes.values()].map((runtime) => this.stopManager(runtime)),
      );
      this.runtimes.clear();
      this.usedInjectedManager = false;
      setMeshRelayTransport(null);
      this.dispatch = undefined;
      this.onAuthenticated = undefined;
      this.onReady = undefined;
      this.openWorkspaceClientSocket = undefined;
    });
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

  private normalizeRelayUrl(value: string): string {
    try {
      return normalizeMeshRelayOrigin(value);
    } catch (error) {
      throw new DomainError(
        "mesh_relay_url_invalid",
        error instanceof Error
          ? error.message
          : "Relay URL must be a valid HTTPS origin.",
        { cause: error },
      );
    }
  }

  private normalizeRelayName(value: string): string {
    const parsed = ControllerRelayNameSchema.safeParse(value);
    if (!parsed.success) {
      throw new DomainError(
        "mesh_relay_name_invalid",
        "Relay name must use 1-64 letters, numbers, hyphens, or underscores.",
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  private getOrCreateRuntime(name: string): ControllerRelayRuntime {
    const existing = this.runtimes.get(name);
    if (existing) {
      return existing;
    }
    const manager = this.options.manager && !this.usedInjectedManager
      ? this.options.manager
      : new MeshRelayConnectorManager({ manageTransport: false });
    this.usedInjectedManager = true;
    const runtime: ControllerRelayRuntime = {
      manager,
      authorizationDirty: false,
      authorizationWaiters: new Set<AuthorizationWaiter>(),
      runtimeError: null,
    };
    this.runtimes.set(name, runtime);
    return runtime;
  }

  private resolveConnector(route: MeshRelayPeerRoute): MeshRelayConnector {
    const runtime = [...this.runtimes.values()].find((candidate) => {
      const config = candidate.manager.activeConfig;
      return config?.relayUrl === route.relayUrl
        && config.relayFingerprint === route.relayFingerprint;
    });
    if (!runtime) {
      throw new DomainError(
        "mesh_relay_unavailable",
        "No configured Mesh relay connection matches this worker's route.",
      );
    }
    return runtime.manager.resolveConnector(route);
  }

  private async fetchDescriptor(
    relayUrl: string,
  ): Promise<MeshRelayWellKnownDescriptor & { negotiatedProtocolVersion: MeshProtocolVersion }> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.options.descriptorTimeoutMs
        ?? CONTROLLER_RELAY_DESCRIPTOR_TIMEOUT_MS,
    );
    timer.unref?.();
    try {
      const response = await (this.options.fetchFn ?? fetch)(
        new URL(MESH_RELAY_DESCRIPTOR_PATH, `${relayUrl}/`),
        {
          method: "GET",
          headers: {
            accept: "application/json",
            [MESH_PROTOCOL_VERSIONS_HEADER]: serializeMeshProtocolVersions(meshTransportProtocolVersions(relayUrl)),
          },
          signal: controller.signal,
          redirect: "error",
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new DomainError(
          "mesh_relay_descriptor_rejected",
          "The Mesh relay descriptor request was rejected.",
          { details: { status: response.status } },
        );
      }
      let raw: unknown;
      try {
        const body = await readBoundedBody(
          response,
          this.options.descriptorMaxBytes
            ?? CONTROLLER_RELAY_DESCRIPTOR_MAX_BYTES,
        );
        raw = JSON.parse(body) as unknown;
      } catch (error) {
        if (controller.signal.aborted) {
          throw new DomainError(
            "mesh_relay_descriptor_unreachable",
            "The Mesh relay descriptor request timed out.",
            { cause: error },
          );
        }
        if (error instanceof DomainError) {
          throw error;
        }
        throw new DomainError(
          "mesh_relay_descriptor_invalid",
          "The Mesh relay descriptor is not valid JSON.",
          { cause: error },
        );
      }
      const generation = negotiateMeshDescriptorGeneration(raw, meshTransportProtocolVersions(relayUrl));
      if (!generation) throw new DomainError("mesh_relay_descriptor_invalid", "The Mesh relay has no highest mutually supported generation.");
      const parsed = MeshRelayWellKnownDescriptorSchema.safeParse(raw);
      if (!parsed.success) {
        throw new DomainError(
          "mesh_relay_descriptor_invalid",
          "The Mesh relay descriptor is incompatible or invalid.",
          { cause: parsed.error },
        );
      }
      return { ...parsed.data, negotiatedProtocolVersion: generation };
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      throw new DomainError(
        "mesh_relay_descriptor_unreachable",
        "The Mesh relay descriptor could not be reached.",
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async refreshPairingProtocol(
    pairing: ControllerRelayPairing,
  ): Promise<ControllerRelayPairing> {
    const [descriptor, identity, signingState] = await Promise.all([
      this.fetchDescriptor(pairing.relayUrl),
      ensureLocalMeshNodeIdentity(),
      getLocalMeshSigningMigrationState(),
    ]);
    let currentPairing = pairing;
    if (descriptor.fingerprint !== currentPairing.relayFingerprint) {
      const migrated = descriptor.negotiatedProtocolVersion >= 9
        && descriptor.signingKeyMigration !== undefined
        && isValidSigningKeyMigrationProof(descriptor.signingKeyMigration, {
          scope: "mesh-relay",
          nodeId: "relay",
          previousFingerprint: currentPairing.relayFingerprint,
          nextFingerprint: descriptor.fingerprint,
          nextPublicKey: descriptor.publicKey,
        });
      if (!migrated) {
        throw new DomainError(
          "mesh_relay_descriptor_invalid",
          "The discovered Mesh relay does not match the persisted pairing.",
        );
      }
      const updated = await migrateControllerRelaySigningKey(currentPairing.name, {
        relayPublicKey: descriptor.publicKey,
        relayFingerprint: descriptor.fingerprint,
      });
      if (!updated) {
        throw new DomainError("mesh_relay_not_found", "The controller relay is not paired.");
      }
      currentPairing = updated;
      log.info("Migrated paired Mesh relay signing key to P-384", {
        relayName: currentPairing.name,
        newRelayFingerprint: descriptor.fingerprint,
      });
    }
    const validController = descriptor.controllerFingerprint === currentPairing.controllerFingerprint
      || descriptor.controllerFingerprint === identity.fingerprint
      || (signingState.legacy !== null && descriptor.controllerFingerprint === signingState.legacy.fingerprint);
    if (!validController) {
      throw new DomainError(
        "mesh_relay_descriptor_invalid",
        "The discovered Mesh relay does not match the persisted pairing.",
      );
    }
    const metadata = {
      relayBinaryVersion: descriptor.binaryVersion,
      relaySupportedProtocolVersions: descriptor.supportedProtocolVersions,
      relayPreferredProtocolVersion: descriptor.preferredProtocolVersion,
      relayNegotiatedProtocolVersion: descriptor.negotiatedProtocolVersion,
    };
    if (
      currentPairing.relayBinaryVersion === metadata.relayBinaryVersion
      && JSON.stringify(currentPairing.relaySupportedProtocolVersions)
        === JSON.stringify(metadata.relaySupportedProtocolVersions)
      && currentPairing.relayPreferredProtocolVersion
        === metadata.relayPreferredProtocolVersion
      && currentPairing.relayNegotiatedProtocolVersion
        === metadata.relayNegotiatedProtocolVersion
    ) {
      return currentPairing;
    }
    return saveControllerRelayPairing({
      name: currentPairing.name,
      relayUrl: currentPairing.relayUrl,
      relayPublicKey: currentPairing.relayPublicKey,
      relayFingerprint: currentPairing.relayFingerprint,
      controllerNodeId: currentPairing.controllerNodeId,
      controllerFingerprint: currentPairing.controllerFingerprint,
      controllerKeyConfirmedFingerprint: currentPairing.controllerKeyConfirmedFingerprint,
      ...metadata,
    });
  }

  private async restartManager(
    runtime: ControllerRelayRuntime,
    pairing: ControllerRelayPairing,
    waitForConnection: boolean,
  ): Promise<void> {
    await this.stopManager(runtime);
    const relayUrl = this.normalizeRelayUrl(pairing.relayUrl);
    const dispatch = this.dispatch;
    if (!dispatch) {
      return;
    }
    const [identity, signingState] = await Promise.all([
      ensureLocalMeshNodeIdentity(),
      getLocalMeshSigningMigrationState(),
    ]);
    const validController = pairing.controllerFingerprint === identity.fingerprint
      || (signingState.legacy !== null && pairing.controllerFingerprint === signingState.legacy.fingerprint);
    if (
      pairing.controllerNodeId !== identity.nodeId
      || !validController
    ) {
      throw new DomainError(
        "mesh_relay_controller_identity_changed",
        "The persisted relay pairing belongs to a different controller identity.",
      );
    }
    // Validate before connecting so deterministic local snapshot corruption
    // cannot enter the manager's reconnect loop.
    await this.loadAuthorizationWorkers({
      relayUrl,
      relayFingerprint: pairing.relayFingerprint,
    });
    runtime.runtimeError = null;
    runtime.authorizationDirty = true;
    const initialProtocol: MeshProtocolVersion = isSupportedMeshProtocolVersion(
      pairing.relayNegotiatedProtocolVersion,
    ) ? pairing.relayNegotiatedProtocolVersion : MESH_PROTOCOL_VERSION;
    runtime.manager.start({
      config: {
        relayUrl,
        relayFingerprint: pairing.relayFingerprint,
        role: "controller",
        protocolVersion: initialProtocol,
      },
      dispatch,
      openWorkspaceClientSocket: this.openWorkspaceClientSocket,
      refreshProtocol: async () => {
        pairing = await this.refreshPairingProtocol(pairing);
        const protocolVersion: MeshProtocolVersion = isSupportedMeshProtocolVersion(
          pairing.relayNegotiatedProtocolVersion,
        ) ? pairing.relayNegotiatedProtocolVersion : MESH_PROTOCOL_VERSION;
        return {
          protocolVersion,
          relayFingerprint: pairing.relayFingerprint,
        };
      },
      onAuthenticated: () => {
        if ((runtime.manager.activeConfig?.protocolVersion ?? MESH_PROTOCOL_VERSION) >= 9) {
          void confirmControllerRelayControllerKey(pairing.name, identity.fingerprint)
            .then((updated) => {
              if (updated) pairing = updated;
              return maybeDiscardLocalLegacyMeshSigningKey();
            })
            .catch((error: unknown) => {
              log.warn("Failed to confirm controller signing key with relay", {
                relayName: pairing.name,
                error: String(error),
              });
            });
        }
        runtime.authorizationDirty = true;
        this.requestAuthorizationRefresh(runtime);
        try {
          this.onAuthenticated?.();
        } catch (error) {
          log.error("Controller relay authentication callback failed", {
            error: String(error),
          });
        }
      },
    });
    if (waitForConnection) {
      await runtime.manager.waitUntilConnected(CONTROLLER_RELAY_CONNECTION_TIMEOUT_MS);
      this.requestAuthorizationRefresh(runtime);
      await this.waitUntilAuthorizationSynchronized(
        runtime,
        CONTROLLER_RELAY_CONNECTION_TIMEOUT_MS,
      );
    }
  }

  private requestAuthorizationRefresh(runtime: ControllerRelayRuntime): void {
    runtime.authorizationDirty = true;
    if (
      runtime.authorizationRefresh
      || runtime.manager.status !== "connected"
    ) {
      return;
    }
    runtime.authorizationRefresh = this.refreshAuthorization(runtime)
      .finally(() => {
        runtime.authorizationRefresh = undefined;
        if (runtime.authorizationDirty && runtime.manager.status === "connected") {
          this.requestAuthorizationRefresh(runtime);
        } else if (
          !runtime.authorizationDirty
          && runtime.manager.status === "connected"
        ) {
          this.resolveAuthorizationWaiters(runtime);
        }
      });
  }

  private requestRuntimeRefresh(): void {
    void this.runLifecycle(async () => {
      if (!this.dispatch) {
        return;
      }
      for (const pairing of await listControllerRelayPairings()) {
        const runtime = this.getOrCreateRuntime(pairing.name);
        if (runtime.manager.activeConfig) {
          this.requestAuthorizationRefresh(runtime);
          continue;
        }
        try {
          await this.restartManager(runtime, pairing, false);
        } catch (error) {
          await this.stopManager(runtime);
          this.setRuntimeError(runtime, error);
          log.error("Controller relay runtime could not be refreshed", {
            relayName: pairing.name,
            error: String(error),
          });
        }
      }
    }).catch((error: unknown) => {
      log.error("Controller relay runtime refresh failed", {
        error: String(error),
      });
    });
  }

  private async refreshAuthorization(runtime: ControllerRelayRuntime): Promise<void> {
    while (
      runtime.authorizationDirty
      && runtime.manager.status === "connected"
    ) {
      runtime.authorizationDirty = false;
      let workers: MeshRelayPeerIdentity[];
      let clients: MeshRelayPeerIdentity[];
      try {
        const config = runtime.manager.activeConfig;
        if (!config) {
          return;
        }
        workers = await this.loadAuthorizationWorkers({
          relayUrl: config.relayUrl,
          relayFingerprint: config.relayFingerprint,
        });
        clients = await this.workspaceClients?.({
          relayUrl: config.relayUrl,
          relayFingerprint: config.relayFingerprint,
        }) ?? [];
        await validateMeshRelayAuthorization([...workers, ...clients]);
      } catch (error) {
        const mapped = this.mapRuntimeError(error);
        runtime.runtimeError = {
          code: mapped.code,
          message: mapped.message,
        };
        this.rejectAuthorizationWaiters(runtime, mapped);
        log.error("Controller relay authorization snapshot is invalid", {
          error: String(mapped),
        });
        return;
      }
      try {
        await runtime.manager.replaceAuthorization(workers, clients);
        runtime.runtimeError = null;
      } catch (error) {
        if (
          error instanceof MeshRelayStreamError
          && error.status >= 400
          && error.status < 500
        ) {
          const mapped = this.mapRuntimeError(error);
          runtime.runtimeError = {
            code: mapped.code,
            message: mapped.message,
          };
          this.rejectAuthorizationWaiters(runtime, mapped);
          log.error("Controller relay rejected the authorization snapshot", {
            error: String(mapped),
          });
          return;
        }
        runtime.authorizationDirty = true;
        log.warn("Controller relay authorization refresh was ambiguous", {
          error: String(error),
        });
        runtime.manager.closeCurrentConnection(
          1011,
          "Relay authorization synchronization failed",
        );
        return;
      }
      if (runtime.manager.status === "connected") {
        const config = runtime.manager.activeConfig;
        if (config && (config.protocolVersion ?? 8) >= 9) {
          this.scheduleRelayedWorkerMigrationSync(config.relayUrl, config.relayFingerprint);
        }
        try {
          await this.onReady?.();
        } catch (error) {
          log.error("Controller relay readiness callback failed", { error: String(error) });
        }
      }
    }
  }

  private scheduleRelayedWorkerMigrationSync(relayUrl: string, relayFingerprint: string): void {
    void (async () => {
      const localState = await getLocalMeshSigningMigrationState();
      const workers = (await listAllActiveWorkerRegistrations()).filter(
        (worker) =>
          worker.route.kind === "relay"
          && worker.route.relayUrl === relayUrl
          && worker.route.relayFingerprint === relayFingerprint
          && needsMeshWorkerMigrationSync(worker, localState.primary.fingerprint),
      );
      for (const worker of workers) {
        try {
          await discoverMeshWorkerGeneration(worker);
        } catch (error) {
          log.debug("Deferred relayed worker P-384 migration sync", {
            workerNodeId: worker.workerNodeId,
            error: String(error),
          });
        }
      }
    })().catch((error: unknown) => {
      log.debug("Relayed worker migration sync sweep failed", { error: String(error) });
    });
  }

  private async stopManager(runtime: ControllerRelayRuntime): Promise<void> {
    await runtime.manager.stop();
    await runtime.authorizationRefresh;
    runtime.authorizationRefresh = undefined;
    runtime.authorizationDirty = false;
    this.rejectAuthorizationWaiters(runtime, new DomainError(
      "mesh_relay_disconnected",
      "The Mesh relay connection was stopped.",
    ));
  }

  private async loadAuthorizationWorkers(route: {
    relayUrl: string;
    relayFingerprint: string;
  }): Promise<MeshRelayPeerIdentity[]> {
    const workers = await listControllerWorkerTransportIdentities(route);
    await validateMeshRelayAuthorization(workers);
    return workers;
  }

  private mapRuntimeError(error: unknown): DomainError {
    if (error instanceof InconsistentMeshWorkerIdentityError) {
      return new DomainError(
        error.code,
        "Active worker registrations contain conflicting identities.",
        { cause: error, details: { nodeId: error.nodeId } },
      );
    }
    if (error instanceof DomainError) {
      return error;
    }
    if (error instanceof MeshRelayStreamError) {
      return new DomainError(error.code, error.message, { cause: error });
    }
    return new DomainError(
      "mesh_relay_runtime_invalid",
      "The persisted Mesh relay runtime configuration is invalid.",
      { cause: error },
    );
  }

  private setRuntimeError(runtime: ControllerRelayRuntime, error: unknown): void {
    const mapped = this.mapRuntimeError(error);
    runtime.runtimeError = {
      code: mapped.code,
      message: mapped.message,
    };
  }

  private async waitUntilAuthorizationSynchronized(
    runtime: ControllerRelayRuntime,
    timeoutMs: number,
  ): Promise<void> {
    if (
      runtime.manager.status === "connected"
      && !runtime.authorizationDirty
      && !runtime.authorizationRefresh
    ) {
      return;
    }
    return await new Promise<void>((resolve, reject) => {
      const waiter: AuthorizationWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          runtime.authorizationWaiters.delete(waiter);
          reject(new DomainError(
            "mesh_relay_authorization_failed",
            "The relay worker authorization snapshot could not be synchronized.",
          ));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      runtime.authorizationWaiters.add(waiter);
    });
  }

  private resolveAuthorizationWaiters(runtime: ControllerRelayRuntime): void {
    for (const waiter of [...runtime.authorizationWaiters]) {
      runtime.authorizationWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  private rejectAuthorizationWaiters(
    runtime: ControllerRelayRuntime,
    error: unknown,
  ): void {
    for (const waiter of [...runtime.authorizationWaiters]) {
      runtime.authorizationWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}

export const controllerRelayService = new ControllerRelayService();
