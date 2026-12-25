/**
 * Schema exports for API request validation.
 *
 * This module re-exports all Zod schemas from a single entry point.
 *
 * @module contracts/schemas
 */

export * from "./file-system";
export * from "./environments";
export * from "./provider-auth";
export * from "./cli-session-import";
export { CollaborationOperationCatalogSchema } from "./collaboration-operation";
export { CodePreviewOptionsSchema, CodePreviewHelloSchema, PreviewUpstreamOptionsSchema } from "./preview";
export {
  RequestControlUiActionSchema,
  AcknowledgeControlUiActionSchema,
  type RequestControlUiAction,
  type AcknowledgeControlUiAction,
} from "./clanky-control";
export { HarnessConversationBindingSchema, HarnessConversationStateSchema } from "./harness";
export {
  TokenCountsSchema,
  SubscriptionLimitItemSchema,
  SubscriptionLimitsSnapshotSchema,
  HarnessUsageSnapshotSchema,
  TokenUsageSummarySchema,
  WorkspaceSubscriptionLimitsResponseSchema,
  type WorkspaceSubscriptionLimitsResponse,
} from "./harness-usage";

export {
  ModelConfigSchema,
  RecentWorkspaceChatModelSchema,
  RecentWorkspaceModelResponseSchema,
  type ModelConfig,
  type RecentExecutionHostChatModel,
  type RecentWorkspaceChatModel,
} from "./model";

export {
  ExecutionHostKindSchema,
  ExecutionHostRefSchema,
  ExecutionHostCapabilityIdSchema,
  ExecutionHostCapabilitiesSchema,
  ExecutionHostPlatformSchema,
  ExecutionNodeConfigurationSchema,
  ExecutionHostAccessRequirementSchema,
  ExecutionHostBindingSchema,
  ExecutionHostDescriptorSchema,
  WorkspaceExecutionTargetsQuerySchema,
  UpdateExecutionHostConfigurationSchema,
  ExecutionHostWorkingDirectorySchema,
  ResolveExecutionHostWorkingDirectoryRequestSchema,
  DiscoverExecutionHostAddressesRequestSchema,
  RecentExecutionHostChatModelSchema,
  RecentExecutionHostModelResponseSchema,
  type ExecutionHostRefInput,
  type ExecutionNodeConfigurationInput,
  type ExecutionHostBindingInput,
  type ExecutionHostDescriptorInput,
  type UpdateExecutionHostConfigurationRequest,
  type ExecutionHostWorkingDirectory,
} from "./execution-host";

export * from "./conversation";

// Chat schemas
export {
  CreateChatRequestSchema,
  CreateExecutionHostChatRequestSchema,
  DiscoverExecutionHostModelsRequestSchema,
  DiscoverExecutionHostProvidersRequestSchema,
  UpdateChatRequestSchema,
  SendChatMessageRequestSchema,
  InterruptChatRequestSchema,
  ReplyToChatPermissionRequestSchema,
  ReconnectChatRequestSchema,
} from "./chat";

// Automation schemas
export {
  AutomationScheduleIntervalUnitSchema,
  AutomationScheduleIntervalSchema,
  AutomationScheduleSchema,
  AutomationTransferScheduleSchema,
  AutomationTransferConfigSchema,
  AutomationTransferPayloadSchema,
  CreateAutomationRequestSchema,
  UpdateAutomationRequestSchema,
  GenerateAutomationCodeRequestSchema,
  PrepareGenerateAutomationCodeRequestSchema,
  TestAutomationCodeRequestSchema,
  RunAutomationRequestSchema,
  DeleteAutomationRunsRequestSchema,
  AutomationRunsQuerySchema,
  SchedulerTimezoneRequestSchema,
  type CreateAutomationRequest,
  type UpdateAutomationRequest,
  type AutomationTransferConfig,
  type AutomationTransferPayload,
  type GenerateAutomationCodeRequest,
  type PrepareGenerateAutomationCodeRequest,
  type TestAutomationCodeRequest,
  type RunAutomationRequest,
  type DeleteAutomationRunsRequest,
  type AutomationRunsQuery,
  type SchedulerTimezoneRequest,
} from "./automation";

// Workspace schemas
export {
  AgentProviderSchema,
  WorkspaceTypeSchema,
  AgentSettingsSchema,
  ServerSettingsSchema,
  WorkspaceIconCandidateRequestSchema,
  WorkspaceIconCandidateQuerySchema,
  WorkspaceIconUrlRequestSchema,
  WorkspaceIconMetadataSchema,
  WorkspaceIconCandidateSchema,
  WorkspaceIconCandidatesResponseSchema,
  WorkspaceIconResponseSchema,
  CreateWorkspaceRequestSchema,
  WorkspaceControllerQuerySchema,
  DeleteWorkspaceRequestSchema,
  UpdateWorkspaceRequestSchema,
  TestConnectionRequestSchema,
  type AgentProvider,
  type AgentSettings,
  type ServerSettings,
  type CreateWorkspaceRequest,
  type UpdateWorkspaceRequest,
  type DeleteWorkspaceRequest,
  type WorkspaceIconCandidateRequest,
  type WorkspaceIconCandidateQuery,
  type WorkspaceIconUrlRequest,
  type WorkspaceIconMetadataResponse,
  type WorkspaceIconCandidate,
  type WorkspaceIconCandidatesResponse,
  type WorkspaceIconResponse,
} from "./workspace";

// Preferences schemas
export {
  TranslationSettingsSchema,
  SetLastModelRequestSchema,
  SetLastDirectoryRequestSchema,
  SetGithubUsernameRequestSchema,
  SetMarkdownRenderingRequestSchema,
  SetFileExplorerFullTreeRequestSchema,
  SetSchedulerTimezoneRequestSchema,
  SchedulerTimezoneQuerySchema,
  QuickChatSettingsSchema,
  SetQuickChatSettingsRequestSchema,
  PromptTemplateSchema,
  PromptTemplateListSchema,
  SetPromptTemplatesRequestSchema,
  AgentInstructionsSchema,
  SetAgentInstructionsRequestSchema,
  type AgentInstructions,
  normalizeQuickChatSettings,
} from "./preferences";

export {
  VoiceSettingsUpdateSchema,
  VoiceCapabilitySchema,
  VoiceCapabilityStatusSchema,
  VoiceSettingsResponseSchema,
  VoiceApiKeyResponseSchema,
  VoiceTranslationRequestSchema,
  VoiceTranslationResponseSchema,
  VoiceValidationRequestSchema,
  LiveVoiceSessionRequestSchema,
  LiveVoiceAvailabilityResponseSchema,
  type LiveVoiceAvailabilityResponse,
  type VoiceSettingsUpdateRequest,
  type VoiceTranslationRequest,
  type VoiceTranslationResponse,
  type VoiceValidationRequest,
} from "./voice";

// Terminal session schemas
export {
  CreateTerminalSessionRequestSchema,
  UpdateTerminalSessionRequestSchema,
} from "./terminal-session";

// Shared file explorer schemas
export {
  FileExplorerRelativePathSchema,
  FileExplorerStartDirectorySchema,
  ListFileExplorerRequestSchema,
  GetFileExplorerTreeRequestSchema,
  GetFileExplorerFileRequestSchema,
  GetFileExplorerMetadataRequestSchema,
  WriteFileExplorerRequestSchema,
  RenameFileExplorerRequestSchema,
  DeleteFileExplorerRequestSchema,
  CreateFileExplorerUploadRequestSchema,
  UploadFileExplorerChunkRequestSchema,
  CompleteFileExplorerUploadRequestSchema,
  CancelFileExplorerUploadRequestSchema,
} from "./file-explorer";

// Execution-host discovery schemas
export {
  CheckExecutionHostPrerequisitesRequestSchema,
  GetEnvironmentTemplatesRequestSchema,
  type CheckExecutionHostPrerequisitesRequest,
  type GetEnvironmentTemplatesRequest,
} from "./execution-host-discovery";

// Provisioning schemas
export {
  CreateProvisioningJobRequestSchema,
  type CreateProvisioningJobRequest,
} from "./provisioning";

export {
  WorkerUpdateJobStatusSchema,
  WorkerUpdateStepSchema,
  WorkerUpdateStepStatusSchema,
  WorkerUpdateJobErrorSchema,
  WorkerUpdateStepResultSchema,
  WorkerUpdateJobSchema,
  WorkerUpdateLogEntrySchema,
  WorkerUpdateJobSnapshotSchema,
  WorkerUpdateJobsResponseSchema,
  StartWorkerUpdatesResponseSchema,
  StartWorkerUpdatesRequestSchema,
  WorkerUpdateModeSchema,
  WorkerReleaseChannelSchema,
  WorkerUpdatePreferencesSchema,
  DismissWorkerUpdateJobResponseSchema,
} from "./worker-update";

export {
  RestartAutomaticWorkspacesRequestSchema,
  RestartAutomaticWorkspacesResultSchema,
  RestartAutomaticWorkspacesResponseSchema,
} from "./settings";

// Controller-worker mesh schemas
export {
  MeshTransportSchema,
  MeshEndpointSchema,
  UpdateMeshEndpointSchema,
  UpdateMeshInstanceNameSchema,
  CreateMeshEnrollmentTokenRequestSchema,
  EnrollMeshWorkerRequestSchema,
  RevokeMeshWorkerRequestSchema,
  MeshEnrollmentRequestSchema,
  MeshEnrollmentResponseSchema,
  MeshHealthCheckSchema,
  MeshHealthCheckResponseSchema,
  MeshRevocationNoticeSchema,
  MeshWorkerKillRequestSchema,
  MeshWorkerProtocolDescriptorSchema,
  type CreateMeshEnrollmentTokenRequest,
  type EnrollMeshWorkerRequest,
  type RevokeMeshWorkerRequest,
  type MeshEnrollmentRequest,
  type MeshEnrollmentResponse,
  type MeshHealthCheck,
  type MeshHealthCheckResponse,
  type MeshRevocationNotice,
  type MeshWorkerKillRequest,
  type MeshWorkerProtocolDescriptor,
  type UpdateMeshEndpointRequest,
  type UpdateMeshInstanceNameRequest,
} from "./mesh";

export {
  MeshExecutionSessionRequestSchema,
  MeshExecutionRpcRequestSchema,
  type MeshExecutionSessionRequest,
  type MeshExecutionRpcRequest,
} from "./mesh-execution";

export {
  MeshHarnessEnvelopeSchema,
  MeshHarnessEventsRequestSchema,
  MeshHarnessOperationSchema,
  MeshHarnessEventSchema,
  type MeshHarnessOperation,
} from "./mesh-harness";

export {
  CommandExecRequestSchema,
  CommandExecResultSchema,
  type CommandExecRequest,
  type CommandExecResult,
} from "./command-execution";

export {
  WorkspaceExecRequestSchema,
  WorkspaceExecResponseSchema,
  type WorkspaceExecRequest,
  type WorkspaceExecResponse,
} from "./workspace-execution";

export {
  ExecutionHostExecRequestSchema,
  ExecutionHostExecResponseSchema,
  type ExecutionHostExecRequest,
  type ExecutionHostExecResponse,
} from "./execution-host-execution";

export {
  MeshTerminalSessionCloseRequestSchema,
  MeshTerminalSessionRequestSchema,
  MeshTerminalClientFrameSchema,
  MeshTerminalServerFrameSchema,
  type MeshTerminalSessionCloseRequest,
  type MeshTerminalSessionRequest,
  type MeshTerminalClientFrame,
  type MeshTerminalServerFrame,
} from "./mesh-terminal";

export {
  MeshTcpTunnelSessionRequestSchema,
  type MeshTcpTunnelSessionRequest,
} from "./mesh-tcp-tunnel";
export * from "./resource-read";
export * from "./chat-trash";
export * from "./stats";
export * from "./collaboration";
export * from "./workspace-mcp";
export * from "./workspace-secrets";
