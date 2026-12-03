/**
 * Bounded Mesh protocol for interactive terminal streams.
 */

import { MESH_PROTOCOL_VERSION, type MeshProtocolVersion } from "./mesh-protocol";

export const MESH_TERMINAL_PROTOCOL_VERSION = MESH_PROTOCOL_VERSION;
export type MeshTerminalProtocolVersion = MeshProtocolVersion;
export const MESH_TERMINAL_CAPABILITY = "terminal-v1" as const;
export const MESH_RETAINED_TERMINAL_CAPABILITY = "terminal-v2" as const;
export const MESH_TERMINAL_SESSION_TTL_MS = 30 * 60 * 1000;
export const MESH_TERMINAL_SESSION_REQUEST_TTL_MS = MESH_TERMINAL_SESSION_TTL_MS - 15_000;
export const MESH_RETAINED_TERMINAL_REQUEST_TTL_MS = 60_000;
export const MESH_TERMINAL_SESSION_REQUEST_TIMEOUT_MS = 10_000;
export const MESH_TERMINAL_WEBSOCKET_OPEN_TIMEOUT_MS = 10_000;
export const MESH_TERMINAL_LEASE_CHECK_INTERVAL_MS = 15_000;
export const MESH_TERMINAL_MAX_FRAME_BYTES = 512 * 1024;
export const MESH_TERMINAL_MAX_INPUT_BYTES = 64 * 1024;
export const MESH_TERMINAL_MAX_OUTPUT_BYTES = 256 * 1024;
export const MESH_TERMINAL_MAX_CLIPBOARD_BYTES = 64 * 1024;
export const MESH_TERMINAL_MAX_HANDSHAKE_BYTES = 256 * 1024;

export type MeshTerminalClientFrame =
  | { type: "terminal.input"; data: string }
  | { type: "terminal.resize"; cols: number; rows: number }
  | { type: "terminal.close" }
  | { type: "terminal.restore.ack"; sequence: number }
  | { type: "ping" };

export type MeshTerminalServerFrame =
  | {
      type: "terminal.ready";
      runtimeConnectionMode: "dtach" | "direct";
      notice?: string;
    }
  | { type: "terminal.output"; data: string }
  | { type: "terminal.restore"; cols: number; rows: number; sequence: 0 }
  | { type: "terminal.restore.output"; data: string; sequence: number }
  | { type: "terminal.clipboard"; text: string }
  | { type: "terminal.exit"; code: number | null; signal: string | null }
  | { type: "terminal.error"; code?: string; message: string; launchRejected?: true }
  | { type: "pong" };
