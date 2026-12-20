/**
 * Shared contracts for the controller-worker mesh.
 *
 * Controllers are full UI-capable Clanky installations that enroll and
 * manage workers. Workers are headless execution channels that accept
 * signed operations from their enrolled controllers. A worker may hold
 * independent grants from multiple controllers; controllers never learn
 * about each other and never join as peers.
 *
 * These types intentionally contain no private keys or browser
 * authentication data.
 */

import type {
  ExecutionHostCapabilities,
  ExecutionHostPlatform,
  ExecutionNodeConfiguration,
} from "./execution-host";
import type {
  MeshProtocolGeneration,
  MeshProtocolMetadata,
  MeshProtocolVersion,
} from "./mesh-protocol";

export const MESH_TRANSPORTS = ["https", "http"] as const;
export type MeshTransport = (typeof MESH_TRANSPORTS)[number];
export const MESH_DIRECT_TLS_TRUST_MODES = ["none", "system", "pinned"] as const;
export type MeshDirectTlsTrustMode =
  (typeof MESH_DIRECT_TLS_TRUST_MODES)[number];
export const MESH_PEER_ROUTE_KINDS = ["direct", "relay"] as const;
export type MeshPeerRouteKind = (typeof MESH_PEER_ROUTE_KINDS)[number];
export const MESH_INSTANCE_NAME_MAX_LENGTH = 64;
export const MESH_WORKER_KILL_REQUEST_TTL_MS = 60_000;
export const MESH_RUNTIME_SNAPSHOT_HEADER =
  "x-clanky-mesh-runtime-snapshot-version";
export const MESH_RUNTIME_SNAPSHOT_VERSION = 1;

export const MESH_GRANT_STATUSES = ["active", "revoked"] as const;
export type MeshGrantStatus = (typeof MESH_GRANT_STATUSES)[number];
export const MESH_WORKER_REGISTRATION_SCOPES = ["global", "workspace"] as const;
export type MeshWorkerRegistrationScope = (typeof MESH_WORKER_REGISTRATION_SCOPES)[number];

/** Public identity of a mesh node (controller or worker). */
export interface MeshNodeIdentity {
  nodeId: string;
  instanceName: string | null;
  meshEndpoint: string | null;
  publicKey: string;
  fingerprint: string;
  encryptionPublicKey: string;
  execution: ExecutionNodeConfiguration;
  createdAt: string;
  updatedAt: string;
  /** Runtime metadata is added by status/discovery boundaries. */
  binaryVersion?: string;
  supportedProtocolVersions?: MeshProtocolGeneration[];
  preferredProtocolVersion?: MeshProtocolGeneration;
  negotiatedProtocolVersion?: MeshProtocolVersion | null;
}

export interface MeshListenerPeerRoute {
  kind: "direct";
  connection?: "inbound";
  endpoint: string;
  transport: MeshTransport;
  tlsTrust: MeshDirectTlsTrustMode;
  tlsCertificate: string | null;
  tlsFingerprint: string | null;
}

export interface MeshOutboundPeerRoute {
  kind: "direct";
  connection: "outbound";
  endpoint: string;
  targetNodeId: string;
  transport: "https";
  tlsTrust: "system" | "pinned";
  tlsCertificate: string | null;
  tlsFingerprint: string | null;
}

export type MeshDirectPeerRoute = MeshListenerPeerRoute | MeshOutboundPeerRoute;

export function isMeshOutboundRoute(
  route: MeshPeerRoute | null | undefined,
): route is MeshOutboundPeerRoute {
  return route?.kind === "direct" && route.connection === "outbound";
}

export interface MeshRelayPeerRoute {
  kind: "relay";
  targetNodeId: string;
  relayUrl: string;
  relayFingerprint: string;
}

export type MeshPeerRoute = MeshDirectPeerRoute | MeshRelayPeerRoute;

/**
 * Worker execution configuration. This is worker-owned and not remotely
 * configurable by any controller.
 */
export interface MeshWorkerExecutionConfig {
  directory: string;
  acceptRemoteExecution: boolean;
  platform: ExecutionHostPlatform | null;
  capabilities: ExecutionHostCapabilities;
  revision: number;
}

/**
 * A controller's registration of an enrolled worker.
 * Stored on the controller side.
 */
export interface MeshWorkerRegistration {
  workerNodeId: string;
  workerInstanceName: string | null;
  displayName: string | null;
  workerEndpoint: string;
  workerTransport: MeshTransport;
  workerPublicKey: string;
  workerFingerprint: string;
  workerEncryptionPublicKey: string;
  workerTlsCertificate: string | null;
  workerTlsFingerprint: string | null;
  route: MeshPeerRoute;
  workerDirectory: string | null;
  workerPlatform: ExecutionHostPlatform | null;
  workerCapabilities: ExecutionHostCapabilities | null;
  workerAcceptRemoteExecution: boolean;
  workerConfigRevision: number;
  registrationScope?: MeshWorkerRegistrationScope;
  workspaceWorkerEnrollmentId?: string | null;
  workspaceId?: string | null;
  grantStatus: MeshGrantStatus;
  localUserId: string;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
  workerBinaryVersion?: string | null;
  workerSupportedProtocolVersions?: MeshProtocolGeneration[];
  workerPreferredProtocolVersion?: MeshProtocolGeneration;
  workerNegotiatedProtocolVersion?: MeshProtocolVersion | null;
  controllerKeyConfirmedFingerprint?: string | null;
}

/**
 * A worker's independent grant from a single controller.
 * Stored on the worker side. Multiple controllers may independently
 * enroll the same worker; each grant is isolated.
 */
export interface MeshControllerGrant {
  controllerNodeId: string;
  controllerInstanceName: string | null;
  controllerPublicKey: string;
  controllerFingerprint: string;
  controllerEncryptionPublicKey: string;
  controllerRoute: MeshPeerRoute | null;
  grantStatus: MeshGrantStatus;
  createdAt: string;
  updatedAt: string;
  controllerBinaryVersion?: string | null;
  controllerSupportedProtocolVersions?: MeshProtocolGeneration[];
  controllerPreferredProtocolVersion?: MeshProtocolGeneration;
  controllerNegotiatedProtocolVersion?: MeshProtocolVersion | null;
  workerKeyConfirmedFingerprint?: string | null;
}

export interface MeshRouteSecurity {
  protocolVersion: MeshProtocolVersion | null;
  payloadProtection: "trusted-tls" | "unavailable";
  fallbackReason: "tls-unavailable" | "protocol-unavailable" | "revoked" | null;
}

export type MeshWorkerConnectionStatus = "checking" | "connected" | "disconnected";

/** Aggregated mesh status for controllers. */
export interface MeshControllerStatus {
  node: MeshNodeIdentity;
  workers: Array<MeshWorkerRegistration & {
    routeSecurity: MeshRouteSecurity;
    connectionStatus: MeshWorkerConnectionStatus;
  }>;
  protocol: MeshProtocolMetadata;
}

/** Aggregated mesh status for workers. */
export interface MeshWorkerStatus {
  node: MeshNodeIdentity;
  execution: MeshWorkerExecutionConfig;
  controllerCount: number;
  protocol: MeshProtocolMetadata;
  activeSessions: {
    execution: Record<MeshProtocolVersion, number>;
    terminal: Record<MeshProtocolVersion, number>;
    tcpTunnel: Record<MeshProtocolVersion, number>;
  };
}

export type MeshStatusRecord = MeshControllerStatus | MeshWorkerStatus;

export function getMeshWorkerDisplayName(
  worker: Pick<MeshWorkerRegistration, "displayName" | "workerInstanceName" | "workerNodeId">,
): string {
  return worker.displayName?.trim() || worker.workerInstanceName?.trim() || worker.workerNodeId;
}

export function isMeshWorkerStatus(
  status: MeshStatusRecord,
): status is MeshWorkerStatus {
  return "controllerCount" in status;
}
