import { defineRoutes } from "@/platform/server";
import { excludeFromAllAutomation } from "../execution-automation";
import { describeMeshWorkerGeneration } from "../../core/mesh-worker-generation";
import { assertMeshRequestTransport, meshRequestProtocolVersions } from "../../core/mesh-transport-security";
import {
  MeshEnrollmentRequestSchema,
  MeshHealthCheckSchema,
  MeshIdentityMigrationRequestSchema,
  MeshRevocationNoticeSchema,
  MeshWorkerKillRequestSchema,
} from "@/contracts/schemas/mesh";
import { receiveMeshIdentityMigration } from "../../core/mesh-identity-migration";
import {
  MESH_RUNTIME_SNAPSHOT_HEADER,
  MESH_RUNTIME_SNAPSHOT_VERSION,
} from "@/shared/mesh";
import {
  MESH_BINARY_VERSION_HEADER,
  MESH_PROTOCOL_VERSION_HEADER,
  MESH_PROTOCOL_VERSIONS_HEADER,
  serializeMeshProtocolVersions,
} from "@/shared/mesh-protocol";
import { meshManager } from "../../core/mesh-manager";
import { requireMeshRuntimeRole } from "../../core/mesh-runtime";
import { getMeshRelayRequestInitiatorNodeId } from "../../core/mesh-relay-http";
import { errorResponse } from "../helpers";
import { parseAndValidate } from "../validation";
import {
  internalMeshErrorResponse,
  validateMeshIdentityHeaders,
} from "./shared";
import { getLocalMeshProtocolMetadata } from "../../core/mesh-protocol-version";

export const meshControlRoutes = defineRoutes({
  "/api/mesh/internal/protocol": {
    // Peer discovery has no browser user; it reveals only signed public node
    // identity/version metadata, never grants, users, credentials or paths.
    auth: "public", sameOrigin: "never",
    description: "Negotiate the worker generation before sending a Mesh contract.",
    operations: {
      GET: { requestSchema: undefined, querySchema: undefined, automation: excludeFromAllAutomation("infrastructure", "Internal Mesh wire-generation negotiation, not user automation.") },
    },
    tags: ["mesh", "internal", "discovery"],
    async GET(req): Promise<Response> {
      try {
        const descriptor = await describeMeshWorkerGeneration(
          req.headers.get(MESH_PROTOCOL_VERSIONS_HEADER),
          req.headers.get("x-clanky-mesh-request-id"),
          meshRequestProtocolVersions(req),
        );
        return Response.json(descriptor, { headers: {
          [MESH_PROTOCOL_VERSION_HEADER]: String(descriptor.protocolVersion),
          [MESH_PROTOCOL_VERSIONS_HEADER]: serializeMeshProtocolVersions(),
        } });
      } catch (error) { return internalMeshErrorResponse(error); }
    },
  },
  "/api/mesh/internal/identity-migration": {
    auth: "public",
    sameOrigin: "never",
    description: "Exchange signed P-384 signing-key migration proofs between an enrolled controller and worker.",
    operations: {
      POST: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: excludeFromAllAutomation("infrastructure", "Signed internal Mesh cryptographic identity migration protocol."),
      },
    },
    tags: ["mesh", "internal", "migration"],
    async POST(req): Promise<Response> {
      const parsed = await parseAndValidate(MeshIdentityMigrationRequestSchema, req);
      if (!parsed.success) return parsed.response;
      const headerError = validateMeshIdentityHeaders(
        req,
        parsed.data.controllerNodeId,
        parsed.data.nonce,
        "Mesh identity headers do not match the identity migration request.",
      );
      if (headerError) return headerError;
      try {
        assertMeshRequestTransport(req, parsed.data.protocolVersion);
        requireMeshRuntimeRole("worker");
        return Response.json(await receiveMeshIdentityMigration(parsed.data));
      } catch (error) {
        return internalMeshErrorResponse(error);
      }
    },
  },
  "/api/mesh/internal/enrollment": {
    auth: "public",
    sameOrigin: "never",
    description: "Receive a signed worker enrollment request.",
    operations: {
      POST: { requestSchema: undefined, querySchema: undefined, automation: excludeFromAllAutomation("infrastructure", "Signed internal Mesh enrollment and trust protocol.") },
    },
    tags: ["mesh", "internal"],
    async POST(req): Promise<Response> {
      const parsed = await parseAndValidate(MeshEnrollmentRequestSchema, req);
      if (!parsed.success) return parsed.response;
      const headerError = validateMeshIdentityHeaders(
        req,
        parsed.data.workerNodeId,
        parsed.data.workerNodeId,
        "Mesh identity headers do not match the signed request.",
      );
      if (headerError) return headerError;
      const relayInitiatorNodeId = getMeshRelayRequestInitiatorNodeId(req);
      const requestedRouteKind = parsed.data.route.kind;
      const relayIdentityMatches =
        relayInitiatorNodeId !== undefined
        && relayInitiatorNodeId === parsed.data.workerNodeId;
      if (
        (
          requestedRouteKind === "relay"
          && !relayIdentityMatches
        )
        || (
          requestedRouteKind !== "relay"
          && relayInitiatorNodeId !== undefined
        )
      ) {
        return errorResponse(
          "mesh_enrollment_relay_identity_mismatch",
          "Relay enrollment must use a supported relay protocol and originate from the signed worker identity.",
          403,
        );
      }
      try {
        assertMeshRequestTransport(req, parsed.data.protocolVersion);
        requireMeshRuntimeRole("controller");
        return Response.json(await meshManager.receiveEnrollmentRequest(parsed.data));
      } catch (error) {
        return internalMeshErrorResponse(error);
      }
    },
  },
  "/api/mesh/internal/revocation": {
    auth: "public",
    sameOrigin: "never",
    description: "Receive a signed revocation from an enrolled controller.",
    operations: {
      POST: { requestSchema: undefined, querySchema: undefined, automation: excludeFromAllAutomation("infrastructure", "Signed internal Mesh trust-revocation protocol.") },
    },
    tags: ["mesh", "internal"],
    async POST(req): Promise<Response> {
      const parsed = await parseAndValidate(MeshRevocationNoticeSchema, req);
      if (!parsed.success) return parsed.response;
      const headerError = validateMeshIdentityHeaders(
        req,
        parsed.data.controllerNodeId,
        parsed.data.controllerNodeId,
        "Mesh identity headers do not match the signed revocation.",
      );
      if (headerError) return headerError;
      try {
        assertMeshRequestTransport(req, parsed.data.protocolVersion);
        requireMeshRuntimeRole("worker");
        await meshManager.receiveRevocationNotice(parsed.data);
        return Response.json({ success: true });
      } catch (error) {
        return internalMeshErrorResponse(error);
      }
    },
  },
  "/api/mesh/internal/kill": {
    auth: "public",
    sameOrigin: "never",
    description: "Receive a signed worker termination request from an enrolled controller.",
    operations: {
      POST: { requestSchema: undefined, querySchema: undefined, automation: excludeFromAllAutomation("infrastructure", "Signed internal Mesh worker-lifecycle protocol.") },
    },
    tags: ["mesh", "internal", "lifecycle"],
    async POST(req): Promise<Response> {
      const parsed = await parseAndValidate(MeshWorkerKillRequestSchema, req);
      if (!parsed.success) return parsed.response;
      const headerError = validateMeshIdentityHeaders(
        req,
        parsed.data.controllerNodeId,
        parsed.data.nonce,
        "Mesh identity headers do not match the worker kill request.",
      );
      if (headerError) return headerError;
      try {
        assertMeshRequestTransport(req, parsed.data.protocolVersion);
        requireMeshRuntimeRole("worker");
        await meshManager.receiveWorkerKillRequest(parsed.data);
        return Response.json({ success: true, message: "Worker is shutting down." });
      } catch (error) {
        return internalMeshErrorResponse(error);
      }
    },
  },
  "/api/mesh/internal/health": {
    auth: "public",
    sameOrigin: "never",
    description: "Receive a signed mesh transport health check from another node.",
    operations: {
      POST: { requestSchema: undefined, querySchema: undefined, automation: excludeFromAllAutomation("infrastructure", "Signed internal Mesh transport-health protocol.") },
    },
    tags: ["mesh", "internal", "health"],
    async POST(req): Promise<Response> {
      const parsed = await parseAndValidate(MeshHealthCheckSchema, req);
      if (!parsed.success) return parsed.response;
      const headerError = validateMeshIdentityHeaders(
        req,
        parsed.data.senderNodeId,
        parsed.data.nonce,
        "Mesh identity headers do not match the signed health check.",
      );
      if (headerError) return headerError;
      try {
        assertMeshRequestTransport(req, parsed.data.protocolVersion);
        requireMeshRuntimeRole("worker");
        const includeRuntimeSnapshot =
          req.headers.get(MESH_RUNTIME_SNAPSHOT_HEADER)
            === String(MESH_RUNTIME_SNAPSHOT_VERSION);
        return Response.json(
          await meshManager.receiveHealthCheck(parsed.data, {
            includeRuntimeSnapshot,
          }),
          {
            headers: {
              ...(includeRuntimeSnapshot
                ? {
                    [MESH_RUNTIME_SNAPSHOT_HEADER]: String(
                      MESH_RUNTIME_SNAPSHOT_VERSION,
                    ),
                  }
                : {}),
              [MESH_BINARY_VERSION_HEADER]: getLocalMeshProtocolMetadata()
                .binaryVersion ?? "",
              [MESH_PROTOCOL_VERSIONS_HEADER]: serializeMeshProtocolVersions(),
              [MESH_PROTOCOL_VERSION_HEADER]: String(parsed.data.protocolVersion),
            },
          },
        );
      } catch (error) {
        return internalMeshErrorResponse(error);
      }
    },
  },
});
