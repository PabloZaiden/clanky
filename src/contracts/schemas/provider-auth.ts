/**
 * Zod schemas for execution-host provider authentication status and sign-in APIs.
 */

import { z } from "zod";
import {
  PROVIDER_AUTH_SESSION_STATES,
  PROVIDER_AUTH_SIGN_IN_METHODS,
  PROVIDER_AUTH_STATES,
} from "@/shared/provider-auth";
import { AGENT_PROVIDER_IDS } from "@/shared/settings";

const ProviderIdSchema = z.enum(AGENT_PROVIDER_IDS);
const SessionIdSchema = z.string().trim().min(1).max(200);
const NonEmptyShortStringSchema = z.string().trim().min(1).max(500);
const SecretInputSchema = z.string().trim().min(1).max(16_384);

export const OpenCodeIntegrationMethodSummarySchema = z.object({
  id: NonEmptyShortStringSchema,
  label: z.string().min(1).max(500),
  type: z.enum(["oauth", "api"]),
}).strict();

export const OpenCodeIntegrationSummarySchema = z.object({
  id: NonEmptyShortStringSchema,
  name: z.string().min(1).max(500),
  connected: z.boolean(),
  connectionCount: z.number().int().nonnegative(),
  methods: z.array(OpenCodeIntegrationMethodSummarySchema),
}).strict();

export const ProviderAuthAccountSummarySchema = z.object({
  login: z.string().max(500).nullable().optional(),
  email: z.string().max(500).nullable().optional(),
  host: z.string().max(500).nullable().optional(),
  authMethod: z.string().max(200).nullable().optional(),
  planType: z.string().max(200).nullable().optional(),
}).strict();

export const ProviderAuthStatusSchema = z.object({
  providerID: ProviderIdSchema,
  state: z.enum(PROVIDER_AUTH_STATES),
  installed: z.boolean(),
  signInSupported: z.boolean(),
  methods: z.array(z.enum(PROVIDER_AUTH_SIGN_IN_METHODS)),
  account: ProviderAuthAccountSummarySchema.nullable().optional(),
  integrations: z.array(OpenCodeIntegrationSummarySchema).optional(),
  manualCommand: z.string().max(500).nullable().optional(),
  error: z.string().max(2_000).nullable().optional(),
  checkedAt: z.string().datetime(),
}).strict();

export const ExecutionHostProviderAuthStatusResponseSchema = z.object({
  supported: z.boolean(),
  providers: z.array(ProviderAuthStatusSchema),
}).strict();

export const ProviderAuthAccountChoiceSchema = z.object({
  id: NonEmptyShortStringSchema,
  label: z.string().min(1).max(500),
  login: z.string().max(500).nullable().optional(),
  host: z.string().max(500).nullable().optional(),
}).strict();

export const ProviderAuthSessionSnapshotSchema = z.object({
  sessionId: SessionIdSchema,
  providerID: ProviderIdSchema,
  method: z.enum(PROVIDER_AUTH_SIGN_IN_METHODS),
  state: z.enum(PROVIDER_AUTH_SESSION_STATES),
  verificationUrl: z.string().max(4_096).nullable().optional(),
  userCode: z.string().max(200).nullable().optional(),
  instructions: z.string().max(4_000).nullable().optional(),
  prompt: z.string().max(2_000).nullable().optional(),
  accounts: z.array(ProviderAuthAccountChoiceSchema).optional(),
  account: ProviderAuthAccountSummarySchema.nullable().optional(),
  integrationId: z.string().max(500).nullable().optional(),
  intervalSeconds: z.number().int().positive().max(300).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  error: z.string().max(4_000).nullable().optional(),
}).strict();

export const StartProviderAuthSessionRequestSchema = z.discriminatedUnion("method", [
  z.object({
    providerID: z.literal("copilot"),
    method: z.literal("copilot_github_device_code"),
  }).strict(),
  z.object({
    providerID: z.literal("copilot"),
    method: z.literal("copilot_ghec_device_code"),
    host: z.string().trim().min(1).max(500).optional(),
  }).strict(),
  z.object({
    providerID: z.literal("codex"),
    method: z.literal("codex_chatgpt_device_code"),
  }).strict(),
  z.object({
    providerID: z.literal("codex"),
    method: z.literal("codex_api_key"),
    apiKey: SecretInputSchema,
  }).strict(),
  z.object({
    providerID: z.literal("opencode"),
    method: z.literal("opencode_oauth"),
    integrationId: NonEmptyShortStringSchema,
    methodId: NonEmptyShortStringSchema,
  }).strict(),
  z.object({
    providerID: z.literal("opencode"),
    method: z.literal("opencode_api_key"),
    integrationId: NonEmptyShortStringSchema,
    apiKey: SecretInputSchema,
  }).strict(),
  z.object({
    providerID: z.literal("grok"),
    method: z.literal("grok_device_code"),
  }).strict(),
  z.object({
    providerID: z.literal("grok"),
    method: z.literal("grok_api_key"),
    apiKey: SecretInputSchema,
  }).strict(),
]);

export const SubmitProviderAuthSessionInputRequestSchema = z.object({
  input: SecretInputSchema.optional(),
  consent: z.enum(["allow", "deny"]).optional(),
  accountId: NonEmptyShortStringSchema.optional(),
}).strict().refine(
  (value) => value.input !== undefined || value.consent !== undefined || value.accountId !== undefined,
  { message: "Submit input requires input, consent, or accountId." },
);

export const WorkerProviderAuthOperationSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("status"),
    providers: z.array(ProviderIdSchema).min(1).max(AGENT_PROVIDER_IDS.length).optional(),
  }).strict(),
  z.object({
    operation: z.literal("start"),
    request: StartProviderAuthSessionRequestSchema,
  }).strict(),
  z.object({
    operation: z.literal("poll"),
    sessionId: SessionIdSchema,
  }).strict(),
  z.object({
    operation: z.literal("submit"),
    sessionId: SessionIdSchema,
    input: SubmitProviderAuthSessionInputRequestSchema,
  }).strict(),
  z.object({
    operation: z.literal("cancel"),
    sessionId: SessionIdSchema,
  }).strict(),
]);
