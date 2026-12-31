import { z } from "zod";
import { AgentProviderSchema, AgentSettingsSchema, WorkspaceDescriptionSchema } from "./workspace";
import { ExecutionHostRefSchema } from "./execution-host";
import {
  isIncompleteGitHubRepositoryUrl,
  isValidWorkerHostAddress,
  PROVISIONING_WORKER_ENROLLMENT_ROUTES,
  HARNESS_ADAPTER_IDS,
} from "@/shared";
import { ControllerRelayNameSchema } from "./mesh-relay";
import { WorkerUpdateModeSchema } from "./worker-update";

const RequiredTrimmedStringSchema = z.string().trim().min(1, "value is required");

export const ProvisioningJobModeSchema = z.enum(["provision", "rebuild", "restart", "arise"]);
export const ProvisioningWorkerEnrollmentRouteSchema = z.enum(
  PROVISIONING_WORKER_ENROLLMENT_ROUTES,
);

export const CreateProvisioningJobRequestSchema = z.object({
  name: RequiredTrimmedStringSchema,
  description: WorkspaceDescriptionSchema.nullable().optional(),
  executionHost: ExecutionHostRefSchema.optional(),
  workspaceWorkerEnrollmentId: RequiredTrimmedStringSchema.optional(),
  workerEnrollmentRoute: ProvisioningWorkerEnrollmentRouteSchema.optional(),
  workerRelayName: ControllerRelayNameSchema.optional(),
  workerHostAddress: z.string()
    .trim()
    .nullable()
    .optional()
    .refine((value) => value === null || value === undefined || isValidWorkerHostAddress(value), {
      message: "worker host address must not contain spaces and must be a valid host value",
    }),
  workerHostAddressManual: z.boolean().default(false),
  repoUrl: z.string().trim(),
  basePath: z.string().trim(),
  devcontainerSubpath: z.string().trim().nullable(),
  environmentTemplate: z.string().trim().nullish(),
  githubUser: z.string().trim().nullish(),
  sshKeyIds: z.array(z.string().uuid()).optional(),
  provider: AgentProviderSchema,
  adapter: z.enum(HARNESS_ADAPTER_IDS).default("copilot"),
  agents: z.array(AgentSettingsSchema).min(1).optional(),
  mode: ProvisioningJobModeSchema,
  createNewRepository: z.boolean().default(false),
  /** For rebuild/restart: directory on the host where the repo lives */
  targetDirectory: z.string().trim().nullable(),
  /** For rebuild/restart: existing workspace ID */
  workspaceId: z.string().trim().nullable(),
  channel: WorkerUpdateModeSchema.optional(),
}).strict().refine((data) => data.description === undefined || data.mode === "provision", {
  message: "Workspace description can only be provided when provisioning a new workspace",
  path: ["description"],
}).refine((data) => !data.sshKeyIds?.length || (data.mode === "provision" && !data.workspaceWorkerEnrollmentId), {
  message: "Initial SSH keys can only be selected when provisioning a managed workspace",
  path: ["sshKeyIds"],
}).refine((data) => AgentSettingsSchema.safeParse({ adapter: data.adapter, provider: data.provider }).success, {
  message: "The provider does not match the native adapter",
  path: ["provider"],
}).refine((data) => {
  if (!data.agents) return true;
  const seen = new Set<string>();
  for (const entry of data.agents) {
    if (seen.has(entry.adapter)) return false;
    seen.add(entry.adapter);
  }
  return seen.has(data.adapter);
}, {
  message: "Enabled providers must be unique and include the default provider",
  path: ["agents"],
}).refine((data) => data.mode !== "provision" || !data.workspaceWorkerEnrollmentId, {
  message: "Native adapters require an automatic worker workspace",
  path: ["adapter"],
}).refine((data) => !data.channel
  || data.channel === "default"
  || data.mode === "rebuild"
  || data.mode === "restart"
  || (data.mode === "provision" && !data.workspaceWorkerEnrollmentId), {
  message: "A release channel can only be selected for an automatic worker workspace",
  path: ["channel"],
}).refine((data) => {
  if (
    data.workerRelayName
    && (data.workspaceWorkerEnrollmentId || data.mode === "arise" || data.workerEnrollmentRoute !== "relay")
  ) {
    return false;
  }
  const targetCount = [
    Boolean(data.executionHost),
    Boolean(data.workspaceWorkerEnrollmentId),
  ].filter(Boolean).length;
  if (targetCount !== 1) {
    return false;
  }
  if (data.workspaceWorkerEnrollmentId && data.mode !== "provision") {
    return false;
  }
  if (data.mode === "provision") {
    if (data.createNewRepository) {
      return data.basePath.length > 0 && (data.environmentTemplate ?? "").length > 0;
    }
    return data.repoUrl.length > 0
      && !isIncompleteGitHubRepositoryUrl(data.repoUrl)
      && data.basePath.length > 0;
  }
  if (data.mode === "arise") {
    return true;
  }
  return (data.targetDirectory ?? "").length > 0
    && (data.workspaceId ?? "").length > 0;
}, {
  message: "Provisioning requires one execution host or dedicated worker enrollment, a relay name only with automatic worker relay enrollment, and a valid target for the selected mode.",
});

export type CreateProvisioningJobRequest = z.infer<typeof CreateProvisioningJobRequestSchema>;
