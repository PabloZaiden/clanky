/**
 * Provider-neutral backend interfaces and execution-host connection settings.
 */

import type { AgentProvider } from "@/shared/settings";
import type { EventStream } from "../utils/event-stream";
import type { ModelInfo } from "@/contracts";
import type { HarnessEvent } from "@/shared/harness-events";
import type { HarnessSessionHistory } from "@/shared/harness-history";
import type { HarnessControl, HarnessConversationBinding } from "@/shared/harness-control";
import type { SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import type { PromptInput } from "@/shared/harness-input";
import type { HarnessSubagentHistory } from "@/shared/subagent";
import type { ControlToolConnection } from "../core/control-tool-transport";
import type { HarnessMcpProxyEndpoint } from "@/shared/workspace-mcp";
import type { WorkspaceSecretResolver } from "@/shared/harness-secrets";
export type { HarnessEvent, QuestionInfo, QuestionOption } from "@/shared/harness-events";
export type {
  PromptInput,
  PromptPart,
  TextPromptPart,
  ImagePromptPart,
  ResourcePromptPart,
  TextResourcePromptPart,
  BlobResourcePromptPart,
} from "@/shared/harness-input";

/**
 * Connection info needed for WebSocket and other direct connections.
 */
export interface ConnectionInfo {
  /** Base URL for the active transport */
  baseUrl: string;
  /** Auth headers to use for connections */
  authHeaders: Record<string, string>;
}

/**
 * Configuration for connecting to a harness backend.
 */
export interface BackendConnectionConfig {
  /** Selected agent provider */
  provider?: AgentProvider;
  /** Environment for the spawned runtime */
  env?: NodeJS.ProcessEnv;
  /** Managed Clanky runtime environment delivered separately to Mesh workers. */
  managedEnvironment?: Record<string, string>;
  /** Execution-owned application control, independent of the CLI environment. */
  control?: ControlToolConnection;
  /** Enable Clanky control tools for a normal chat in the designated workspace. */
  controlTools?: boolean;
  /** Worker-local HTTP MCP proxy endpoints exposed to the native harness runtime. */
  mcpServers?: readonly HarnessMcpProxyEndpoint[];
  /** Controller-side workspace MCP metadata enabling worker proxy negotiation over Mesh. */
  workspaceMcp?: { workspaceId: string; ownerUserId: string };
  /** Workspace-scoped saved secret resolver for automatic fulfillment and name listing. */
  workspaceSecrets?: WorkspaceSecretResolver;
  continuity?: { contextId: string; binding?: HarnessConversationBinding };
  /** Working directory for the backend */
  directory: string;
  /** Remote ownership metadata; local adapters reject remote execution. */
  mesh?: {
    workspaceId: string;
    executionNodeId: string;
  };
}

/**
 * Options for creating a new session.
 */
export interface CreateSessionOptions {
  ownership?: Omit<HarnessConversationBinding, "adapter" | "nativeId" | "directory">;
  /** Session title */
  title?: string;
  /** Working directory */
  directory: string;
  /** Default model for the session */
  model?: string;
  /** Upstream provider of the selected model, independent of the harness adapter */
  providerID?: string;
  /** Optional custom instructions appended to harness system/developer instructions */
  customInstructions?: string;
}

/**
 * Optional settings supplied when resuming an owned harness session.
 */
export interface ResumeSessionOptions {
  /** Optional custom instructions appended to harness system/developer instructions */
  customInstructions?: string;
}

/**
 * A value option within a session configuration option.
 */
export interface ConfigOptionValue {
  /** Value identifier used when setting this option */
  value: string;
  /** Human-readable name */
  name: string;
  /** Optional description */
  description?: string;
}

/**
 * A session-level configuration option reported by a harness.
 */
export interface ConfigOption {
  /** Unique identifier for this option (e.g. "model", "mode") */
  id: string;
  /** Human-readable label */
  name: string;
  /** Optional description */
  description?: string;
  /** Semantic category for UX (e.g. "model", "mode", "thought_level") */
  category?: string;
  /** Input control type (currently only "select") */
  type: string;
  /** Currently selected value */
  currentValue: string;
  /** Available values */
  options: ConfigOptionValue[];
}

/**
 * Represents a session in the agent backend.
 */
export interface AgentSession {
  binding?: HarnessConversationBinding;
  continuity?: "live" | "cold";
  configStale?: boolean;
  pendingInteractions?: {
    questions: string[];
    permissions: string[];
    resolvedQuestions: Record<string, "answered" | "cancelled" | "expired">;
  };
  /** Session ID */
  id: string;
  /** Session title */
  title?: string;
  /** Creation timestamp (ISO) */
  createdAt: string;
  /** Model reported by the harness for this session (if available) */
  model?: string;
  /** Configuration options returned by the harness */
  configOptions?: ConfigOption[];
}

/**
 * Part of an agent response.
 */
export interface AgentPart {
  /** Part type */
  type: "text" | "tool_call" | "tool_result";
  /** Text content (for text type) */
  text?: string;
  /** Tool name (for tool types) */
  toolName?: string;
  /** Tool input (for tool_call) */
  toolInput?: unknown;
  /** Tool output (for tool_result) */
  toolOutput?: unknown;
}

/**
 * Response from the agent backend.
 */
export interface AgentResponse {
  /** Response ID */
  id: string;
  /** Full response content */
  content: string;
  /** Response parts */
  parts: AgentPart[];
  /** Token usage */
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
}

/**
 * Backend interface that all backend implementations must implement.
 * 
 * The interface is split into two parts:
 * - Core methods: Used by conversation runtimes for agent execution
 * - Manager methods: Used by BackendManager for connection management
 */
export interface Backend {
  /** Controls and observations that persist beyond one prompt consumer. */
  readonly harness: HarnessControl;
  /** Backend name identifier */
  readonly name: string;

  // ============================================
  // Core methods (used by conversation runtime)
  // ============================================

  /**
   * Connect to the backend server.
   *
   * Implementations must observe the optional signal, reject promptly after
   * abort, and complete transport cleanup before the rejection settles.
   */
  connect(config: BackendConnectionConfig, signal?: AbortSignal): Promise<void>;

  /** Disconnect from the backend server */
  disconnect(): Promise<void>;
  startObservation?(sessionId: string, signal?: AbortSignal): Promise<void>;
  isObservationRecovering?(sessionId: string): boolean;
  acknowledgeEvent?(sessionId: string, event: HarnessEvent, consumer: "conversation" | "activity"): Promise<void>;
  releaseRemoteExecution?(signal?: AbortSignal): Promise<void>;

  /** Check if connected to the backend */
  isConnected(): boolean;

  /** Create a new agent session */
  createSession(options: CreateSessionOptions): Promise<AgentSession>;
  resumeSession(binding: HarnessConversationBinding, options?: ResumeSessionOptions): Promise<AgentSession>;

  /** Send a prompt synchronously and wait for response */
  sendPrompt(sessionId: string, prompt: PromptInput): Promise<AgentResponse>;

  /** Await prompt admission; execution events arrive through the subscription. */
  sendPromptAsync(sessionId: string, prompt: PromptInput): Promise<void>;

  /** Abort a session */
  abortSession(sessionId: string): Promise<void>;

  /** Subscribe to events from a session */
  subscribeToEvents(sessionId: string): Promise<EventStream<HarnessEvent>>;

  /** Read completed native content without replaying inputs or restarting work. */
  readSessionHistory?(sessionId: string, cursor?: string): Promise<HarnessSessionHistory>;
  readSubagentHistory?(sessionId: string, activityId: string, cursor?: string): Promise<HarnessSubagentHistory>;

  /** Reply to a permission request */
  replyToPermission(requestId: string, response: string): Promise<void>;

  /** Reply to a question request */
  replyToQuestion(requestId: string, answers: string[][]): Promise<void>;

  /** Private human input; never a normal question answer or a model tool argument. */
  replyToSecret?(requestId: string, value: string | null): Promise<void>;

  /** Set a session configuration option */
  setConfigOption(sessionId: string, configId: string, value: string): Promise<ConfigOption[]>;

  /** Set the session model */
  setSessionModel(sessionId: string, modelId: string): Promise<void>;

  // ============================================
  // Manager methods (used by BackendManager)
  // ============================================

  /** Abort all active event subscriptions */
  abortAllSubscriptions(reason?: Error): void;

  /**
   * Get the SDK/client instance.
   * Returns `unknown` to avoid coupling shared contracts to one provider's SDK.
   * Callers should cast as needed.
   */
  getSdkClient(): unknown;

  /** Get the current working directory */
  getDirectory(): string;

  /** Get connection info for WebSocket and other direct connections */
  getConnectionInfo(): ConnectionInfo | null;

  /** Get an existing session by ID */
  getSession(id: string): Promise<AgentSession | null>;

  /** Delete a session */
  deleteSession(id: string): Promise<void>;

  /** Get available models */
  getModels(directory: string): Promise<ModelInfo[]>;

  /** Get available variants for one model, when supported by the backend */
  getModelVariants?(directory: string, modelID: string): Promise<string[]>;

  /** Read provider subscription limits without an active session, when supported. */
  getSubscriptionLimits?(directory: string): Promise<SubscriptionLimitsSnapshot | null>;
}
