/**
 * Request schemas for controller-worker mesh management.
 *
 * Controllers enroll workers via single-use tokens. Workers store independent
 * grants. No membership gossip, no roster propagation, no peer-to-peer
 * relationships.
 */

import { z } from "zod";
import { MESH_EXECUTION_CONTROL_VERSION } from "@/shared/mesh-execution";
import {
  MESH_INSTANCE_NAME_MAX_LENGTH,
} from "@/shared/mesh";
import {
  ExecutionHostCapabilitiesSchema,
  ExecutionHostPlatformSchema,
} from "./execution-host";
import { ControllerRelayNameSchema, ControllerRelayUrlSchema } from "./mesh-relay";
import { SigningKeyMigrationProofSchema } from "./crypto-migration";
import {
  assertMeshProtocolMetadata,
  MeshProtocolGenerationSchema,
  MeshProtocolVersionsSchema,
  MeshProtocolVersionSchema,
} from "./mesh-protocol";

export const MeshTransportSchema = z.literal("https");
export const MeshInstanceNameSchema = z.string()
  .trim()
  .min(1)
  .max(MESH_INSTANCE_NAME_MAX_LENGTH)
  .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), {
    message: "instance name must not contain control characters",
  });

export const MeshEndpointSchema = z.string().trim().url().superRefine((value, context) => {
  const protocol = new URL(value).protocol;
  if (protocol !== "https:") {
    context.addIssue({
      code: "custom",
      message: "mesh endpoint must use https",
    });
  }
});
export const MeshOriginSchema = MeshEndpointSchema.superRefine((value, context) => {
  const url = new URL(value);
  if (
    url.username
    || url.password
    || url.pathname !== "/"
    || url.search
    || url.hash
  ) {
    context.addIssue({
      code: "custom",
      message: "mesh target must be an absolute HTTPS origin",
    });
  }
});
export const MeshEnrollmentRouteSchema = z.enum(["direct", "relay"]);
const MeshVersionMetadata = {
  protocolVersion: MeshProtocolVersionSchema,
  supportedProtocolVersions: MeshProtocolVersionsSchema,
  preferredProtocolVersion: MeshProtocolGenerationSchema,
};

export const MeshWorkerProtocolDescriptorSchema = z.object({
  protocolVersion: MeshProtocolVersionSchema,
  nodeId: z.string().min(1).max(200), fingerprint: z.string().min(1).max(200),
  requestNonce: z.string().min(1).max(200), binaryVersion: z.string().min(1).max(200),
  supportedProtocolVersions: MeshProtocolVersionsSchema,
  preferredProtocolVersion: MeshProtocolGenerationSchema,
  controlTools: z.literal(MESH_EXECUTION_CONTROL_VERSION),
  continuity: z.literal(1),
  encryptionPublicKey: z.string().min(1).max(2048),
  signingKeyMigration: SigningKeyMigrationProofSchema.optional(),
  signature: z.string().min(1).max(16_384),
}).strict().superRefine((value, context) => {
  assertMeshProtocolMetadata(value, context);
  if (value.protocolVersion < 9 && value.signingKeyMigration !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["signingKeyMigration"],
      message: "signingKeyMigration is only supported on Mesh protocol v9 or newer",
    });
  }
});
export type MeshWorkerProtocolDescriptor = z.infer<typeof MeshWorkerProtocolDescriptorSchema>;

export const MeshIdentityMigrationRequestSchema = z.object({
  protocolVersion: z.literal(9),
  controllerNodeId: z.string().trim().min(1),
  controllerPublicKey: z.string().min(1),
  controllerFingerprint: z.string().trim().min(1),
  controllerEncryptionPublicKey: z.string().min(1),
  confirmedWorkerFingerprint: z.string().trim().min(1),
  controllerSigningKeyMigration: SigningKeyMigrationProofSchema.optional(),
  nonce: z.string().trim().min(1).max(200),
  sentAt: z.string().datetime(),
  signature: z.string().trim().min(1),
  legacySignature: z.string().trim().min(1).optional(),
}).strict();

export const MeshIdentityMigrationResponseSchema = z.object({
  protocolVersion: z.literal(9),
  workerNodeId: z.string().trim().min(1),
  controllerNodeId: z.string().trim().min(1),
  requestNonce: z.string().trim().min(1).max(200),
  workerPublicKey: z.string().min(1),
  workerFingerprint: z.string().trim().min(1),
  workerEncryptionPublicKey: z.string().min(1),
  confirmedControllerFingerprint: z.string().trim().min(1),
  workerSigningKeyMigration: SigningKeyMigrationProofSchema.optional(),
  workerLegacyRetired: z.boolean(),
  signature: z.string().trim().min(1),
}).strict();

export type MeshIdentityMigrationRequest = z.infer<typeof MeshIdentityMigrationRequestSchema>;
export type MeshIdentityMigrationResponse = z.infer<typeof MeshIdentityMigrationResponseSchema>;

// --- Controller-side enrollment token ---

export const CreateMeshEnrollmentTokenRequestSchema = z.object({
  name: z.string().trim().min(1).max(120).default("Mesh enrollment"),
  ttlSeconds: z.number().int().min(60).max(86_400).default(900),
  route: MeshEnrollmentRouteSchema.default("direct"),
  relayName: ControllerRelayNameSchema.optional(),
}).refine((input) => input.relayName === undefined || input.route === "relay", {
  path: ["relayName"],
  message: "A relay can only be selected for a relay enrollment.",
});

export const CreateWorkspaceWorkerEnrollmentRequestSchema =
  CreateMeshEnrollmentTokenRequestSchema;

// --- Controller-side identity and configuration ---

export const UpdateMeshInstanceNameSchema = z.object({
  instanceName: MeshInstanceNameSchema,
});

export const UpdateMeshEndpointSchema = z.object({
  meshEndpoint: MeshEndpointSchema,
});

// --- Controller-side worker revocation ---

export const RevokeMeshWorkerRequestSchema = z.object({
  workerNodeId: z.string().trim().min(1),
});

export const EnrollMeshWorkerRequestSchema = z.object({
  target: MeshOriginSchema,
  enrollmentToken: z.string().trim().min(1),
  expectedControllerFingerprint: z.string().trim().min(1),
});

// --- Worker enrollment request (worker → controller) ---

const MeshEnrollmentRequestCommonSchema = z.object({
  workerNodeId: z.string().trim().min(1),
  workerInstanceName: MeshInstanceNameSchema.nullable().optional(),
  workerPublicKey: z.string().min(1),
  workerFingerprint: z.string().trim().min(1),
  workerEncryptionPublicKey: z.string().min(1),
  workerDirectory: z.string().trim().min(1).max(16_384),
  workerPlatform: ExecutionHostPlatformSchema.nullable().optional(),
  workerCapabilities: ExecutionHostCapabilitiesSchema,
  workerAcceptRemoteExecution: z.boolean(),
  workerConfigRevision: z.number().int().min(1),
  enrollmentToken: z.string().trim().min(1),
  expectedControllerFingerprint: z.string().trim().min(1),
  nonce: z.string().trim().min(1),
  expiresAt: z.string().datetime(),
  signature: z.string().trim().min(1),
});

const MeshEnrollmentDirectRouteSchema = z.object({
  kind: z.literal("direct"),
  endpoint: MeshEndpointSchema,
  transport: MeshTransportSchema,
  tlsCertificate: z.string().trim().min(1),
  tlsFingerprint: z.string().trim().min(1),
}).strict();

const MeshEnrollmentOutboundRouteSchema = z.object({
  kind: z.literal("direct"),
  connection: z.literal("outbound"),
  endpoint: MeshOriginSchema,
  transport: MeshTransportSchema,
}).strict();

const MeshEnrollmentRelayRouteSchema = z.object({
  kind: z.literal("relay"),
  relayUrl: ControllerRelayUrlSchema,
  relayFingerprint: z.string().trim().min(1),
}).strict();

export const MeshEnrollmentRequestSchema = MeshEnrollmentRequestCommonSchema.extend({
  ...MeshVersionMetadata,
  binaryVersion: z.string().trim().min(1).max(200),
  route: z.union([
    MeshEnrollmentDirectRouteSchema,
    MeshEnrollmentOutboundRouteSchema,
    MeshEnrollmentRelayRouteSchema,
  ]),
}).strict().superRefine(assertMeshProtocolMetadata);

const MeshEnrollmentResponseCommonSchema = z.object({
  workerNodeId: z.string().trim().min(1),
  controllerNodeId: z.string().trim().min(1),
  controllerInstanceName: MeshInstanceNameSchema.nullable(),
  controllerPublicKey: z.string().min(1),
  controllerFingerprint: z.string().trim().min(1),
  controllerEncryptionPublicKey: z.string().min(1),
  signature: z.string().trim().min(1),
});

export const MeshEnrollmentResponseSchema =
  MeshEnrollmentResponseCommonSchema.extend({
    ...MeshVersionMetadata,
    binaryVersion: z.string().trim().min(1).max(200),
  }).strict().superRefine(assertMeshProtocolMetadata);

// --- Signed health check (controller → worker) ---

export const MeshHealthCheckSchema = z.object({
  ...MeshVersionMetadata,
  senderNodeId: z.string().trim().min(1),
  senderPublicKey: z.string().min(1),
  senderFingerprint: z.string().trim().min(1),
  binaryVersion: z.string().trim().min(1).max(200),
  nonce: z.string().trim().min(1),
  sentAt: z.string().datetime(),
  signature: z.string().trim().min(1),
}).strict().superRefine(assertMeshProtocolMetadata);


export const MeshHealthCheckResponseSchema = z.object({
  ...MeshVersionMetadata,
  workerNodeId: z.string().trim().min(1),
  controllerNodeId: z.string().trim().min(1),
  requestNonce: z.string().trim().min(1),
  workerDirectory: z.string().trim().min(1).max(16_384),
  workerPlatform: ExecutionHostPlatformSchema.nullable().optional(),
  workerCapabilities: ExecutionHostCapabilitiesSchema,
  workerAcceptRemoteExecution: z.boolean(),
  workerConfigRevision: z.number().int().min(1),
  binaryVersion: z.string().trim().min(1).max(200),
  signature: z.string().trim().min(1),
}).strict().superRefine(assertMeshProtocolMetadata);


// --- Signed revocation notice (controller → worker) ---

export const MeshRevocationNoticeSchema = z.object({
  protocolVersion: MeshProtocolVersionSchema,
  controllerNodeId: z.string().trim().min(1),
  workerNodeId: z.string().trim().min(1),
  controllerPublicKey: z.string().min(1),
  controllerFingerprint: z.string().trim().min(1),
  nonce: z.string().trim().min(1),
  expiresAt: z.string().datetime(),
  signature: z.string().trim().min(1),
}).strict();

// --- Signed worker kill request (controller → worker) ---

export const MeshWorkerKillRequestSchema = z.object({
  protocolVersion: MeshProtocolVersionSchema,
  controllerNodeId: z.string().trim().min(1),
  workerNodeId: z.string().trim().min(1),
  controllerPublicKey: z.string().min(1),
  controllerFingerprint: z.string().trim().min(1),
  nonce: z.string().trim().min(1),
  expiresAt: z.string().datetime(),
  signature: z.string().trim().min(1),
}).strict();

export const UpdateMeshWorkerDisplayNameSchema = z.object({
  displayName: MeshInstanceNameSchema.nullable(),
}).strict();

export type CreateMeshEnrollmentTokenRequest = z.infer<typeof CreateMeshEnrollmentTokenRequestSchema>;
export type CreateWorkspaceWorkerEnrollmentRequest = z.infer<
  typeof CreateWorkspaceWorkerEnrollmentRequestSchema
>;
export type UpdateMeshInstanceNameRequest = z.infer<typeof UpdateMeshInstanceNameSchema>;
export type UpdateMeshWorkerDisplayNameRequest = z.infer<typeof UpdateMeshWorkerDisplayNameSchema>;
export type UpdateMeshEndpointRequest = z.infer<typeof UpdateMeshEndpointSchema>;
export type RevokeMeshWorkerRequest = z.infer<typeof RevokeMeshWorkerRequestSchema>;
export type EnrollMeshWorkerRequest = z.infer<typeof EnrollMeshWorkerRequestSchema>;
export type MeshEnrollmentRoute = z.infer<typeof MeshEnrollmentRouteSchema>;
export type MeshEnrollmentRequest = z.infer<typeof MeshEnrollmentRequestSchema>;
export type MeshEnrollmentResponse = z.infer<typeof MeshEnrollmentResponseSchema>;
export type MeshHealthCheck = z.infer<typeof MeshHealthCheckSchema>;
export type MeshHealthCheckResponse = z.infer<typeof MeshHealthCheckResponseSchema>;
export type MeshRevocationNotice = z.infer<typeof MeshRevocationNoticeSchema>;
export type MeshWorkerKillRequest = z.infer<typeof MeshWorkerKillRequestSchema>;
