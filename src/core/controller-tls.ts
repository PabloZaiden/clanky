import { X509Certificate } from "node:crypto";
import { createLogger } from "@pablozaiden/webapp/server";
import { DomainError } from "../domain/domain-error";
import { getDataDir, getSqlExecutor } from "../persistence/database";
import {
  createControllerTlsIdentity,
  readControllerTlsIdentity,
  writeControllerTlsIdentity,
  type ControllerTlsIdentity,
} from "../persistence/controller-tls";
import { normalizeMeshEnrollmentTarget } from "./mesh-target-discovery";
import { isP384Key } from "../lib/key-algorithms";
import { assertSelfSignedTlsCertificate } from "../lib/tls-certificate";
import { createMeshTlsRotation } from "../lib/mesh-tls-rotation";
import {
  ensureLocalMeshNodeIdentity,
  signMeshPayload,
  signMeshPayloadLegacy,
} from "../persistence/mesh-node-identity";
import { readStoredServerConfiguration, updateLocalServerConfiguration } from "../persistence/server-configuration";

const log = createLogger("core:controller-tls");
let activeIdentity: ControllerTlsIdentity | undefined;

async function hasUnmigratedDirectOutboundWorkers(primaryFingerprint: string): Promise<boolean> {
  const row = await getSqlExecutor().get<{ found: number }>(`
    SELECT 1 AS found FROM mesh_worker_registrations
    WHERE grant_status = 'active'
      AND route_kind = 'direct-outbound'
      AND (
        controller_key_confirmed_fingerprint IS NULL
        OR controller_key_confirmed_fingerprint != $1
        OR worker_negotiated_protocol_version IS NULL
        OR worker_negotiated_protocol_version < 9
      )
    LIMIT 1
  `, [primaryFingerprint]);
  return Boolean(row);
}

function controllerEndpoint(endpoint: string): string {
  const normalized = normalizeMeshEnrollmentTarget(endpoint);
  if (["0.0.0.0", "[::]"].includes(new URL(normalized).hostname)) {
    throw new DomainError("controller_tls_endpoint_invalid", "The controller endpoint must name a reachable host, not a wildcard bind address.");
  }
  if (new URL(normalized).hostname.startsWith("[")) {
    throw new DomainError("controller_tls_endpoint_unsupported", "Use an IPv4 address or DNS hostname. This Bun runtime cannot validate WebSockets addressed by a literal IPv6 URL.");
  }
  return normalized;
}

export async function configureControllerTls(input: {
  enabled: boolean;
  endpoint?: string;
  rotate?: boolean;
}): Promise<ControllerTlsIdentity | null> {
  const dataDir = getDataDir();
  const { config } = await readStoredServerConfiguration(dataDir);
  let identity: ControllerTlsIdentity | null = null;
  let replace = false;
  if (input.enabled) {
    const endpoint = controllerEndpoint(input.endpoint ?? String(config.serve?.options?.["managed-tls-endpoint"] ?? ""));
    // Deliberate rotation can recover a lost, malformed or expired identity.
    const existing = input.rotate ? null : await readControllerTlsIdentity();
    if (!existing && config.serve?.options?.["managed-tls"] === true && !input.rotate) {
      throw new DomainError("controller_tls_identity_missing", "The enabled controller has lost its TLS identity. Explicitly rotate it and re-enroll workers.");
    }
    if (existing && new URL(existing.endpoint).hostname !== new URL(endpoint).hostname) {
      throw new DomainError("controller_tls_endpoint_changed", "Changing the controller hostname requires explicit TLS rotation and fresh worker enrollment.");
    }
    identity = existing ? { ...existing, endpoint } : await createControllerTlsIdentity(endpoint);
    replace = Boolean(existing || input.rotate);
  }
  const next = identity;
  await updateLocalServerConfiguration(dataDir, async (config, db) => {
    if (next) await writeControllerTlsIdentity(next, { replace }, db);
    return {
      ...config,
      ...(next ? {
        server: {
          ...config.server,
          port: Number(new URL(next.endpoint).port || "443"),
        },
      } : {}),
      serve: {
        ...config.serve,
        options: {
          ...config.serve?.options,
          "managed-tls": input.enabled,
          ...(next ? { "managed-tls-endpoint": next.endpoint } : {}),
        },
      },
    };
  });
  return next;
}

export async function loadManagedControllerTls(endpoint: string, nodeId: string): Promise<ControllerTlsIdentity> {
  const normalized = controllerEndpoint(endpoint);
  let identity = await readControllerTlsIdentity();
  if (!identity || (await readStoredServerConfiguration()).config.serve?.options?.["managed-tls"] !== true) {
    const configured = await configureControllerTls({ enabled: true, endpoint: normalized });
    if (!configured) throw new Error("Managed controller TLS initialization did not create an identity.");
    identity = configured;
  }
  if (new URL(identity.endpoint).hostname !== new URL(normalized).hostname) {
    throw new DomainError("controller_tls_endpoint_changed", "Changing the controller hostname requires explicit TLS rotation.");
  }
  if (!isP384Key(new X509Certificate(identity.certificate).publicKey)) {
    const localIdentity = await ensureLocalMeshNodeIdentity();
    if (await hasUnmigratedDirectOutboundWorkers(localIdentity.fingerprint)) {
      log.info("Deferring managed controller TLS rotation to P-384 until all active direct-outbound workers upgrade to Mesh v9", {
        nodeId,
        endpoint: normalized,
      });
      return { ...identity, endpoint: normalized };
    }
    const replacement = await createControllerTlsIdentity(normalized);
    replacement.rotation = await createMeshTlsRotation(
      identity,
      replacement,
      normalized,
      nodeId,
      signMeshPayload,
      signMeshPayloadLegacy,
    );
    await writeControllerTlsIdentity(replacement, { replace: true });
    return replacement;
  }
  return { ...identity, endpoint: normalized };
}

export function setActiveControllerTls(identity: ControllerTlsIdentity | undefined): void {
  activeIdentity = identity;
}

export async function getControllerTlsClientOptions(dataDir: string): Promise<Bun.TLSOptions> {
  const identity = await readControllerTlsIdentity(dataDir);
  if (!identity) {
    throw new DomainError("controller_tls_identity_missing", "The managed controller TLS identity is unavailable.");
  }
  return { ca: identity.certificate, rejectUnauthorized: true };
}

export function getControllerEnrollmentCertificate(target: string): string | undefined {
  if (!activeIdentity) return undefined;
  if (new URL(target).origin !== activeIdentity.endpoint) return undefined;
  assertSelfSignedTlsCertificate(activeIdentity.certificate, new URL(target).hostname, activeIdentity.fingerprint);
  return activeIdentity.certificate;
}
