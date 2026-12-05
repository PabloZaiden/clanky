/**
 * Actual transport security, including authenticated in-process relay streams.
 */
import { readRuntimeConfig, type RuntimeConfig } from "@/platform/server";
import { getRequestOriginInfo } from "@pablozaiden/webapp/server";
import { isSupportedMeshProtocolVersion, MESH_SUPPORTED_PROTOCOL_VERSIONS, type MeshProtocolVersion } from "@/shared/mesh-protocol";
import { DomainError } from "../domain/domain-error";

const relayRequestSecurity = new WeakMap<Request, { secure: boolean; protocolVersion: MeshProtocolVersion }>();
const directWorkspaceRequests = new WeakSet<Request>();
let serverRuntime: RuntimeConfig | undefined;

export function configureMeshRequestTransport(config: RuntimeConfig | undefined): void {
  serverRuntime = config;
}

export function markDirectWorkspaceRequest(request: Request): void {
  directWorkspaceRequests.add(request);
}

export function isDirectWorkspaceRequest(request: Request): boolean {
  return directWorkspaceRequests.has(request);
}

export function markMeshRelayRequestTransport(
  request: Request,
  transport: { secure: boolean; protocolVersion: MeshProtocolVersion },
): void {
  relayRequestSecurity.set(request, transport);
}

export function isSecureMeshRequest(request: Request, config?: RuntimeConfig): boolean {
  const relaySecurity = relayRequestSecurity.get(request);
  if (relaySecurity !== undefined) return relaySecurity.secure;
  const runtime = config ?? serverRuntime ?? readRuntimeConfig({ appName: "Clanky", envPrefix: "CLANKY", appDirectoryName: ".clanky" });
  // A configured public URL is not evidence that this particular hop used TLS.
  return getRequestOriginInfo(request, { trustProxy: runtime.trustProxy }).secure;
}

export function meshRequestProtocolVersions(request: Request): readonly MeshProtocolVersion[] {
  const relay = relayRequestSecurity.get(request);
  return isSecureMeshRequest(request)
    ? MESH_SUPPORTED_PROTOCOL_VERSIONS.filter((version) => relay === undefined || version === relay.protocolVersion)
    : [];
}

export function assertMeshTransportSecurity(version: MeshProtocolVersion, secure: boolean, transportVersion?: MeshProtocolVersion): void {
  if (!isSupportedMeshProtocolVersion(version)) {
    throw new DomainError("mesh_execution_protocol_mismatch", "The Mesh protocol version is unsupported.");
  }
  if (!secure) {
    throw new DomainError("mesh_tls_required", "TLS-only Mesh sessions require HTTPS/WSS on every hop.");
  }
  if (transportVersion !== undefined && version !== transportVersion) {
    throw new DomainError("mesh_execution_protocol_mismatch", "The Mesh stream does not support this generation.");
  }
}

export function assertMeshRequestTransport(request: Request, version: MeshProtocolVersion): void {
  assertMeshTransportSecurity(version, isSecureMeshRequest(request), relayRequestSecurity.get(request)?.protocolVersion);
}
