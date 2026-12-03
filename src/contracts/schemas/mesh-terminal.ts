import { z } from "zod";
import {
  MESH_TERMINAL_CAPABILITY,
  MESH_RETAINED_TERMINAL_CAPABILITY,
  MESH_TERMINAL_MAX_CLIPBOARD_BYTES,
  MESH_TERMINAL_MAX_INPUT_BYTES,
  MESH_TERMINAL_MAX_OUTPUT_BYTES,
} from "@/shared/mesh-terminal";
import { MeshProtocolVersionSchema } from "./mesh-protocol";
import { AgentProviderSchema } from "./workspace";

const MeshTerminalPathSchema = z.string().min(1).max(16_384);
const MeshTerminalProtocolVersionSchema = MeshProtocolVersionSchema;
const byteBoundedString = (maximumBytes: number) => z.string().refine(
  (value) => new TextEncoder().encode(value).byteLength <= maximumBytes,
  { message: `String exceeds the ${String(maximumBytes)} byte limit` },
);

const MeshTerminalIdentitySchema = z.object({
  protocolVersion: MeshTerminalProtocolVersionSchema,
  requestId: z.string().trim().min(1).max(200),
  callerNodeId: z.string().trim().min(1).max(200),
  callerPublicKey: z.string().min(1).max(16_384),
  callerFingerprint: z.string().trim().min(1).max(200),
  callerEncryptionPublicKey: z.string().min(1).max(16_384),
  targetNodeId: z.string().trim().min(1).max(200),
  terminalSessionId: z.string().trim().min(1).max(200),
  nonce: z.string().trim().min(1).max(200),
  expiresAt: z.string().datetime(),
  signature: z.string().trim().min(1).max(16_384),
});

const MeshTerminalLaunchSchema = MeshTerminalIdentitySchema.extend({
  workspaceId: z.string().trim().min(1).max(200),
  executionRoot: MeshTerminalPathSchema,
  directory: MeshTerminalPathSchema,
  provider: AgentProviderSchema,
  remoteSessionName: z.string().trim().min(1).max(200),
  connectionMode: z.enum(["dtach", "direct"]),
  useTmux: z.boolean(),
  allowPersistentSessionCreate: z.boolean().default(true),
  environment: z.record(z.string(), z.string()).optional(),
});

export const MeshTerminalSessionRequestSchema = z.discriminatedUnion("capability", [
  MeshTerminalLaunchSchema.extend({ capability: z.literal(MESH_TERMINAL_CAPABILITY) }),
  MeshTerminalLaunchSchema.extend({
    capability: z.literal(MESH_RETAINED_TERMINAL_CAPABILITY),
    intent: z.enum(["attach", "start"]),
    restore: z.boolean(),
  }),
]);

export const MeshTerminalStopRequestSchema = MeshTerminalIdentitySchema.extend({
  capability: z.literal(MESH_RETAINED_TERMINAL_CAPABILITY),
  intent: z.literal("stop"),
});
export const MeshTerminalAdmissionRequestSchema = z.union([
  MeshTerminalStopRequestSchema,
  MeshTerminalSessionRequestSchema,
]);

export const MeshTerminalSessionCloseRequestSchema = z.object({
  protocolVersion: MeshTerminalProtocolVersionSchema,
  sessionId: z.string().trim().min(1).max(200),
  sessionToken: z.string().trim().min(32).max(256),
  requestId: z.string().trim().min(1).max(200),
});

export const MeshTerminalClientFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("terminal.input"),
    data: byteBoundedString(MESH_TERMINAL_MAX_INPUT_BYTES),
  }),
  z.object({
    type: z.literal("terminal.resize"),
    cols: z.number().int().min(2).max(10_000),
    rows: z.number().int().min(1).max(10_000),
  }),
  z.object({ type: z.literal("terminal.close") }),
  z.object({ type: z.literal("terminal.restore.ack"), sequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("ping") }),
]);

export const MeshTerminalServerFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("terminal.ready"),
    runtimeConnectionMode: z.enum(["dtach", "direct"]),
    notice: z.string().max(4_096).optional(),
  }),
  z.object({
    type: z.literal("terminal.output"),
    data: byteBoundedString(MESH_TERMINAL_MAX_OUTPUT_BYTES),
  }),
  z.object({
    type: z.literal("terminal.restore"),
    cols: z.number().int().min(2).max(1_000),
    rows: z.number().int().min(1).max(1_000),
    sequence: z.literal(0),
  }),
  z.object({
    type: z.literal("terminal.restore.output"),
    data: byteBoundedString(MESH_TERMINAL_MAX_OUTPUT_BYTES),
    sequence: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("terminal.clipboard"),
    text: byteBoundedString(MESH_TERMINAL_MAX_CLIPBOARD_BYTES),
  }),
  z.object({
    type: z.literal("terminal.exit"),
    code: z.number().int().nullable(),
    signal: z.string().max(100).nullable(),
  }),
  z.object({
    type: z.literal("terminal.error"),
    code: z.string().max(200).optional(),
    message: z.string().min(1).max(4_096),
    launchRejected: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("pong") }),
]);

export type MeshTerminalSessionRequest = z.infer<typeof MeshTerminalSessionRequestSchema>;
export type MeshTerminalStopRequest = z.infer<typeof MeshTerminalStopRequestSchema>;
export type MeshTerminalSessionCloseRequest = z.infer<
  typeof MeshTerminalSessionCloseRequestSchema
>;
export type MeshTerminalClientFrame = z.infer<typeof MeshTerminalClientFrameSchema>;
export type MeshTerminalServerFrame = z.infer<typeof MeshTerminalServerFrameSchema>;
