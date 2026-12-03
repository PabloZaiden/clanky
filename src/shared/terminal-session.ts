/**
 * Execution-host terminal session domain types.
 *
 * Sessions may belong to a workspace or directly to a canonical execution
 * host. The execution host owns the terminal's PTY.
 */

import type { ExecutionHostBinding } from "./execution-host";

export const TERMINAL_SCROLLBACK_LINES = 10_000;

/**
 * Runtime status for a workspace terminal session.
 */
export type TerminalSessionStatus =
  | "ready"
  | "connecting"
  | "connected"
  | "disconnected"
  | "failed";

/** Persistent terminal session configuration. */
export interface TerminalSessionConfig {
  /** Unique identifier (UUID v4) */
  id: string;
  /** Human-readable display name */
  name: string;
  /** Workspace that owns this session, absent for direct host sessions */
  workspaceId?: string;
  /** Working directory for the terminal shell */
  directory: string;
  /** Workspace target revision captured at creation, absent for direct sessions. */
  workspaceExecutionTargetRevision?: number;
  /** Canonical execution host snapshot. */
  executionHostBinding: ExecutionHostBinding;
  /** ISO 8601 timestamp of when the session was created */
  createdAt: string;
  /** ISO 8601 timestamp of the last configuration update */
  updatedAt: string;
  /** Whether the item should be visually hidden when private items are hidden */
  isPrivate?: boolean;
}

/**
 * Persistent workspace terminal session runtime state.
 */
export interface TerminalSessionState {
  /** Current session status */
  status: TerminalSessionStatus;
  /** Last time a connection was established */
  lastConnectedAt?: string;
  /** Last recorded error message */
  error?: string;
}

/**
 * Combined workspace terminal session object returned by the API.
 */
export interface TerminalSession {
  config: TerminalSessionConfig;
  state: TerminalSessionState;
}
