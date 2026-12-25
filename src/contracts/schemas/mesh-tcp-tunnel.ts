import { z } from "zod";
import {
  MESH_TCP_TUNNEL_CAPABILITY,
} from "@/shared/mesh-tcp-tunnel";
import { MeshProtocolVersionSchema } from "./mesh-protocol";
import { meshSessionIdentityFields, meshSessionProofFields } from "./mesh-session";

const MeshTcpTunnelProtocolVersionSchema = MeshProtocolVersionSchema;

export const MeshTcpTunnelSessionRequestSchema = z.object({
  protocolVersion: MeshTcpTunnelProtocolVersionSchema,
  capability: z.literal(MESH_TCP_TUNNEL_CAPABILITY),
  ...meshSessionIdentityFields,
  remoteHost: z.literal("127.0.0.1"),
  remotePort: z.number().int().min(1).max(65_535),
  ...meshSessionProofFields,
});

export type MeshTcpTunnelSessionRequest = z.infer<
  typeof MeshTcpTunnelSessionRequestSchema
>;
