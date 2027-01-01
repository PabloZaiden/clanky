/**
 * Zod schemas for provider binary version checks and updates.
 */

import { z } from "zod";
import { PROVIDER_BINARY_UPDATE_STATUSES } from "@/shared/provider-binaries";
import { AGENT_PROVIDER_IDS, HARNESS_ADAPTER_IDS } from "@/shared/settings";

export const ProviderBinaryStatusSchema = z.object({
  adapter: z.enum(HARNESS_ADAPTER_IDS),
  provider: z.enum(AGENT_PROVIDER_IDS),
  installed: z.boolean(),
  installedVersion: z.string().max(200).nullable(),
  latestVersion: z.string().max(200).nullable(),
  latestVersionError: z.string().max(1_000).nullable().optional(),
  status: z.enum(PROVIDER_BINARY_UPDATE_STATUSES),
  executablePath: z.string().max(4_096).nullable(),
  updateCommand: z.string().max(4_096).nullable(),
  canUpdate: z.boolean(),
  updateUnavailableReason: z.string().max(1_000).nullable().optional(),
  checkedAt: z.string().datetime(),
  error: z.string().max(2_000).nullable().optional(),
}).strict();

export const ProviderBinariesStatusResponseSchema = z.object({
  checkedAt: z.string().datetime(),
  binaries: z.array(ProviderBinaryStatusSchema),
}).strict();

export const ProviderBinariesStatusQuerySchema = z.object({
  refresh: z.enum(["true", "false"]).optional(),
}).strict();

export const UpdateProviderBinaryRequestSchema = z.object({
  adapter: z.enum(HARNESS_ADAPTER_IDS),
}).strict();

export const UpdateProviderBinaryResponseSchema = z.object({
  binary: ProviderBinaryStatusSchema,
  previousVersion: z.string().max(200).nullable(),
  updated: z.boolean(),
  command: z.string().max(4_096),
  exitCode: z.number().int(),
  output: z.string().max(8_192).nullable().optional(),
}).strict();
