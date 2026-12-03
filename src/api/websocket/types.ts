import type { CurrentUser } from "@/platform/contracts";
import type { TerminalBridge } from "./terminal";
import type { CollaborationSocketBridge } from "../../client-sdk/collaboration/socket";

/**
 * WebSocket client data attached to each connection.
 * Stored in the WebSocket's data property for per-connection state.
 */
export interface WebSocketData {
  workspaceProxy?: CollaborationSocketBridge;
  /** Canonical terminal session ID */
  terminalSessionId?: string;
  /** Client supports flow-controlled screen restoration */
  terminalRestore?: boolean;
  /** Whether this socket is a terminal transport socket */
  terminalMode?: boolean;
  /** Whether this socket is the CLI live-preview bridge */
  previewBridgeMode?: boolean;
  /** Authenticated user ID captured when the preview bridge is upgraded */
  previewBridgeUserId?: string;
  previewDeviceSession?: { familyId: string; clientId: string; isActive(): boolean };
  /** Registered preview session for a CLI bridge socket */
  previewBridgeSessionId?: string;
  /** Keepalive timer for CLI live-preview bridge sockets */
  previewBridgeKeepalive?: ReturnType<typeof setInterval>;
  /** Authenticated framework user for websocket operations that need persistence ownership */
  user?: CurrentUser;
  /** Active terminal bridge for terminal-mode sockets */
  terminalBridge?: TerminalBridge;
  /** Whether this socket relays a Mesh terminal session on the execution peer */
  meshTerminalMode?: boolean;
  /** Mesh terminal session identifier */
  meshTerminalSessionId?: string;
  /** Mesh terminal session bearer token */
  meshTerminalSessionToken?: string;
  /** Whether this socket relays a Mesh TCP tunnel on the execution peer */
  meshTcpTunnelMode?: boolean;
  meshTcpTunnelSessionId?: string;
  meshTcpTunnelSessionToken?: string;
  meshTcpTunnelMessageQueue?: Promise<void>;
}
