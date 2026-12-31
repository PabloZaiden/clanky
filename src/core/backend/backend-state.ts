/**
 * Connection state tracking and readiness types for the backend manager.
 */

import type { Backend } from "../../backends/types";
import type { ExecutionHostBinding } from "@/shared/execution-host";
import type { RuntimeServerSettings } from "@/shared/settings";

/**
 * Bounds backend initialization and remote connection operations.
 */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 75_000;

/**
 * Connection state for a workspace.
 * Used for workspace-level operations (directory validation, model listing, name generation).
 */
export interface WorkspaceConnectionState {
  workspaceId: string;
  userId: string;
  backend: Backend;
  settings: RuntimeServerSettings;
  connectionError: string | null;
  localNodeId: string;
  executionHostBinding: ExecutionHostBinding;
  connection?: {
    directory: string;
    controller: AbortController;
    pending?: Promise<void>;
  };
}

/**
 * Connection state for a conversation.
 * Each conversation gets its own dedicated backend connection.
 * The actual directory binding happens later when conversation runtime calls backend.connect()
 * in setupSession() with the worktree directory.
 */
export interface ConversationConnectionState {
  userId: string;
  backend: Backend;
  workspaceId: string;
  settings: RuntimeServerSettings;
  executionHostBinding: ExecutionHostBinding;
}
