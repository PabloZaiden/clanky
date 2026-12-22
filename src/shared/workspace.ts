/**
 * Workspace type definitions for Clanky.
 * 
 * Workspaces are identified by UUID and provide the execution context for
 * Clanky. Their directory is the location where workspace operations run.
 * 
 * Request types for validated endpoints are derived from Zod schemas,
 * making the schemas the single source of truth for both runtime validation
 * and TypeScript types.
 * 
 * @module types/workspace
 */

import type { ServerSettings } from "./settings";
import type { ExecutionHostBinding } from "./execution-host";
import type { WorkspaceAccessCapability } from "./collaboration";
import type { RepositoryBaseSelection } from "./repository-group";

export const WORKSPACE_SCRATCHPAD_MAX_LENGTH = 100_000;
export const WORKSPACE_SCRATCHPAD_TOO_LONG_MESSAGE =
  "Scratchpad must be 100,000 characters or fewer.";

export type WorkspaceIconMimeType = "image/svg+xml" | "image/x-icon";

export interface WorkspaceIconMetadata {
  mimeType: WorkspaceIconMimeType;
  updatedAt: string;
}

/**
 * A workspace represents a user-selected execution context for Clanky.
 *
 * Workspaces are selected by ID; the directory is an execution location and
 * does not identify the workspace.
 * Each workspace has its own server settings for independent operation.
 */
export interface Workspace {
  access?: WorkspaceAccessCapability;
  collaboration?: { controllerName: string };
  /** Unique identifier (UUID v4) */
  id: string;
  /** Human-readable workspace name */
  name: string;
  /** Absolute path to the workspace directory */
  directory: string;
  /** Workspace-scoped Markdown notes */
  scratchpad: string;
  /** Workspace-scoped custom agent instructions injected into sessions */
  agentInstructions: string;
  /** Whether sessions in this workspace also include user-level agent instructions */
  includeUserInstructions: boolean;
  /** Whether the workspace exposes Git branch capabilities */
  workspaceType: WorkspaceType;
  /** Whether new worktree-backed execution contexts may be created */
  allowWorktrees?: boolean;
  repositoryBases?: RepositoryBaseSelection[];
  /** Monotonic revision of the workspace execution target */
  executionTargetRevision: number;
  /** Canonical immutable execution-host binding. */
  executionHostBinding: ExecutionHostBinding;
  /** Registered host used to provision an isolated workspace, when applicable. */
  provisioningHostBinding?: ExecutionHostBinding;
  /** Server connection settings for this workspace */
  serverSettings: ServerSettings;
  /** ISO 8601 timestamp of when the workspace was created */
  createdAt: string;
  /** ISO 8601 timestamp of the last update */
  updatedAt: string;
  /** Whether the item should be visually hidden when private items are hidden in the browser */
  isPrivate?: boolean;
  /** Whether activity from this workspace should be hidden from active-work surfaces */
  archived?: boolean;
  /** Whether new execution contexts may receive authenticated Clanky CLI access */
  allowClankyContext?: boolean;
  /** Directory on the remote host where the repo was cloned (for auto-provisioned workspaces) */
  sourceDirectory?: string;
  /** Git repository URL used during provisioning */
  repoUrl?: string;
  /** Base path on the remote host used during provisioning */
  basePath?: string;
  /** Optional devcontainer definition subpath used during provisioning */
  devcontainerSubpath?: string;
  /** Private icon metadata; image bytes are served by an authenticated resource route. */
  workspaceIcon?: WorkspaceIconMetadata;
}

export function isWorkspaceReadOnly(workspace: Pick<Workspace, "access"> | null | undefined): boolean {
  return workspace?.access === "read";
}

export function isRestartableAutomaticWorkspace<
  T extends Pick<Workspace, "sourceDirectory">,
>(
  workspace: T,
): workspace is T & { sourceDirectory: string } {
  return typeof workspace.sourceDirectory === "string"
    && workspace.sourceDirectory.trim().length > 0;
}

export type WorkspaceType = "git" | "directory" | "multi-git";

export const DEFAULT_WORKSPACE_TYPE: WorkspaceType = "git";

export interface PublicServerSettings {
  agent: ServerSettings["agent"];
}

export interface PublicWorkspace extends Omit<Workspace, "serverSettings"> {
  serverSettings: PublicServerSettings;
}

export type PublicWorkspaceSummary = Omit<PublicWorkspace, "scratchpad" | "agentInstructions">;
