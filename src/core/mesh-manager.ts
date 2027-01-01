/**
 * Core orchestration for the controller-worker mesh.
 *
 * Controllers enroll workers via single-use tokens. Workers store independent
 * grants. No membership gossip, no roster propagation, no peer-to-peer
 * relationships.
 */

import type {
  MeshEnrollmentRoute,
  MeshEnrollmentRequest,
  MeshEnrollmentResponse,
  MeshHealthCheck,
  MeshHealthCheckResponse,
  MeshRevocationNotice,
  MeshWorkerKillRequest,
} from "@/contracts/schemas/mesh";
import {
  MeshEnrollmentResponseSchema,
  MeshHealthCheckResponseSchema,
} from "@/contracts/schemas/mesh";
import type {
  MeshControllerGrant,
  MeshControllerStatus,
  MeshWorkerConnectionStatus,
  MeshNodeIdentity,
  MeshPeerRoute,
  MeshWorkerExecutionConfig,
  MeshWorkerRegistration,
  MeshWorkerStatus,
} from "@/shared/mesh";
import {
  isMeshOutboundRoute,
  MESH_RUNTIME_SNAPSHOT_HEADER,
  MESH_RUNTIME_SNAPSHOT_VERSION,
  MESH_WORKER_KILL_REQUEST_TTL_MS,
} from "@/shared/mesh";
import {
  createExecutionHostRuntimeSnapshot,
  EXECUTION_HOST_CAPABILITY_IDS,
  parseExecutionHostCapabilities,
  supportsExecutionHostCapability,
  type ExecutionHostCapabilities,
} from "@/shared/execution-host";
import { createLogger } from "@pablozaiden/webapp/server";
import { getSqlConnection } from "../persistence/database";
import {
  InconsistentMeshControllerRelayGrantError,
  getControllerGrant,
  getWorkerRegistration,
  getWorkerRegistrationByEnrollment,
  getWorkerRegistrationByWorkspace,
  listActiveWorkerRegistrations,
  listControllerGrants,
  listWorkerRegistrations,
  revokeControllerGrant,
  revokeWorkerRegistration,
  listPendingWorkerRevocations,
  recordWorkerRevocationFailure,
  acknowledgeWorkerRevocation,
  type PendingWorkerRevocation,
  deleteRevokedWorkerRegistration,
  claimMeshWorkerKillNonce,
  saveControllerGrant,
  saveWorkerRegistration,
  updateControllerGrantProtocolMetadata,
  updateWorkerDisplayName,
  updateWorkerHealthSnapshot,
} from "../persistence/mesh";
import {
  deleteExecutionHost,
  getExecutionHostByRef,
} from "../persistence/execution-hosts";
import {
  assertActiveControllerWorkerIdentity,
  InconsistentMeshWorkerIdentityError,
} from "../persistence/controller-relay-pairing";
import {
  consumeMeshEnrollmentToken,
  createMeshEnrollmentToken,
  listMeshEnrollmentTokens,
} from "../persistence/mesh-enrollment-tokens";
import { workspaceWorkerEnrollmentService } from "./workspace-worker-enrollment-service";
import {
  ensureLocalMeshNodeIdentity,
  getLocalMeshSigningMigrationState,
  maybeDiscardLocalLegacyMeshSigningKey,
  requireMeshInstanceName,
  resolveMeshSigningCredentials,
  setLocalMeshEndpoint,
  reconcileLocalMeshEndpoint,
  setLocalMeshInstanceName,
  signMeshPayload,
  verifyMeshPayloadSignature,
} from "../persistence/mesh-node-identity";
import {
  addLocalMeshProtocolMetadata,
  getLocalMeshProtocolMetadata,
} from "./mesh-protocol-version";
import {
  MESH_SUPPORTED_PROTOCOL_VERSIONS,
  MESH_PROTOCOL_VERSIONS_HEADER,
  isSupportedMeshProtocolVersion,
  meshProtocolProjection,
  negotiateMeshProtocolVersion,
  type MeshProtocolGeneration,
  type MeshProtocolVersion,
} from "@/shared/mesh-protocol";
import {
  findUndeliverableWorkerRevocationReason,
  meshRouteSupportedProtocolVersions,
  meshWorkerRouteSecurity,
  meshWorkerRouteVersion,
} from "./mesh-route-version";
import { discoverMeshWorkerGeneration } from "./mesh-worker-generation";
import { refreshPendingWorkerRevocationTlsPin, refreshWorkerTlsPin } from "./mesh-tls-rotation";
import {
  assertMeshWorkerTlsCertificate,
  getMeshWorkerTlsIdentity,
} from "../persistence/mesh-worker-tls";
import {
  buildMeshEnrollmentRequestSigningPayload,
  buildMeshEnrollmentResponseSigningPayload,
  buildMeshHealthCheckSigningPayload,
  buildMeshHealthCheckResponseSigningPayload,
  buildMeshRevocationNoticeSigningPayload,
  buildMeshWorkerKillRequestSigningPayload,
} from "./mesh-protocol";
import { isValidSigningKeyMigrationProof } from "../lib/key-algorithms";
import {
  assertMeshEndpointAllowed,
  getMeshTransport,
  resolveAdvertisedMeshEndpoint,
} from "./mesh-transport-config";
import { DomainError, isDomainError } from "../domain/domain-error";
import {
  postMeshControlMessage,
  readMeshControlResponseJson,
} from "./mesh-control-client";
import { assertMeshPeerIdentity } from "./mesh-peer-auth";
import { meshExecutionGateway } from "./mesh-execution-gateway";
import { meshTerminalGateway } from "./mesh-terminal-gateway";
import { closeTerminalAttachmentsForMeshWorker } from "./terminal-attachment-registry";
import { meshTcpTunnelGateway } from "./mesh-tcp-tunnel-gateway";
import {
  decideEnrollWorker,
  decideAcceptEnrollment,
} from "../domain/mesh-transitions";
import { buildWorkerJoinCommand } from "./mesh-join-command";
import { getControllerEnrollmentCertificate } from "./controller-tls";
import { meshTargetTlsTrust, sameMeshTlsTrust } from "./mesh-tls-trust";
import { createMeshTlsFetch } from "./mesh-peer-transport";
import { controllerRelayService } from "./controller-relay-service";
import {
  createMeshRelayEnrollmentAdmission,
  isMeshRelayEnrollmentAdmissionToken,
} from "./mesh-relay-admission";
import { discoverMeshEnrollmentTarget, normalizeMeshEnrollmentTarget } from "./mesh-target-discovery";
import { createMeshNodeRelayConnector } from "./mesh-relay-node-connector";
import { createMeshRelayPeerTransport } from "./mesh-relay-transport";
import { getMeshRelayFingerprint } from "./mesh-relay-identity";
import { workerRelayService } from "./worker-relay-service";
import { meshStateEventEmitter, type MeshStateEvent } from "./event-emitter";
import {
  getMeshRuntimeRole,
  getMeshWorkerDirectory,
  isMeshWorkerRelayOnly,
  isMeshWorkerExecutionEnabled,
  requireMeshRuntimeRole,
} from "./mesh-runtime";

const log = createLogger("core:mesh-manager");
const MESH_WORKER_HEALTH_RESPONSE_TIMEOUT_MS = 10_000;
const MESH_WORKER_KILL_DELAY_MS = 100;
const MESH_WORKER_KILL_EXIT_CODE = 1;

function meshRoutesEqual(
  left: MeshPeerRoute | null | undefined,
  right: MeshPeerRoute,
): boolean {
  if (!left || left.kind !== right.kind) {
    return false;
  }
  return left.kind === "direct" && right.kind === "direct"
    ? left.endpoint === right.endpoint
      && left.connection === right.connection
      && (!isMeshOutboundRoute(left) || isMeshOutboundRoute(right) && left.targetNodeId === right.targetNodeId)
      && left.transport === right.transport
      && sameMeshTlsTrust(left, right)
    : left.kind === "relay" && right.kind === "relay"
      && left.targetNodeId === right.targetNodeId
      && left.relayUrl === right.relayUrl
      && left.relayFingerprint === right.relayFingerprint;
}

async function ensureLocalMeshIdentityWithEndpoint(): Promise<MeshNodeIdentity> {
  const identity = await ensureLocalMeshNodeIdentity();
  if (identity.meshEndpoint !== null || !process.env["CLANKY_PUBLIC_BASE_URL"]?.trim()) {
    return identity;
  }
  const endpoint = resolveAdvertisedMeshEndpoint();
  if (getMeshTransport(endpoint) !== "https") return identity;
  const updatedIdentity = await reconcileLocalMeshEndpoint(endpoint);
  log.info("Materialized the configured public base URL as the local Mesh endpoint", {
    endpoint,
  });
  return updatedIdentity;
}

function workerSnapshotImpact(
  previous: MeshWorkerRegistration | null,
  next: Pick<MeshWorkerRegistration, "workerDirectory" | "workerConfigRevision" | "workerAcceptRemoteExecution" | "workerCapabilities">
    & { workerPlatform?: MeshWorkerRegistration["workerPlatform"] },
): MeshStateEvent["impact"] {
  if (!previous) return "cache";
  if (
    previous.workerAcceptRemoteExecution && !next.workerAcceptRemoteExecution
    || EXECUTION_HOST_CAPABILITY_IDS.some((capability) =>
      (next.workerCapabilities?.[capability] ?? 0) < (previous.workerCapabilities?.[capability] ?? 0))
  ) {
    return "resources";
  }
  if (
    previous.workerDirectory !== next.workerDirectory
    || previous.workerConfigRevision !== next.workerConfigRevision
    || previous.workerAcceptRemoteExecution !== next.workerAcceptRemoteExecution
    || JSON.stringify(previous.workerPlatform) !== JSON.stringify(next.workerPlatform ?? null)
    || EXECUTION_HOST_CAPABILITY_IDS.some((capability) =>
      (previous.workerCapabilities?.[capability] ?? 0) !== (next.workerCapabilities?.[capability] ?? 0))
  ) {
    return "cache";
  }
  return "inventory";
}

export const PENDING_WORKER_REVOCATION_TTL_MS = 14 * 24 * 60 * 60_000;
export const PENDING_WORKER_REVOCATION_BACKOFF_MS = [
  30_000,
  2 * 60_000,
  10 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
] as const;
export const WORKER_LAST_SEEN_PERSIST_INTERVAL_MS = 10 * 60_000;

export function computeNextWorkerRevocationRetryAt(attempts: number, nowMs = Date.now()): string {
  const index = Math.min(Math.max(attempts - 1, 0), PENDING_WORKER_REVOCATION_BACKOFF_MS.length - 1);
  return new Date(nowMs + PENDING_WORKER_REVOCATION_BACKOFF_MS[index]!).toISOString();
}

function protocolVersionsEqual(
  left: readonly MeshProtocolGeneration[],
  right: readonly MeshProtocolGeneration[],
): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function hasWorkerHealthSnapshotChanged(
  previous: Pick<
    MeshWorkerRegistration,
    | "workerDirectory"
    | "workerPlatform"
    | "workerCapabilities"
    | "workerAcceptRemoteExecution"
    | "workerConfigRevision"
    | "workerBinaryVersion"
    | "workerSupportedProtocolVersions"
    | "workerPreferredProtocolVersion"
    | "workerNegotiatedProtocolVersion"
  >,
  next: {
    workerDirectory: string;
    workerPlatform: MeshWorkerRegistration["workerPlatform"];
    workerCapabilities: ExecutionHostCapabilities;
    workerAcceptRemoteExecution: boolean;
    workerConfigRevision: number;
    binaryVersion: string;
    supportedProtocolVersions: readonly MeshProtocolGeneration[];
    preferredProtocolVersion: MeshProtocolGeneration;
    protocolVersion: MeshProtocolVersion;
  },
): boolean {
  return previous.workerDirectory !== next.workerDirectory
    || previous.workerConfigRevision !== next.workerConfigRevision
    || previous.workerAcceptRemoteExecution !== next.workerAcceptRemoteExecution
    || (previous.workerPlatform?.os ?? null) !== (next.workerPlatform?.os ?? null)
    || (previous.workerPlatform?.architecture ?? null) !== (next.workerPlatform?.architecture ?? null)
    || EXECUTION_HOST_CAPABILITY_IDS.some((capability) =>
      (previous.workerCapabilities?.[capability] ?? 0) !== (next.workerCapabilities?.[capability] ?? 0))
    || (previous.workerBinaryVersion ?? null) !== next.binaryVersion
    || previous.workerPreferredProtocolVersion !== next.preferredProtocolVersion
    || previous.workerNegotiatedProtocolVersion !== next.protocolVersion
    || !protocolVersionsEqual(previous.workerSupportedProtocolVersions ?? [], next.supportedProtocolVersions);
}

function isWorkerLastSeenStale(lastSeenAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!lastSeenAt) return true;
  const parsed = Date.parse(lastSeenAt);
  return !Number.isFinite(parsed) || nowMs - parsed >= WORKER_LAST_SEEN_PERSIST_INTERVAL_MS;
}

export class MeshManager {
  private readonly revocationDeliveries = new Map<string, Promise<boolean>>();
  private readonly workerHealth = new Map<string, {
    worker: MeshWorkerRegistration;
    startedAt: number;
    status: Exclude<MeshWorkerConnectionStatus, "checking">;
    lastSeenAt?: string;
  }>();

  private workerHealthKey(userId: string, workerNodeId: string): string {
    return JSON.stringify([userId, workerNodeId]);
  }

  private matchesWorkerProbe(current: MeshWorkerRegistration | null, probed: MeshWorkerRegistration): boolean {
    return current?.grantStatus === "active"
      && current.createdAt === probed.createdAt
      && current.workerPublicKey === probed.workerPublicKey
      && meshRoutesEqual(current.route, probed.route);
  }

  private async recordWorkerHealth(
    worker: MeshWorkerRegistration,
    startedAt: number,
    status: "connected" | "disconnected",
    options?: {
      current?: MeshWorkerRegistration | null;
      lastSeenAt?: string;
    },
  ): Promise<boolean> {
    const key = this.workerHealthKey(worker.localUserId, worker.workerNodeId);
    const current = options?.current !== undefined
      ? options.current
      : await getWorkerRegistration(worker.workerNodeId, worker.localUserId);
    const previous = this.workerHealth.get(key);
    if (!this.matchesWorkerProbe(current, worker) || previous && previous.startedAt > startedAt) {
      return false;
    }
    const lastSeenAt = options?.lastSeenAt ?? previous?.lastSeenAt;
    this.workerHealth.set(key, {
      worker,
      startedAt,
      status,
      ...(lastSeenAt ? { lastSeenAt } : {}),
    });
    return previous?.status !== status || !this.matchesWorkerProbe(current, previous.worker);
  }

  private async discardPendingWorkerRevocation(
    notice: PendingWorkerRevocation,
    reason: string,
  ): Promise<boolean> {
    const target = notice.registration;
    await acknowledgeWorkerRevocation(notice.id, target.localUserId);
    await maybeDiscardLocalLegacyMeshSigningKey();
    log.info("Discarded pending worker revocation", {
      workerNodeId: target.workerNodeId,
      reason,
    });
    if ((await getWorkerRegistration(target.workerNodeId, target.localUserId))?.grantStatus !== "active") {
      meshStateEventEmitter.emit({
        type: "mesh.changed", reason: "revoked", impact: "resources",
        scope: { userId: target.localUserId, workerNodeIds: [target.workerNodeId] },
      }, { userId: target.localUserId });
      return true;
    }
    return false;
  }

  async retryWorkerRevocations(userId: string, signal?: AbortSignal, nowMs = Date.now()): Promise<void> {
    const pending = await listPendingWorkerRevocations(userId);
    await Promise.all(pending.map(async (notice) => {
      const createdAtMs = Date.parse(notice.createdAt);
      if (Number.isFinite(createdAtMs) && nowMs - createdAtMs >= PENDING_WORKER_REVOCATION_TTL_MS) {
        await this.discardPendingWorkerRevocation(notice, "expired");
        return;
      }
      const undeliverableReason = await findUndeliverableWorkerRevocationReason(notice.registration);
      if (undeliverableReason) {
        await this.discardPendingWorkerRevocation(notice, undeliverableReason);
        return;
      }
      if (notice.nextAttemptAt) {
        const nextAttemptMs = Date.parse(notice.nextAttemptAt);
        if (Number.isFinite(nextAttemptMs) && nextAttemptMs > nowMs) {
          return;
        }
      }
      try {
        await this.deliverWorkerRevocation(notice, signal, nowMs);
      } catch (error) {
        if (!signal?.aborted) log.warn("Pending worker revocation delivery failed", {
          workerNodeId: notice.registration.workerNodeId,
          attempts: notice.attempts + 1,
          error: String(error),
        });
      }
    }));
  }

  /** Returns whether the shared delivery published the revocation. */
  private async deliverWorkerRevocation(
    notice: PendingWorkerRevocation,
    signal?: AbortSignal,
    nowMs = Date.now(),
  ): Promise<boolean> {
    const target = notice.registration;
    const key = JSON.stringify([target.localUserId, target.workerNodeId]);
    const existing = this.revocationDeliveries.get(key);
    if (existing) return await existing;
    const delivery = (async () => {
      signal?.throwIfAborted();
      // Re-enrollment cancels an older queued revocation, including after a crash.
      if ((await getWorkerRegistration(target.workerNodeId, target.localUserId))?.grantStatus === "active") {
        await acknowledgeWorkerRevocation(notice.id, target.localUserId);
        await maybeDiscardLocalLegacyMeshSigningKey();
        return false;
      }
      const undeliverableReason = await findUndeliverableWorkerRevocationReason(target);
      if (undeliverableReason) {
        return await this.discardPendingWorkerRevocation(notice, undeliverableReason);
      }
      try {
        await refreshPendingWorkerRevocationTlsPin(notice, signal);
        const signing = await resolveMeshSigningCredentials(target.controllerKeyConfirmedFingerprint);
        const envelope: Omit<MeshRevocationNotice, "signature"> = {
          protocolVersion: await meshWorkerRouteVersion(target),
          controllerNodeId: signing.nodeId,
          workerNodeId: target.workerNodeId,
          controllerPublicKey: signing.publicKey,
          controllerFingerprint: signing.fingerprint,
          nonce: crypto.randomUUID(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
        const signature = await signing.sign(buildMeshRevocationNoticeSigningPayload(envelope));
        if ((await getWorkerRegistration(target.workerNodeId, target.localUserId))?.grantStatus === "active") {
          await acknowledgeWorkerRevocation(notice.id, target.localUserId);
          await maybeDiscardLocalLegacyMeshSigningKey();
          return false;
        }
        const response = await postMeshControlMessage(target.route, "api/mesh/internal/revocation",
          { ...envelope, signature }, signing.nodeId, {
            signal, headers: { "x-clanky-mesh-node-id": signing.nodeId },
          });
        const result = await readMeshControlResponseJson(response, { signal });
        if (!result || typeof result !== "object" || !("success" in result) || result.success !== true) {
          throw new DomainError("mesh_revocation_unconfirmed", "The worker did not confirm revocation cleanup.");
        }
        await acknowledgeWorkerRevocation(notice.id, target.localUserId);
        await maybeDiscardLocalLegacyMeshSigningKey();
        if ((await getWorkerRegistration(target.workerNodeId, target.localUserId))?.grantStatus !== "active") {
          meshStateEventEmitter.emit({
            type: "mesh.changed", reason: "revoked", impact: "resources",
            scope: { userId: target.localUserId, workerNodeIds: [target.workerNodeId] },
          }, { userId: target.localUserId });
          return true;
        }
        return false;
      } catch (error) {
        if (!signal?.aborted && !(isDomainError(error) && (
          error.code === "mesh_execution_aborted"
          || error.code === "mesh_control_request_aborted"
          || error.code === "mesh_control_response_aborted"
        ))) {
          const nextAttempts = notice.attempts + 1;
          await recordWorkerRevocationFailure(
            notice.id,
            target.localUserId,
            nextAttempts,
            computeNextWorkerRevocationRetryAt(nextAttempts, nowMs),
          );
        }
        throw error;
      }
    })();
    const tracked = delivery.finally(() => {
      if (this.revocationDeliveries.get(key) === tracked) this.revocationDeliveries.delete(key);
    });
    this.revocationDeliveries.set(key, tracked);
    return await tracked;
  }

  // --- Controller: enrollment token management ---

  private async prepareWorkerEnrollment(
    ttlSeconds: number,
    route: MeshEnrollmentRoute,
    relayName?: string,
  ) {
    requireMeshRuntimeRole("controller");
    const identity = route === "direct"
      ? await ensureLocalMeshIdentityWithEndpoint()
      : await ensureLocalMeshNodeIdentity();
    const invitation = await controllerRelayService.resolveEnrollmentInvitationTarget(
      route,
      route === "direct"
        ? identity.meshEndpoint ?? resolveAdvertisedMeshEndpoint()
        : "",
      relayName,
    );
    const expiresAt = new Date(Date.now() + ttlSeconds * 1_000).toISOString();
    const admission = route === "relay"
      ? await createMeshRelayEnrollmentAdmission({
          controllerNodeId: identity.nodeId,
          controllerFingerprint: identity.fingerprint,
          expiresAt,
        })
      : undefined;
    return {
      controller: {
        nodeId: identity.nodeId,
        fingerprint: identity.fingerprint,
      },
      options: {
        ...(admission ? { token: admission, expiresAt } : {}),
        ...(invitation.relay ? { relay: invitation.relay } : {}),
      },
      joinCommand: (enrollmentToken: string) => buildWorkerJoinCommand({
        target: invitation.target,
        enrollmentToken,
        controllerFingerprint: identity.fingerprint,
        tlsCertificate: route === "direct" ? getControllerEnrollmentCertificate(invitation.target) : undefined,
      }),
    };
  }

  async createEnrollmentToken(
    userId: string,
    name: string,
    ttlSeconds: number,
    route: MeshEnrollmentRoute = "direct",
    relayName?: string,
  ) {
    const { controller, options, joinCommand } = await this.prepareWorkerEnrollment(ttlSeconds, route, relayName);
    const created = await createMeshEnrollmentToken(userId, name, ttlSeconds, controller, options);
    return { ...created, workerJoinCommand: joinCommand(created.token) };
  }

  async createWorkspaceWorkerEnrollment(
    userId: string,
    name: string,
    ttlSeconds: number,
    route: MeshEnrollmentRoute = "direct",
    relayName?: string,
  ) {
    const { controller, options, joinCommand } = await this.prepareWorkerEnrollment(ttlSeconds, route, relayName);
    const created = await workspaceWorkerEnrollmentService.create(userId, {
      name,
      ttlSeconds,
      controller,
      ...options,
    });
    return { ...created, workerJoinCommand: joinCommand(created.token) };
  }

  async getWorkspaceWorkerEnrollment(userId: string, enrollmentId: string) {
    requireMeshRuntimeRole("controller");
    const status = await workspaceWorkerEnrollmentService.getStatus(userId, enrollmentId);
    if (status.enrollment.status === "expired") {
      await this.cleanupDedicatedWorker(userId, enrollmentId);
      return workspaceWorkerEnrollmentService.getStatus(userId, enrollmentId);
    }
    return status;
  }

  async reconcileWorkspaceWorkerEnrollments(userId: string): Promise<void> {
    requireMeshRuntimeRole("controller");
    const now = Date.now();
    for (const status of await workspaceWorkerEnrollmentService.list(userId)) {
      if (
        !["pending", "connected"].includes(status.enrollment.status)
        || Date.parse(status.enrollment.expiresAt) > now
      ) {
        continue;
      }
      try {
        await workspaceWorkerEnrollmentService.markFailed(
          userId,
          status.enrollment.id,
          "enrollment_expired",
          "The workspace worker enrollment expired.",
          "expired",
          true,
        );
        await this.cleanupDedicatedWorker(userId, status.enrollment.id);
      } catch (error) {
        log.error("Failed to reconcile expired workspace worker enrollment", {
          enrollmentId: status.enrollment.id,
          error: String(error),
        });
      }
    }
  }

  async listWorkspaceWorkerEnrollments(userId: string) {
    requireMeshRuntimeRole("controller");
    await this.reconcileWorkspaceWorkerEnrollments(userId);
    return workspaceWorkerEnrollmentService.list(userId);
  }

  async cancelWorkspaceWorkerEnrollment(
    userId: string,
    enrollmentId: string,
  ): Promise<void> {
    requireMeshRuntimeRole("controller");
    const status = await workspaceWorkerEnrollmentService.getStatus(userId, enrollmentId);
    if (status.enrollment.status === "attached") {
      throw new DomainError(
        "workspace_worker_already_attached",
        "The workspace worker enrollment is already attached to a workspace.",
      );
    }
    await this.cleanupDedicatedWorker(userId, enrollmentId);
  }

  async listEnrollmentTokens(userId: string) {
    requireMeshRuntimeRole("controller");
    return listMeshEnrollmentTokens(userId);
  }

  // --- Controller: receive enrollment from worker ---

  async receiveEnrollmentRequest(
    envelope: MeshEnrollmentRequest,
  ): Promise<MeshEnrollmentResponse> {
    requireMeshRuntimeRole("controller");
    const identity = await ensureLocalMeshNodeIdentity();
    const controllerEncryptionPublicKey = identity.encryptionPublicKey;
    if (!controllerEncryptionPublicKey) {
      throw new DomainError(
        "mesh_execution_encryption_key_invalid",
        "The local mesh identity has no usable encryption public key.",
      );
    }

    assertMeshPeerIdentity(
      envelope.workerPublicKey,
      envelope.workerFingerprint,
      "enrolling worker",
    );
    const signingPayload = buildMeshEnrollmentRequestSigningPayload(envelope);
    const signatureValid = await verifyMeshPayloadSignature(
      signingPayload,
      envelope.signature,
      envelope.workerPublicKey,
    );
    if (!signatureValid) {
      throw new DomainError(
        "mesh_enrollment_invalid_signature",
        "The enrollment request signature is invalid.",
      );
    }
    const workerCapabilities = parseExecutionHostCapabilities(
      envelope.workerCapabilities,
    );
    assertWorkerV8Capabilities(workerCapabilities);

    // Verify the worker is enrolling against the correct controller
    const signingState = await getLocalMeshSigningMigrationState();
    const useLegacyEnrollment = envelope.protocolVersion === 8
      && signingState.legacy !== null
      && envelope.expectedControllerFingerprint === signingState.legacy.fingerprint;
    const expectedControllerPublicKey = useLegacyEnrollment
      ? signingState.legacy!.publicKey
      : identity.publicKey;
    const expectedControllerFingerprint = useLegacyEnrollment
      ? signingState.legacy!.fingerprint
      : identity.fingerprint;
    if (envelope.expectedControllerFingerprint !== expectedControllerFingerprint) {
      throw new DomainError(
        "mesh_enrollment_controller_mismatch",
        "The expected controller fingerprint does not match this node.",
      );
    }

    if (Date.parse(envelope.expiresAt) <= Date.now()) {
      throw new DomainError(
        "mesh_enrollment_expired",
        "The enrollment request has expired.",
      );
    }
    const directRoute = envelope.route.kind === "direct" && !("connection" in envelope.route)
      ? envelope.route
      : null;
    const outboundRoute = envelope.route.kind === "direct" && "connection" in envelope.route
      ? envelope.route
      : null;
    const relayRoute = envelope.route.kind === "relay"
      ? envelope.route
      : null;
    const isRelayEnrollment = relayRoute !== null;
    if (directRoute) {
      if (!directRoute.tlsCertificate || !directRoute.tlsFingerprint) {
        throw new DomainError(
          "mesh_enrollment_tls_identity_missing",
          "HTTPS workers must provide a TLS certificate and fingerprint.",
        );
      }
      assertMeshWorkerTlsCertificate(
        directRoute.tlsCertificate,
        directRoute.endpoint,
        directRoute.tlsFingerprint,
      );
    } else if (outboundRoute) {
      const controller = await ensureLocalMeshIdentityWithEndpoint();
      if (!controller.meshEndpoint
        || normalizeMeshEnrollmentTarget(controller.meshEndpoint) !== outboundRoute.endpoint) {
        throw new DomainError(
          "mesh_enrollment_controller_mismatch",
          "The outbound worker route must target this controller's advertised HTTPS origin.",
        );
      }
    } else if (relayRoute) {
      const pairing = await controllerRelayService.assertEnrollmentRelayRoute(
        relayRoute,
      );
      if (
        pairing.controllerNodeId !== identity.nodeId
        || (
          pairing.controllerFingerprint !== identity.fingerprint
          && pairing.controllerFingerprint !== signingState.legacy?.fingerprint
        )
      ) {
        throw new DomainError(
          "mesh_relay_controller_identity_changed",
          "The persisted relay pairing belongs to a different controller identity.",
        );
      }
    }

    if (
      isMeshRelayEnrollmentAdmissionToken(envelope.enrollmentToken)
      !== isRelayEnrollment
    ) {
      throw new DomainError(
        "mesh_enrollment_relay_mismatch",
        "The enrollment token is not valid for the requested direct or relay route.",
      );
    }

    // Consume the enrollment token atomically
    const tokenResult = await consumeMeshEnrollmentToken(
      envelope.enrollmentToken,
      {
        nodeId: identity.nodeId,
        fingerprint: expectedControllerFingerprint,
        legacyFingerprint: useLegacyEnrollment
          ? null
          : (signingState.legacy?.fingerprint ?? null),
      },
      relayRoute
        ? {
            relayUrl: relayRoute.relayUrl,
            relayFingerprint: relayRoute.relayFingerprint,
          }
        : undefined,
    );
    if (!tokenResult) {
      throw new DomainError(
        "mesh_enrollment_token_invalid",
        "The Mesh enrollment token is invalid, expired, or already used.",
      );
    }
    try {
      await assertActiveControllerWorkerIdentity({
        nodeId: envelope.workerNodeId,
        publicKey: envelope.workerPublicKey,
        fingerprint: envelope.workerFingerprint,
      });
    } catch (error) {
      if (error instanceof InconsistentMeshWorkerIdentityError) {
        throw new DomainError(
          "mesh_worker_identity_conflict",
          "The worker identity conflicts with an active registration.",
          { cause: error, details: { nodeId: envelope.workerNodeId } },
        );
      }
      throw error;
    }

    const existingRegistration = await getWorkerRegistration(
      envelope.workerNodeId,
      tokenResult.userId,
    );
    if (
      tokenResult.purpose === "workspace-worker"
      && !tokenResult.workspaceWorkerEnrollmentId
    ) {
      throw new DomainError(
        "workspace_worker_enrollment_invalid",
        "The dedicated worker enrollment token is not linked to a reservation.",
      );
    }
    if (
      tokenResult.purpose === "workspace-worker"
      && existingRegistration
      && (
        existingRegistration.grantStatus === "active"
        || existingRegistration.registrationScope === "global"
      )
    ) {
      throw new DomainError(
        "workspace_worker_already_registered",
        "This worker is already registered as a general Mesh worker.",
      );
    }
    if (
      tokenResult.purpose === "global"
      && existingRegistration?.registrationScope === "workspace"
      && existingRegistration.grantStatus === "active"
    ) {
      throw new DomainError(
        "workspace_worker_workspace_scoped",
        "A workspace-dedicated worker cannot be used as a general server.",
      );
    }
    const decision = decideEnrollWorker({
      existingRegistration,
      workerNodeId: envelope.workerNodeId,
      localNodeId: identity.nodeId,
    });

    const enrollmentRoute: MeshPeerRoute = outboundRoute
      ? {
          kind: "direct", connection: "outbound",
          endpoint: outboundRoute.endpoint, targetNodeId: envelope.workerNodeId,
          transport: "https", tlsTrust: "system",
          tlsCertificate: null, tlsFingerprint: null,
        }
      : !isRelayEnrollment
      ? {
          kind: "direct",
          endpoint: directRoute!.endpoint,
          transport: directRoute!.transport,
          tlsTrust: directRoute!.transport === "https" ? "pinned" : "none",
          tlsCertificate: directRoute!.tlsCertificate,
          tlsFingerprint: directRoute!.tlsFingerprint,
        }
      : {
          kind: "relay",
          targetNodeId: envelope.workerNodeId,
          relayUrl: relayRoute!.relayUrl,
          relayFingerprint: relayRoute!.relayFingerprint,
        };
    if (
      decision.kind === "apply"
      || !meshRoutesEqual(existingRegistration?.route, enrollmentRoute)
    ) {
      const workspaceWorkerEnrollmentId = tokenResult.purpose === "workspace-worker"
        ? tokenResult.workspaceWorkerEnrollmentId!
        : undefined;
      try {
        await saveWorkerRegistration({
          workerNodeId: envelope.workerNodeId,
          localUserId: tokenResult.userId,
          workerInstanceName: envelope.workerInstanceName ?? null,
          workerEndpoint: outboundRoute?.endpoint ?? directRoute?.endpoint ?? relayRoute!.relayUrl,
          workerTransport: "https",
          workerPublicKey: envelope.workerPublicKey,
          workerFingerprint: envelope.workerFingerprint,
          workerEncryptionPublicKey: envelope.workerEncryptionPublicKey,
          workerTlsCertificate: directRoute?.tlsCertificate ?? null,
          workerTlsFingerprint: directRoute?.tlsFingerprint ?? null,
          route: enrollmentRoute,
          workerDirectory: envelope.workerDirectory,
          workerPlatform: envelope.workerPlatform ?? null,
          workerCapabilities,
          workerAcceptRemoteExecution: envelope.workerAcceptRemoteExecution,
          workerConfigRevision: envelope.workerConfigRevision,
          workerBinaryVersion: envelope.binaryVersion,
          workerSupportedProtocolVersions: envelope.supportedProtocolVersions,
          workerPreferredProtocolVersion: envelope.preferredProtocolVersion,
          workerNegotiatedProtocolVersion: envelope.protocolVersion,
          controllerKeyConfirmedFingerprint: useLegacyEnrollment ? null : identity.fingerprint,
          ...(workspaceWorkerEnrollmentId
            ? {
                registrationScope: "workspace" as const,
                workspaceWorkerEnrollmentId,
              }
            : {}),
        });
        if (workspaceWorkerEnrollmentId) {
          await workspaceWorkerEnrollmentService.markConnected(
            tokenResult.userId,
            workspaceWorkerEnrollmentId,
            envelope.workerNodeId,
          );
        }
      } catch (error) {
        if (workspaceWorkerEnrollmentId) {
          try {
            const savedRegistration = await getWorkerRegistration(
              envelope.workerNodeId,
              tokenResult.userId,
            );
            if (
              savedRegistration?.registrationScope === "workspace"
              && savedRegistration.workspaceWorkerEnrollmentId === workspaceWorkerEnrollmentId
            ) {
              await revokeWorkerRegistration(
                envelope.workerNodeId,
                tokenResult.userId,
                "workspace",
              );
              await deleteRevokedWorkerRegistration(
                envelope.workerNodeId,
                tokenResult.userId,
              );
            }
          } catch (cleanupError) {
            log.error("Failed to clean up a partially enrolled workspace worker", {
              workerNodeId: envelope.workerNodeId,
              enrollmentId: workspaceWorkerEnrollmentId,
              error: String(cleanupError),
            });
          }
          try {
            await workspaceWorkerEnrollmentService.markFailed(
              tokenResult.userId,
              workspaceWorkerEnrollmentId,
              "workspace_worker_connection_failed",
              "The workspace worker could not complete enrollment.",
            );
          } catch (statusError) {
            log.error("Failed to mark workspace worker enrollment as failed", {
              workerNodeId: envelope.workerNodeId,
              enrollmentId: workspaceWorkerEnrollmentId,
              error: String(statusError),
            });
          }
        }
        throw error;
      }
    } else if (existingRegistration) {
      await updateWorkerHealthSnapshot({
        workerNodeId: envelope.workerNodeId,
        localUserId: tokenResult.userId,
        directory: envelope.workerDirectory,
        platform: envelope.workerPlatform
          ?? existingRegistration.workerPlatform
          ?? null,
        capabilities: workerCapabilities,
        acceptRemoteExecution: envelope.workerAcceptRemoteExecution,
        configRevision: envelope.workerConfigRevision,
        binaryVersion: envelope.binaryVersion,
        supportedProtocolVersions: envelope.supportedProtocolVersions,
        preferredProtocolVersion: envelope.preferredProtocolVersion,
        negotiatedProtocolVersion: envelope.protocolVersion,
      });
    }

    const impact = existingRegistration && (
      existingRegistration.grantStatus !== "active"
      || !meshRoutesEqual(existingRegistration.route, enrollmentRoute)
    ) ? "resources" : workerSnapshotImpact(existingRegistration, { ...envelope, workerCapabilities });
    meshStateEventEmitter.emit(
      impact === "inventory"
        ? { type: "mesh.changed", reason: "enrollment", impact }
        : {
            type: "mesh.changed", reason: "enrollment", impact,
            scope: { userId: tokenResult.userId, workerNodeIds: [envelope.workerNodeId] },
          },
      { userId: tokenResult.userId },
    );

    const response = {
      ...meshProtocolProjection(envelope.protocolVersion),
      workerNodeId: envelope.workerNodeId,
      controllerNodeId: identity.nodeId,
      controllerInstanceName: identity.instanceName,
      controllerPublicKey: expectedControllerPublicKey,
      controllerFingerprint: expectedControllerFingerprint,
      controllerEncryptionPublicKey,
      binaryVersion: getLocalMeshProtocolMetadata().binaryVersion!,
    } satisfies Omit<MeshEnrollmentResponse, "signature">;
    const signedResponse = {
      ...response,
      signature: await signMeshPayload(
        buildMeshEnrollmentResponseSigningPayload(response),
        { useLegacy: useLegacyEnrollment },
      ),
    };
    if (!useLegacyEnrollment && signingState.legacy) {
      await maybeDiscardLocalLegacyMeshSigningKey();
    }
    return signedResponse;
  }

  // --- Controller: worker management ---

  async getControllerStatus(userId: string): Promise<MeshControllerStatus> {
    requireMeshRuntimeRole("controller");
    const identity = addLocalMeshProtocolMetadata(
      await ensureLocalMeshIdentityWithEndpoint(),
    );
    const workers = await listWorkerRegistrations(userId);
    return {
      node: identity,
      workers: await Promise.all(workers.map(async (worker) => {
        const health = this.workerHealth.get(this.workerHealthKey(userId, worker.workerNodeId));
        const matchesHealth = health !== undefined && this.matchesWorkerProbe(worker, health.worker);
        const lastSeenAt = matchesHealth && health.lastSeenAt
          && (!worker.lastSeenAt || Date.parse(health.lastSeenAt) > Date.parse(worker.lastSeenAt))
          ? health.lastSeenAt
          : worker.lastSeenAt;
        return {
          ...worker,
          lastSeenAt,
          routeSecurity: await meshWorkerRouteSecurity(worker),
          connectionStatus: worker.grantStatus === "revoked" ? "disconnected"
            : matchesHealth ? health.status
            : "checking",
        };
      })),
      protocol: getLocalMeshProtocolMetadata(),
    };
  }

  async revokeWorker(
    userId: string,
    workerNodeId: string,
  ): Promise<void> {
    requireMeshRuntimeRole("controller");
    const result = await revokeWorkerRegistration(workerNodeId, userId, "global");
    if (result === "not-found") {
      throw new DomainError(
        "mesh_worker_not_found",
        "The worker registration was not found.",
      );
    }
    if (result === "scope-mismatch") {
      throw new DomainError(
        "workspace_worker_workspace_scoped",
        "Workspace-dedicated workers are revoked with their workspace.",
      );
    }

    this.workerHealth.delete(this.workerHealthKey(userId, workerNodeId));
    // The controller is authoritative. A worker may be offline, so failure to
    // prepare or deliver the signed notice must not undo the local revocation.
    let published = false;
    try {
      const notice = (await listPendingWorkerRevocations(userId))
        .find((pending) => pending.registration.workerNodeId === workerNodeId);
      if (notice) published = await this.deliverWorkerRevocation(notice);
    } catch (error) {
      if (isDomainError(error)) {
        log.warn("Worker remote revocation notice could not be prepared or delivered", {
          workerNodeId,
          errorCode: error.code,
          errorMessage: error.message,
          errorDetails: error.details,
        });
      } else {
        log.error("Unexpected worker remote revocation notice failure", {
          workerNodeId,
          error: String(error),
        });
      }
    } finally {
      // Broker authorization cleanup must not close the notice's transport first.
      if (!published) {
        meshStateEventEmitter.emit(
          { type: "mesh.changed", reason: "revoked", impact: "resources", scope: { userId, workerNodeIds: [workerNodeId] } },
          { userId },
        );
      }
    }
    await closeTerminalAttachmentsForMeshWorker(userId, workerNodeId);
  }

  async killWorker(
    userId: string,
    workerNodeId: string,
  ): Promise<void> {
    requireMeshRuntimeRole("controller");
    const registration = await getWorkerRegistration(workerNodeId, userId);
    if (!registration) {
      throw new DomainError(
        "mesh_worker_not_found",
        "The worker registration was not found.",
      );
    }
    if (registration.grantStatus !== "active") {
      throw new DomainError(
        "mesh_peer_revoked",
        "The worker grant is revoked.",
      );
    }

    await refreshWorkerTlsPin(registration);
    const signing = await resolveMeshSigningCredentials(registration.controllerKeyConfirmedFingerprint);
    const nonce = crypto.randomUUID();
    const expiresAt = new Date(
      Date.now() + MESH_WORKER_KILL_REQUEST_TTL_MS,
    ).toISOString();
    const envelope: Omit<MeshWorkerKillRequest, "signature"> = {
      protocolVersion: await meshWorkerRouteVersion(registration),
      controllerNodeId: signing.nodeId,
      workerNodeId,
      controllerPublicKey: signing.publicKey,
      controllerFingerprint: signing.fingerprint,
      nonce,
      expiresAt,
    };
    await postMeshControlMessage(
      registration.route,
      "api/mesh/internal/kill",
      {
        ...envelope,
        signature: await signing.sign(
          buildMeshWorkerKillRequestSigningPayload(envelope),
        ),
      },
      nonce,
      {
        headers: {
          "x-clanky-mesh-node-id": signing.nodeId,
        },
      },
    );
  }

  async removeDedicatedWorker(
    userId: string,
    workerNodeId: string,
  ): Promise<void> {
    requireMeshRuntimeRole("controller");
    const registration = await getWorkerRegistration(workerNodeId, userId);
    if (!registration) {
      return;
    }
    if (registration.registrationScope !== "workspace") {
      throw new DomainError(
        "mesh_worker_not_found",
        "The dedicated worker registration was not found.",
      );
    }
    if (registration.grantStatus !== "revoked") {
      throw new DomainError(
        "mesh_peer_revoked",
        "The dedicated worker must be revoked before it is removed.",
      );
    }
    await deleteRevokedWorkerRegistration(workerNodeId, userId);
    meshStateEventEmitter.emit(
      { type: "mesh.changed", reason: "removed", impact: "resources", scope: { userId, workerNodeIds: [workerNodeId] } },
      { userId },
    );
  }

  async updateWorkspaceWorkerEndpoint(
    userId: string,
    enrollmentId: string,
    workerEndpoint: string,
  ): Promise<void> {
    requireMeshRuntimeRole("controller");
    const update = await workspaceWorkerEnrollmentService.updateWorkerEndpoint(
      userId,
      enrollmentId,
      workerEndpoint,
    );
    if (update.changed) {
      meshStateEventEmitter.emit(
        { type: "mesh.changed", reason: "endpoint", impact: "resources", scope: { userId, workerNodeIds: [update.worker.workerNodeId] } },
        { userId },
      );
    }
  }

  async revokeDedicatedWorker(
    userId: string,
    enrollmentOrWorkspaceId: string,
  ): Promise<void> {
    requireMeshRuntimeRole("controller");
    const registration = await getWorkerRegistrationByEnrollment(
      enrollmentOrWorkspaceId,
      userId,
    ) ?? await getWorkerRegistrationByWorkspace(enrollmentOrWorkspaceId, userId);
    if (!registration) {
      throw new DomainError(
        "mesh_worker_not_found",
        "The dedicated worker registration was not found.",
      );
    }
    if (registration.registrationScope !== "workspace") {
      throw new DomainError(
        "workspace_worker_workspace_scoped",
        "The selected worker is not workspace-dedicated.",
      );
    }

    if (await revokeWorkerRegistration(registration.workerNodeId, userId, "workspace") !== "revoked") {
      throw new DomainError(
        "mesh_worker_not_found",
        "The dedicated worker registration was not found.",
      );
    }
    this.workerHealth.delete(this.workerHealthKey(userId, registration.workerNodeId));
    try {
      const notice = (await listPendingWorkerRevocations(userId))
        .find((pending) => pending.registration.workerNodeId === registration.workerNodeId);
      if (notice) await this.deliverWorkerRevocation(notice);
    } catch (error) {
      log.warn("Dedicated worker remote revocation could not be delivered", {
        workerNodeId: registration.workerNodeId,
        error: String(error),
      });
    } finally {
      if (registration.workspaceWorkerEnrollmentId) {
        await workspaceWorkerEnrollmentService.markFailed(
          userId,
          registration.workspaceWorkerEnrollmentId,
          "workspace_deleted",
          "The workspace-dedicated worker was detached.",
          "cancelled",
          true,
        );
      }
      meshStateEventEmitter.emit(
        { type: "mesh.changed", reason: "revoked", impact: "resources", scope: { userId, workerNodeIds: [registration.workerNodeId] } },
        { userId },
      );
    }
  }

  async cleanupDedicatedWorker(
    userId: string,
    enrollmentId: string,
    options: { preserveRegistration?: boolean } = {},
  ): Promise<void> {
    requireMeshRuntimeRole("controller");
    let status = await workspaceWorkerEnrollmentService.getStatus(userId, enrollmentId);
    const workerNodeId = status.enrollment.workerNodeId;
    if (!workerNodeId) {
      await workspaceWorkerEnrollmentService.markFailed(
        userId,
        enrollmentId,
        "enrollment_cancelled",
        "The workspace-dedicated worker was detached.",
        "cancelled",
        true,
      );
      return;
    }

    if (!status.worker) {
      const host = await getExecutionHostByRef(userId, {
        kind: "mesh",
        scope: status.enrollment.workspaceId ? "workspace" : "enrollment",
        ...(status.enrollment.workspaceId
          ? { workspaceId: status.enrollment.workspaceId }
          : { enrollmentId }),
        nodeId: workerNodeId,
      });
      if (host) {
        await deleteExecutionHost(userId, host.id);
      }
      await workspaceWorkerEnrollmentService.markFailed(
        userId,
        enrollmentId,
        "worker_registration_missing",
        "The workspace-dedicated worker registration was already removed.",
        "cancelled",
        true,
      );
      return;
    }

    if (status.worker?.grantStatus === "active") {
      await this.revokeDedicatedWorker(userId, enrollmentId);
      status = await workspaceWorkerEnrollmentService.getStatus(userId, enrollmentId);
    }
    if (status.worker?.grantStatus === "revoked" && options.preserveRegistration !== true) {
      await this.removeDedicatedWorker(userId, workerNodeId);
    }
  }

  // --- Controller: health check ---

  private async probeWorkerHealth(
    options: {
      worker: MeshWorkerRegistration;
      signal?: AbortSignal;
      expectedBinaryVersion?: string;
    },
  ): Promise<{
    impact: "inventory" | "cache" | "resources";
    snapshotChanged: boolean;
    current: MeshWorkerRegistration;
    lastSeenAt: string;
  }> {
    const { worker } = options;
    const initialSnapshot = {
      workerDirectory: worker.workerDirectory,
      workerPlatform: worker.workerPlatform,
      workerCapabilities: worker.workerCapabilities,
      workerAcceptRemoteExecution: worker.workerAcceptRemoteExecution,
      workerConfigRevision: worker.workerConfigRevision,
      workerBinaryVersion: worker.workerBinaryVersion,
      workerSupportedProtocolVersions: [...(worker.workerSupportedProtocolVersions ?? [])],
      workerPreferredProtocolVersion: worker.workerPreferredProtocolVersion,
      workerNegotiatedProtocolVersion: worker.workerNegotiatedProtocolVersion,
    };
    const identity = await ensureLocalMeshIdentityWithEndpoint();
    const localProtocol = getLocalMeshProtocolMetadata();
    const sendAndVerifyHealth = async (negotiatedVersion: MeshProtocolVersion) => {
      const signing = await resolveMeshSigningCredentials(worker.controllerKeyConfirmedFingerprint);
      const envelope: Omit<MeshHealthCheck, "signature"> = {
        ...meshProtocolProjection(negotiatedVersion),
        senderNodeId: signing.nodeId,
        senderPublicKey: signing.publicKey,
        senderFingerprint: signing.fingerprint,
        binaryVersion: localProtocol.binaryVersion!,
        nonce: crypto.randomUUID(),
        sentAt: new Date().toISOString(),
      };
      const healthRequest: MeshHealthCheck = {
        ...envelope,
        signature: await signing.sign(
          buildMeshHealthCheckSigningPayload(envelope),
        ),
      };
      const deadline = AbortSignal.timeout(MESH_WORKER_HEALTH_RESPONSE_TIMEOUT_MS);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      const response = await postMeshControlMessage(
        worker.route,
        "api/mesh/internal/health",
        healthRequest,
        healthRequest.nonce,
        {
          signal,
          headers: {
            [MESH_RUNTIME_SNAPSHOT_HEADER]: String(
              MESH_RUNTIME_SNAPSHOT_VERSION,
            ),
            [MESH_PROTOCOL_VERSIONS_HEADER]: MESH_SUPPORTED_PROTOCOL_VERSIONS.join(","),
          },
        },
      );
      const parsedResponse = MeshHealthCheckResponseSchema.safeParse(
        await readMeshControlResponseJson(response, { signal }),
      );
      if (!parsedResponse.success) {
        throw new DomainError(
          "mesh_health_check_response_invalid",
          "The worker health response has an invalid shape.",
        );
      }
      const health = parsedResponse.data;
      if (
        health.protocolVersion !== negotiatedVersion
        || health.workerNodeId !== worker.workerNodeId
        || health.controllerNodeId !== identity.nodeId
        || health.requestNonce !== healthRequest.nonce
      ) {
        throw new DomainError(
          "mesh_health_check_response_invalid",
          "The worker health response does not match the request.",
        );
      }
      const { signature: responseSignature, ...unsignedResponse } = health;
      if (!await verifyMeshPayloadSignature(
        buildMeshHealthCheckResponseSigningPayload(unsignedResponse),
        responseSignature,
        worker.workerPublicKey,
      )) {
        throw new DomainError(
          "mesh_health_check_response_invalid",
          "The worker health response signature is invalid.",
        );
      }
      return health;
    };

    const cachedHealth = this.workerHealth.get(
      this.workerHealthKey(worker.localUserId, worker.workerNodeId),
    );
    const localSigningState = await getLocalMeshSigningMigrationState();
    let routeVersions: readonly MeshProtocolVersion[] | null = null;
    let negotiated: MeshProtocolVersion | null = null;
    if (
      options.expectedBinaryVersion === undefined
      && cachedHealth?.status === "connected"
      && this.matchesWorkerProbe(worker, cachedHealth.worker)
      && worker.controllerKeyConfirmedFingerprint === localSigningState.primary.fingerprint
      && isSupportedMeshProtocolVersion(worker.workerNegotiatedProtocolVersion)
    ) {
      routeVersions = await meshRouteSupportedProtocolVersions(worker.route);
      if (
        negotiateMeshProtocolVersion(routeVersions, worker.workerSupportedProtocolVersions ?? [])
          === worker.workerNegotiatedProtocolVersion
      ) {
        negotiated = worker.workerNegotiatedProtocolVersion;
      }
    }

    let health;
    if (negotiated !== null) {
      try {
        health = await sendAndVerifyHealth(negotiated);
        if (
          routeVersions
          && negotiateMeshProtocolVersion(routeVersions, health.supportedProtocolVersions) !== negotiated
        ) {
          negotiated = await discoverMeshWorkerGeneration(worker, options.signal);
          health = await sendAndVerifyHealth(negotiated);
        }
      } catch (error) {
        if (options.signal?.aborted) throw error;
        const shouldFallback =
          (isDomainError(error) && (
            error.code === "mesh_control_request_rejected"
            || error.code === "mesh_health_check_response_invalid"
          ))
          || (worker.route.kind === "direct" && worker.route.tlsTrust === "pinned");
        if (!shouldFallback) throw error;
        negotiated = await discoverMeshWorkerGeneration(worker, options.signal);
        health = await sendAndVerifyHealth(negotiated);
      }
    } else {
      negotiated = await discoverMeshWorkerGeneration(worker, options.signal);
      health = await sendAndVerifyHealth(negotiated);
    }

    const workerCapabilities = parseExecutionHostCapabilities(
      health.workerCapabilities,
    );
    assertWorkerV8Capabilities(workerCapabilities);
    if (options.expectedBinaryVersion !== undefined
      && health.binaryVersion !== options.expectedBinaryVersion) {
      throw new DomainError(
        "mesh_worker_binary_version_mismatch",
        `Expected worker build ${options.expectedBinaryVersion}, but health reported ${
          health.binaryVersion ?? "no binary version"
        }.`,
      );
    }
    options.signal?.throwIfAborted();
    const healthSnapshot = {
      workerDirectory: health.workerDirectory,
      workerPlatform: health.workerPlatform ?? null,
      workerCapabilities,
      workerAcceptRemoteExecution: health.workerAcceptRemoteExecution,
      workerConfigRevision: health.workerConfigRevision,
      binaryVersion: health.binaryVersion,
      supportedProtocolVersions: health.supportedProtocolVersions,
      preferredProtocolVersion: health.preferredProtocolVersion,
      protocolVersion: health.protocolVersion,
    };
    const assertCurrentValid = (current: MeshWorkerRegistration | null): MeshWorkerRegistration => {
      if (!current || !this.matchesWorkerProbe(current, worker)) {
        throw new DomainError("mesh_worker_not_found", "The worker registration changed during the health check.");
      }
      if (health.workerConfigRevision < current.workerConfigRevision) {
        throw new DomainError(
          "mesh_health_check_response_invalid",
          "The worker health response contains a stale configuration revision.",
        );
      }
      if (
        health.workerConfigRevision === current.workerConfigRevision
        && (health.workerDirectory !== current.workerDirectory
          || health.workerAcceptRemoteExecution !== current.workerAcceptRemoteExecution)
      ) {
        throw new DomainError(
          "mesh_health_check_response_invalid",
          "The worker changed configuration without advancing its revision.",
        );
      }
      return current;
    };
    const nowMs = Date.now();
    const probeTimestamp = new Date(nowMs).toISOString();
    const snapshotChangedFromInitial = hasWorkerHealthSnapshotChanged(initialSnapshot, healthSnapshot);
    if (!hasWorkerHealthSnapshotChanged(worker, healthSnapshot) && !isWorkerLastSeenStale(worker.lastSeenAt, nowMs)) {
      const current = assertCurrentValid(await getWorkerRegistration(worker.workerNodeId, worker.localUserId));
      options.signal?.throwIfAborted();
      if (!hasWorkerHealthSnapshotChanged(current, healthSnapshot) && !isWorkerLastSeenStale(current.lastSeenAt, nowMs)) {
        return {
          impact: "inventory",
          snapshotChanged: snapshotChangedFromInitial,
          current,
          lastSeenAt: probeTimestamp,
        };
      }
    }

    return getSqlConnection().transaction(async (transaction) => {
      const current = assertCurrentValid(
        await getWorkerRegistration(worker.workerNodeId, worker.localUserId, transaction),
      );
      options.signal?.throwIfAborted();
      const impact = workerSnapshotImpact(current, { ...health, workerCapabilities });
      const snapshotChanged = snapshotChangedFromInitial || hasWorkerHealthSnapshotChanged(current, healthSnapshot);
      await updateWorkerHealthSnapshot({
        workerNodeId: worker.workerNodeId,
        localUserId: worker.localUserId,
        directory: health.workerDirectory,
        platform: health.workerPlatform ?? null,
        capabilities: workerCapabilities,
        acceptRemoteExecution: health.workerAcceptRemoteExecution,
        configRevision: health.workerConfigRevision,
        binaryVersion: health.binaryVersion,
        supportedProtocolVersions: health.supportedProtocolVersions,
        preferredProtocolVersion: health.preferredProtocolVersion,
        negotiatedProtocolVersion: health.protocolVersion,
      }, transaction);
      return {
        impact,
        snapshotChanged,
        current,
        lastSeenAt: probeTimestamp,
      };
    });
  }

  async checkWorkerReachability(
    userId: string,
    workerNodeId: string,
    options: { signal?: AbortSignal; expectedBinaryVersion?: string } = {},
  ): Promise<void> {
    requireMeshRuntimeRole("controller");
    const worker = await getWorkerRegistration(workerNodeId, userId);
    if (!worker || worker.grantStatus !== "active") {
      throw new DomainError(
        "mesh_worker_not_found",
        "The selected Mesh worker is not active.",
      );
    }
    const startedAt = performance.now();
    let probeResult: {
      impact: MeshStateEvent["impact"];
      snapshotChanged: boolean;
      current: MeshWorkerRegistration;
      lastSeenAt: string;
    };
    try {
      probeResult = await this.probeWorkerHealth({ worker, ...options });
    } catch (error) {
      if (!options.signal?.aborted
        && !(isDomainError(error) && error.code === "mesh_worker_binary_version_mismatch")
        && await this.recordWorkerHealth(worker, startedAt, "disconnected")) {
        meshStateEventEmitter.emit({ type: "mesh.changed", reason: "health", impact: "inventory" }, { userId });
      }
      throw error;
    }
    const connected = await this.recordWorkerHealth(worker, startedAt, "connected", {
      current: probeResult.current,
      lastSeenAt: probeResult.lastSeenAt,
    });
    if (!connected && !probeResult.snapshotChanged && probeResult.impact === "inventory") {
      return;
    }
    const transition = connected ? { connectedWorkerId: workerNodeId } : {};
    meshStateEventEmitter.emit(
      probeResult.impact === "inventory"
        ? { type: "mesh.changed", reason: "health", impact: probeResult.impact, ...transition }
        : {
            type: "mesh.changed",
            reason: "health",
            impact: probeResult.impact,
            ...transition,
            scope: { userId, workerNodeIds: [workerNodeId] },
          },
      { userId },
    );
  }

  async checkWorkerHealth(
    userId: string,
  ): Promise<void> {
    requireMeshRuntimeRole("controller");
    const workers = await listActiveWorkerRegistrations(userId);

    await Promise.all(workers.map(async (worker) => {
      try {
        await this.checkWorkerReachability(userId, worker.workerNodeId);
      } catch (error) {
        log.warn("Worker health check failed", {
          workerNodeId: worker.workerNodeId,
          error: String(error),
        });
      }
    }));
  }

  // --- Worker: receive health check ---

  async receiveHealthCheck(envelope: MeshHealthCheck): Promise<MeshHealthCheckResponse> {
    requireMeshRuntimeRole("worker");
    assertMeshPeerIdentity(
      envelope.senderPublicKey,
      envelope.senderFingerprint,
      "health check sender",
    );
    const signingPayload = buildMeshHealthCheckSigningPayload(envelope);
    const valid = await verifyMeshPayloadSignature(
      signingPayload,
      envelope.signature,
      envelope.senderPublicKey,
    );
    if (!valid) {
      throw new DomainError(
        "mesh_health_check_invalid_signature",
        "The health check signature is invalid.",
      );
    }
    const grant = await getControllerGrant(envelope.senderNodeId);
    if (!grant || grant.grantStatus !== "active") {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The health check sender does not have an active grant.",
      );
    }
    if (
      grant.controllerPublicKey !== envelope.senderPublicKey
      || grant.controllerFingerprint !== envelope.senderFingerprint
    ) {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The health check sender identity does not match the stored grant.",
      );
    }
    try {
      await updateControllerGrantProtocolMetadata({
        controllerNodeId: envelope.senderNodeId,
        controllerBinaryVersion: envelope.binaryVersion,
        controllerSupportedProtocolVersions: envelope.supportedProtocolVersions,
        controllerPreferredProtocolVersion: envelope.preferredProtocolVersion,
        controllerNegotiatedProtocolVersion: envelope.protocolVersion,
      });
    } catch (error) {
      log.warn("Mesh controller protocol metadata could not be persisted", {
        controllerNodeId: envelope.senderNodeId,
        error: String(error),
      });
    }
    log.debug("Received valid health check", {
      senderNodeId: envelope.senderNodeId,
    });
    const signing = await resolveMeshSigningCredentials(grant.workerKeyConfirmedFingerprint);
    const execution = await getWorkerExecutionConfig();
    const response = {
      ...meshProtocolProjection(envelope.protocolVersion),
      workerNodeId: signing.nodeId,
      controllerNodeId: envelope.senderNodeId,
      requestNonce: envelope.nonce,
      workerDirectory: execution.directory,
      workerPlatform: execution.platform,
      workerCapabilities: execution.capabilities,
      workerAcceptRemoteExecution: execution.acceptRemoteExecution,
      workerConfigRevision: execution.revision,
      binaryVersion: getLocalMeshProtocolMetadata().binaryVersion!,
    } satisfies Omit<MeshHealthCheckResponse, "signature">;
    return {
      ...response,
      signature: await signing.sign(
        buildMeshHealthCheckResponseSigningPayload(response),
      ),
    };
  }

  // --- Worker: enrollment against a controller ---

  async enrollWithController(input: {
    target: string;
    enrollmentToken: string;
    expectedFingerprint: string;
    tlsCertificate?: string;
  }): Promise<MeshControllerGrant> {
    requireMeshRuntimeRole("worker");
    log.info("Discovering Mesh enrollment target");
    const discovered = await discoverMeshEnrollmentTarget(input.target, {
      fetchFn: createMeshTlsFetch(input.target, input.tlsCertificate),
    });
    log.info("Mesh enrollment target discovered", {
      role: discovered.descriptor.role,
    });
    if (input.tlsCertificate && discovered.descriptor.role !== "controller") {
      throw new DomainError(
        "mesh_controller_tls_trust_unsupported",
        "Controller certificate trust requires a direct controller target, not a relay.",
      );
    }
    const outbound = discovered.descriptor.role === "controller" && isMeshWorkerRelayOnly();
    const identity = discovered.descriptor.role === "controller" && !outbound
      ? await ensureLocalMeshIdentityWithEndpoint()
      : await ensureLocalMeshNodeIdentity();
    const workerEncryptionPublicKey = identity.encryptionPublicKey;
    if (!workerEncryptionPublicKey) {
      throw new DomainError(
        "mesh_execution_encryption_key_invalid",
        "The local mesh identity has no usable encryption public key.",
      );
    }
    const instanceName = requireMeshInstanceName(identity);
    const execution = await getWorkerExecutionConfig();
    const localProtocol = getLocalMeshProtocolMetadata();
    const nonce = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const common = {
      workerNodeId: identity.nodeId,
      workerInstanceName: instanceName,
      workerPublicKey: identity.publicKey,
      workerFingerprint: identity.fingerprint,
      workerEncryptionPublicKey,
      workerDirectory: execution.directory,
      workerPlatform: execution.platform,
      workerCapabilities: execution.capabilities,
      workerAcceptRemoteExecution: execution.acceptRemoteExecution,
      workerConfigRevision: execution.revision,
      enrollmentToken: input.enrollmentToken,
      nonce,
      expiresAt,
    };
    let effectiveControllerFingerprint = input.expectedFingerprint;
    let controllerRoute: MeshPeerRoute;
    let workerTlsIdentity: Awaited<ReturnType<typeof getMeshWorkerTlsIdentity>> =
      null;

    if (discovered.descriptor.role === "controller") {
      if (outbound && discovered.descriptor.outboundWorker !== 1) {
        throw new DomainError(
          "mesh_outbound_worker_unsupported",
          "This controller does not support outbound workers. Upgrade the controller before joining.",
        );
      }
      if (discovered.descriptor.fingerprint !== input.expectedFingerprint) {
        const migrationProof = discovered.negotiatedProtocolVersion >= 9
          ? discovered.descriptor.signingKeyMigration
          : undefined;
        if (
          !migrationProof
          || !isValidSigningKeyMigrationProof(migrationProof, {
            scope: "mesh-node",
            nodeId: discovered.descriptor.nodeId,
            previousFingerprint: input.expectedFingerprint,
            nextPublicKey: discovered.descriptor.publicKey,
            nextFingerprint: discovered.descriptor.fingerprint,
          })
        ) {
          throw new DomainError(
            "mesh_enrollment_controller_mismatch",
            "The discovered controller fingerprint does not match the expected value.",
          );
        }
        effectiveControllerFingerprint = discovered.descriptor.fingerprint;
      }
      assertMeshPeerIdentity(
        discovered.descriptor.publicKey,
        discovered.descriptor.fingerprint,
        "discovered controller",
      );
      if (!outbound && !identity.meshEndpoint) {
        throw new DomainError(
          "mesh_endpoint_required",
          "This worker must have a configured mesh endpoint before direct enrollment.",
        );
      }
      if (!outbound) {
        assertMeshEndpointAllowed(identity.meshEndpoint!, "https");
        workerTlsIdentity = await getMeshWorkerTlsIdentity();
      }
      if (!outbound && !workerTlsIdentity) {
        throw new DomainError(
          "mesh_worker_tls_identity_missing",
          "The HTTPS worker TLS identity is missing from the data directory.",
        );
      }
      const directControllerRoute = {
        kind: "direct" as const,
        endpoint: discovered.target,
        transport: "https" as const,
        ...meshTargetTlsTrust(discovered.target, input.tlsCertificate),
      };
      controllerRoute = outbound ? {
          ...directControllerRoute,
          connection: "outbound" as const,
          targetNodeId: discovered.descriptor.nodeId,
        } : directControllerRoute;
    } else {
      if (
        discovered.descriptor.controllerFingerprint
          !== input.expectedFingerprint
      ) {
        const migrationProof = discovered.negotiatedProtocolVersion >= 9
          ? discovered.descriptor.controllerSigningKeyMigration
          : undefined;
        if (
          !migrationProof
          || !isValidSigningKeyMigrationProof(migrationProof, {
            scope: "mesh-node",
            ...(discovered.descriptor.controllerNodeId
              ? { nodeId: discovered.descriptor.controllerNodeId }
              : {}),
            previousFingerprint: input.expectedFingerprint,
            nextFingerprint: discovered.descriptor.controllerFingerprint,
          })
        ) {
          throw new DomainError(
            "mesh_enrollment_controller_mismatch",
            "The relay's controller fingerprint does not match the expected value.",
          );
        }
        effectiveControllerFingerprint = discovered.descriptor.controllerFingerprint;
      }
      if (!discovered.descriptor.controllerNodeId) {
        throw new DomainError(
          "mesh_enrollment_relay_unpaired",
          "The relay is not paired with a controller.",
        );
      }
      let relayFingerprint: string;
      try {
        relayFingerprint = getMeshRelayFingerprint(
          discovered.descriptor.publicKey,
        );
      } catch (error) {
        throw new DomainError(
          "mesh_enrollment_relay_identity_invalid",
          "The relay descriptor contains an invalid public identity.",
          { cause: error },
        );
      }
      if (relayFingerprint !== discovered.descriptor.fingerprint) {
        throw new DomainError(
          "mesh_enrollment_relay_identity_invalid",
          "The relay public key does not match its advertised fingerprint.",
        );
      }
      controllerRoute = {
        kind: "relay" as const,
        targetNodeId: discovered.descriptor.controllerNodeId,
        relayUrl: discovered.target,
        relayFingerprint: discovered.descriptor.fingerprint,
      };
      await workerRelayService.assertRouteCompatible(
        discovered.descriptor.controllerNodeId,
        controllerRoute,
      );
    }

    const sendEnrollment = async (): Promise<{
      envelope: MeshEnrollmentRequest;
      rawResponse: unknown;
    }> => {
      const unsignedEnvelope: Omit<MeshEnrollmentRequest, "signature"> = {
        ...meshProtocolProjection(discovered.negotiatedProtocolVersion),
        ...common,
        expectedControllerFingerprint: effectiveControllerFingerprint,
        binaryVersion: localProtocol.binaryVersion!,
        route: isMeshOutboundRoute(controllerRoute)
          ? {
              kind: "direct" as const, connection: "outbound" as const,
              endpoint: discovered.target, transport: "https" as const,
            }
          : controllerRoute.kind === "direct"
          ? {
              kind: "direct" as const,
              endpoint: identity.meshEndpoint!,
              transport: "https" as const,
              tlsCertificate: workerTlsIdentity!.certificate,
              tlsFingerprint: workerTlsIdentity!.fingerprint,
            }
          : {
              kind: "relay" as const,
              relayUrl: discovered.target,
              relayFingerprint: discovered.descriptor.fingerprint,
            },
      };
      const envelope = {
        ...unsignedEnvelope,
        signature: await signMeshPayload(
          buildMeshEnrollmentRequestSigningPayload(unsignedEnvelope),
        ),
      } as MeshEnrollmentRequest;
      let rawResponse: unknown;
      if (controllerRoute.kind === "direct") {
        const response = await postMeshControlMessage(
          {
            kind: "direct", endpoint: discovered.target, transport: "https",
            ...meshTargetTlsTrust(discovered.target, input.tlsCertificate),
          },
          "api/mesh/internal/enrollment",
          envelope,
          identity.nodeId,
        );
        rawResponse = await readMeshControlResponseJson<unknown>(response);
      } else {
        const connector = createMeshNodeRelayConnector({
          config: {
            relayUrl: discovered.target,
            relayFingerprint: discovered.descriptor.fingerprint,
            role: "worker",
            targetNodeId: controllerRoute.targetNodeId,
            enrollmentAdmission: input.enrollmentToken,
            protocolVersion: discovered.negotiatedProtocolVersion,
          },
        });
        try {
          await connector.connect();
          const transport = createMeshRelayPeerTransport(() => connector);
          const response = await postMeshControlMessage(
            controllerRoute,
            "api/mesh/internal/enrollment",
            envelope,
            identity.nodeId,
            { transport },
          );
          rawResponse = await readMeshControlResponseJson<unknown>(response);
        } finally {
          connector.close(1000, "Worker relay enrollment complete");
        }
      }
      return { envelope, rawResponse };
    };

    log.info("Sending Mesh worker enrollment request", {
      route: controllerRoute.kind,
    });
    const enrollmentAttempt = await sendEnrollment();
    log.info("Mesh worker enrollment response received");

    const parsedResponse = MeshEnrollmentResponseSchema.safeParse(
      enrollmentAttempt.rawResponse,
    );
    if (!parsedResponse.success) {
      throw new DomainError(
        "mesh_enrollment_response_invalid",
        "The controller enrollment response is incompatible or invalid.",
        { cause: parsedResponse.error },
      );
    }
    const body = parsedResponse.data;

    if (
      body.protocolVersion !== enrollmentAttempt.envelope.protocolVersion
      || body.workerNodeId !== identity.nodeId
      || body.controllerFingerprint !== effectiveControllerFingerprint
      || (
        controllerRoute.kind === "relay"
        && body.controllerNodeId !== controllerRoute.targetNodeId
      )
    ) {
      throw new DomainError(
        "mesh_enrollment_controller_mismatch",
        "The controller response fingerprint does not match the expected value.",
      );
    }
    assertMeshPeerIdentity(
      body.controllerPublicKey,
      body.controllerFingerprint,
      "enrollment controller",
    );
    const { signature: responseSignature, ...unsignedResponse } = body;
    if (!await verifyMeshPayloadSignature(
      buildMeshEnrollmentResponseSigningPayload(unsignedResponse),
      responseSignature,
      body.controllerPublicKey,
    )) {
      throw new DomainError(
        "mesh_enrollment_invalid_signature",
        "The controller enrollment response signature is invalid.",
      );
    }

    const existingGrant = await getControllerGrant(body.controllerNodeId);
    const decision = decideAcceptEnrollment({
      existingGrant,
      controllerNodeId: body.controllerNodeId,
      localNodeId: identity.nodeId,
    });

    if (controllerRoute.kind === "relay") {
      await workerRelayService.assertRouteCompatible(
        body.controllerNodeId,
        controllerRoute,
      );
    }
    if (
      decision.kind === "apply"
      || !meshRoutesEqual(existingGrant?.controllerRoute, controllerRoute)
    ) {
      let grant: MeshControllerGrant;
      try {
        grant = await saveControllerGrant({
          controllerNodeId: body.controllerNodeId,
          controllerInstanceName: body.controllerInstanceName,
          controllerPublicKey: body.controllerPublicKey,
          controllerFingerprint: body.controllerFingerprint,
          controllerEncryptionPublicKey: body.controllerEncryptionPublicKey,
          controllerRoute,
          controllerBinaryVersion: body.binaryVersion,
          controllerSupportedProtocolVersions: body.supportedProtocolVersions,
          controllerPreferredProtocolVersion: body.preferredProtocolVersion,
          controllerNegotiatedProtocolVersion: body.protocolVersion,
          workerKeyConfirmedFingerprint: identity.fingerprint,
        });
      } catch (error) {
        if (error instanceof InconsistentMeshControllerRelayGrantError) {
          throw new DomainError(
            "mesh_worker_relay_grants_inconsistent",
            error.message,
            { cause: error },
          );
        }
        throw error;
      }
      log.info("Mesh controller grant persisted");
      await workerRelayService.refresh();
      log.info("Mesh worker relay routes refreshed");
      return grant;
    }

    // idempotent — return existing grant
    await updateControllerGrantProtocolMetadata({
      controllerNodeId: body.controllerNodeId,
      controllerBinaryVersion: body.binaryVersion,
      controllerSupportedProtocolVersions: body.supportedProtocolVersions,
      controllerPreferredProtocolVersion: body.preferredProtocolVersion,
      controllerNegotiatedProtocolVersion: body.protocolVersion,
    });
    const grant = await getControllerGrant(body.controllerNodeId);
    await workerRelayService.refresh();
    log.info("Existing Mesh controller grant refreshed");
    return grant!;
  }

  // --- Worker: receive revocation notice ---

  async receiveRevocationNotice(
    envelope: MeshRevocationNotice,
  ): Promise<void> {
    requireMeshRuntimeRole("worker");
    assertMeshPeerIdentity(
      envelope.controllerPublicKey,
      envelope.controllerFingerprint,
      "revoking controller",
    );
    const signingPayload = buildMeshRevocationNoticeSigningPayload(envelope);
    const valid = await verifyMeshPayloadSignature(
      signingPayload,
      envelope.signature,
      envelope.controllerPublicKey,
    );
    if (!valid) {
      throw new DomainError(
        "mesh_revocation_invalid_signature",
        "The revocation notice signature is invalid.",
      );
    }
    if (Date.parse(envelope.expiresAt) <= Date.now()) {
      throw new DomainError(
        "mesh_revocation_expired",
        "The revocation notice has expired.",
      );
    }
    const identity = await ensureLocalMeshNodeIdentity();
    if (envelope.workerNodeId !== identity.nodeId) {
      throw new DomainError(
        "mesh_peer_target_invalid",
        "The revocation notice targets a different Mesh worker.",
      );
    }

    const grant = await getControllerGrant(envelope.controllerNodeId);
    if (!grant) {
      log.debug("Received revocation for unknown controller", {
        controllerNodeId: envelope.controllerNodeId,
      });
      return;
    }
    if (
      grant.controllerPublicKey !== envelope.controllerPublicKey
      || grant.controllerFingerprint !== envelope.controllerFingerprint
    ) {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The revocation notice identity does not match the stored grant.",
      );
    }

    if (grant.grantStatus === "active") {
      await revokeControllerGrant(envelope.controllerNodeId);
      await maybeDiscardLocalLegacyMeshSigningKey();
      log.info("Controller revoked this worker's grant", {
        controllerNodeId: envelope.controllerNodeId,
      });
    }
    const supervisorStopFile = process.env["CLANKY_WORKER_SUPERVISOR_STOP_FILE"];
    const stopWorker = supervisorStopFile && !(await listControllerGrants()).some(
      (controller) => controller.grantStatus === "active",
    );
    if (stopWorker) {
      // Persist the intentional stop before exiting so the workspace loop cannot resurrect it.
      await Bun.write(supervisorStopFile, "");
    }
    try {
      const { closeSshAgentContextsForController } = await import("./ssh-key-access-service");
      const results = await Promise.allSettled([
        meshExecutionGateway.closeSessionsForCaller(envelope.controllerNodeId),
        meshTerminalGateway.closeSessionsForCaller(envelope.controllerNodeId),
        closeSshAgentContextsForController(envelope.controllerNodeId),
      ]);
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "Revoked controller execution-resource cleanup failed.");
    } finally {
      if (stopWorker) {
        setTimeout(() => process.kill(process.pid, "SIGTERM"), MESH_WORKER_KILL_DELAY_MS);
      }
    }
  }

  async receiveWorkerKillRequest(
    envelope: MeshWorkerKillRequest,
  ): Promise<void> {
    requireMeshRuntimeRole("worker");
    assertMeshPeerIdentity(
      envelope.controllerPublicKey,
      envelope.controllerFingerprint,
      "killing controller",
    );
    const signingPayload = buildMeshWorkerKillRequestSigningPayload(envelope);
    const valid = await verifyMeshPayloadSignature(
      signingPayload,
      envelope.signature,
      envelope.controllerPublicKey,
    );
    if (!valid) {
      throw new DomainError(
        "mesh_worker_kill_invalid_signature",
        "The worker kill signature is invalid.",
      );
    }
    const now = Date.now();
    const expiresAt = Date.parse(envelope.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      throw new DomainError(
        "mesh_worker_kill_expired",
        "The worker kill request has expired.",
      );
    }
    if (expiresAt > now + MESH_WORKER_KILL_REQUEST_TTL_MS) {
      throw new DomainError(
        "mesh_worker_kill_expiry_invalid",
        "The worker kill request expiry is too far in the future.",
      );
    }
    const identity = await ensureLocalMeshNodeIdentity();
    if (envelope.workerNodeId !== identity.nodeId) {
      throw new DomainError(
        "mesh_peer_target_invalid",
        "The worker kill request targets a different Mesh worker.",
      );
    }

    const grant = await getControllerGrant(envelope.controllerNodeId);
    if (!grant || grant.grantStatus !== "active") {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The worker kill sender does not have an active grant.",
      );
    }
    if (
      grant.controllerPublicKey !== envelope.controllerPublicKey
      || grant.controllerFingerprint !== envelope.controllerFingerprint
    ) {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The worker kill sender identity does not match the stored grant.",
      );
    }
    const nonceClaim = await claimMeshWorkerKillNonce(
      envelope.nonce,
      new Date(expiresAt).toISOString(),
    );
    if (nonceClaim === "replay") {
      throw new DomainError(
        "mesh_worker_kill_replay",
        "The worker kill request has already been used.",
      );
    }
    if (nonceClaim === "capacity") {
      throw new DomainError(
        "mesh_worker_kill_capacity",
        "The worker kill request capacity has been reached.",
      );
    }

    log.info("Received worker kill command", {
      controllerNodeId: envelope.controllerNodeId,
    });
    setTimeout(
      () => process.exit(MESH_WORKER_KILL_EXIT_CODE),
      MESH_WORKER_KILL_DELAY_MS,
    );
  }

  // --- Worker: get status ---

  async getWorkerStatus(): Promise<MeshWorkerStatus> {
    requireMeshRuntimeRole("worker");
    const identity = addLocalMeshProtocolMetadata(
      await ensureLocalMeshIdentityWithEndpoint(),
    );
    const controllers = (await listControllerGrants()).filter(
      (grant) => grant.grantStatus === "active",
    );
    const execution = await getWorkerExecutionConfig();
    return {
      node: identity,
      execution,
      controllerCount: controllers.length,
      protocol: getLocalMeshProtocolMetadata(),
      activeSessions: {
        execution: meshExecutionGateway.getProtocolSessionCounts(),
        terminal: meshTerminalGateway.getProtocolSessionCounts(),
        tcpTunnel: meshTcpTunnelGateway.getProtocolSessionCounts(),
      },
    };
  }

  async getStatus(userId: string): Promise<MeshControllerStatus | MeshWorkerStatus> {
    return getMeshRuntimeRole() === "worker"
      ? await this.getWorkerStatus()
      : await this.getControllerStatus(userId);
  }

  // --- Shared: identity management ---

  async setInstanceName(
    instanceName: string,
  ): Promise<MeshNodeIdentity> {
    const identity = await setLocalMeshInstanceName(instanceName);
    meshStateEventEmitter.emit({ type: "mesh.changed", reason: "identity", impact: "inventory" });
    return identity;
  }

  async setWorkerDisplayName(
    userId: string,
    workerNodeId: string,
    displayName: string | null,
  ): Promise<MeshWorkerRegistration> {
    requireMeshRuntimeRole("controller");
    const updated = await updateWorkerDisplayName({
      workerNodeId,
      localUserId: userId,
      displayName,
    });
    if (!updated) {
      throw new DomainError(
        "mesh_worker_not_found",
        "The selected standalone Mesh worker is not active.",
      );
    }
    meshStateEventEmitter.emit(
      {
        type: "mesh.changed",
        reason: "identity",
        impact: "inventory",
      },
      { userId },
    );
    return updated;
  }

  async setEndpoint(
    endpoint: string,
  ): Promise<MeshNodeIdentity> {
    assertMeshEndpointAllowed(endpoint, "https");
    const identity = await setLocalMeshEndpoint(endpoint);
    meshStateEventEmitter.emit({ type: "mesh.changed", reason: "endpoint", impact: "inventory" });
    return identity;
  }
}

async function getWorkerExecutionConfig(): Promise<MeshWorkerExecutionConfig> {
  const identity = await ensureLocalMeshNodeIdentity();
  const directory = getMeshWorkerDirectory();
  const runtimeSnapshot = createExecutionHostRuntimeSnapshot(
    process.platform,
    process.arch,
  );
  return {
    directory,
    acceptRemoteExecution: isMeshWorkerExecutionEnabled(),
    ...runtimeSnapshot,
    revision: identity.execution.revision,
  };
}

function assertWorkerV8Capabilities(capabilities: ExecutionHostCapabilities): void {
  // Later execution-host extensions must not retroactively change the v8 baseline.
  const baseline = {
    commandExecution: 1, claudeHarness: 1, htmlArtifacts: 1, fileOperations: 2,
    directoryTree: 2, git: 2, managedWorktrees: 3, interactiveTerminal: 3,
    provisioning: 1, environmentLifecycle: 1, tcpTunnel: 1, serverHealth: 1,
  } satisfies ExecutionHostCapabilities;
  const missing = (Object.keys(baseline) as (keyof typeof baseline)[]).filter(
    (id) => !supportsExecutionHostCapability(capabilities, id, baseline[id]),
  );
  if (missing.length > 0) {
    throw new DomainError("mesh_execution_protocol_mismatch", `The worker is missing required Mesh v8 capabilities: ${missing.join(", ")}.`);
  }
}

export const meshManager = new MeshManager();
