/**
 * WebSocket handlers for Clanky.
 *
 * Supports raw websocket surfaces:
 * - WS /api/terminal for canonical terminal streams
 * - WS /api/previews/bridge for live-preview forwarding
 *
 * Features:
 * - Raw terminal and preview bridge transport
 * - Ping/pong keep-alive support
 * - Automatic cleanup on disconnect
 *
 * Normal application state events are delivered through framework realtime.
 *
 * @module api/websocket
 */

export type { WebSocketData } from "./types";

import { open, close, error } from "./connection";
import { createMessageHandler } from "./message-handler";

export const websocketHandlers = {
  open,
  close,
  error,
  message: createMessageHandler(),
};
