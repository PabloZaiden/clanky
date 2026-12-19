import { z } from "zod";
import {
  WORKSPACE_MCP_AUTH_MODES,
  WORKSPACE_MCP_OAUTH_MODES,
  WORKSPACE_MCP_STATUSES,
  WORKSPACE_MCP_TRANSACTION_STATES,
  WORKSPACE_MCP_TRANSPORTS,
} from "@/shared/workspace-mcp";

const HttpUrlSchema = z.string().trim().url().refine(
  (value) => value.startsWith("https://") || value.startsWith("http://"),
  "Use an http:// or https:// URL.",
);

const HeaderNameSchema = z.string().trim().min(1).max(128).regex(
  /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/,
  "Invalid HTTP header name.",
);

const HeaderMapSchema = z.record(
  HeaderNameSchema,
  z.string().max(8192),
);

const EnvVarNameSchema = z.string().trim().min(1).max(128).regex(
  /^[A-Za-z_][A-Za-z0-9_]*$/,
  "Invalid environment variable name.",
);

const EnvMapSchema = z.record(
  EnvVarNameSchema,
  z.string().max(8192),
);

export const WorkspaceMcpStdioConfigInputSchema = z.object({
  command: z.string().trim().min(1).max(1024),
  args: z.array(z.string().max(4096)).max(128).optional(),
  cwd: z.string().trim().min(1).max(4096).optional(),
}).strict();

export const WorkspaceMcpStdioConfigUpdateSchema = z.object({
  command: z.string().trim().min(1).max(1024).optional(),
  args: z.array(z.string().max(4096)).max(128).nullable().optional(),
  cwd: z.string().trim().min(1).max(4096).nullable().optional(),
}).strict();

export const WorkspaceMcpOAuthConfigInputSchema = z.object({
  issuer: HttpUrlSchema.optional(),
  tenantId: z.string().trim().min(1).max(200).optional(),
  authorizationEndpoint: HttpUrlSchema.optional(),
  tokenEndpoint: HttpUrlSchema.optional(),
  deviceAuthorizationEndpoint: HttpUrlSchema.optional(),
  registrationEndpoint: HttpUrlSchema.optional(),
  resource: HttpUrlSchema.optional(),
  clientId: z.string().trim().min(1).max(500).optional(),
  clientSecret: z.string().max(4096).nullable().optional(),
  scopes: z.array(z.string().trim().min(1).max(256)).max(64).optional(),
  redirectUri: HttpUrlSchema.optional(),
  supportsDeviceCode: z.boolean().optional(),
  supportsDynamicRegistration: z.boolean().optional(),
}).strict();

export const WorkspaceMcpOAuthConfigUpdateSchema = z.object({
  issuer: HttpUrlSchema.nullable().optional(),
  tenantId: z.string().trim().min(1).max(200).nullable().optional(),
  authorizationEndpoint: HttpUrlSchema.nullable().optional(),
  tokenEndpoint: HttpUrlSchema.nullable().optional(),
  deviceAuthorizationEndpoint: HttpUrlSchema.nullable().optional(),
  registrationEndpoint: HttpUrlSchema.nullable().optional(),
  resource: HttpUrlSchema.nullable().optional(),
  clientId: z.string().trim().min(1).max(500).nullable().optional(),
  clientSecret: z.string().max(4096).nullable().optional(),
  scopes: z.array(z.string().trim().min(1).max(256)).max(64).nullable().optional(),
  redirectUri: HttpUrlSchema.nullable().optional(),
  supportsDeviceCode: z.boolean().nullable().optional(),
  supportsDynamicRegistration: z.boolean().nullable().optional(),
}).strict();

export const WorkspaceMcpCredentialsInputSchema = z.object({
  bearerToken: z.string().min(1).max(8192).optional(),
  basicUsername: z.string().max(256).optional(),
  pat: z.string().min(1).max(8192).optional(),
  headers: HeaderMapSchema.optional(),
  removeHeaderNames: z.array(HeaderNameSchema).max(64).optional(),
  env: EnvMapSchema.optional(),
  removeEnvVarNames: z.array(EnvVarNameSchema).max(64).optional(),
}).strict();

export const CreateWorkspaceMcpServerRequestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  transport: z.enum(WORKSPACE_MCP_TRANSPORTS).optional(),
  url: HttpUrlSchema.optional(),
  stdio: WorkspaceMcpStdioConfigInputSchema.optional(),
  enabled: z.boolean().optional(),
  authMode: z.enum(WORKSPACE_MCP_AUTH_MODES).optional(),
  oauth: WorkspaceMcpOAuthConfigInputSchema.optional(),
  credentials: WorkspaceMcpCredentialsInputSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const transport = value.transport ?? "http";
  if (transport === "http") {
    if (!value.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["url"],
        message: "Server URL is required for remote HTTP MCP servers.",
      });
    }
    if (!value.authMode) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["authMode"],
        message: "Authentication mode is required for remote HTTP MCP servers.",
      });
    }
    if (value.stdio) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stdio"],
        message: "Local stdio configuration is only valid for local stdio MCP servers.",
      });
    }
  } else {
    if (!value.stdio?.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stdio", "command"],
        message: "Command is required for local stdio MCP servers.",
      });
    }
    if (value.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["url"],
        message: "Server URL is not used for local stdio MCP servers.",
      });
    }
    if (value.authMode && value.authMode !== "none") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["authMode"],
        message: "Local stdio MCP servers do not use HTTP authentication.",
      });
    }
    if (value.oauth) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["oauth"],
        message: "OAuth configuration is not used for local stdio MCP servers.",
      });
    }
  }
});

export const UpdateWorkspaceMcpServerRequestSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  transport: z.enum(WORKSPACE_MCP_TRANSPORTS).optional(),
  url: HttpUrlSchema.optional(),
  stdio: WorkspaceMcpStdioConfigUpdateSchema.nullable().optional(),
  enabled: z.boolean().optional(),
  authMode: z.enum(WORKSPACE_MCP_AUTH_MODES).optional(),
  oauth: WorkspaceMcpOAuthConfigUpdateSchema.nullable().optional(),
  credentials: WorkspaceMcpCredentialsInputSchema.optional(),
  clearCredentials: z.boolean().optional(),
}).strict();

export const DiscoverWorkspaceMcpRequestSchema = z.object({
  url: HttpUrlSchema,
}).strict();

export const StartWorkspaceMcpOAuthRequestSchema = z.object({
  mode: z.enum(WORKSPACE_MCP_OAUTH_MODES).optional(),
  redirectUri: HttpUrlSchema.optional(),
}).strict();

export const CompleteWorkspaceMcpOAuthRequestSchema = z.object({
  transactionId: z.string().trim().min(1).max(128),
  confirmationCode: z.string().trim().min(4).max(32).optional(),
  pastedCallbackUrl: z.string().trim().min(1).max(16384).optional(),
  authorizationCode: z.string().trim().min(1).max(8192).optional(),
}).strict().refine(
  (value) => Boolean(value.confirmationCode || value.pastedCallbackUrl || value.authorizationCode),
  "Provide a confirmation code, pasted redirect URL, or authorization code.",
);

export const CompleteWorkspaceMcpOAuthManualRequestSchema = z.object({
  transactionId: z.string().trim().min(1).max(128),
  input: z.string().trim().min(1).max(16384),
}).strict();

export const ConfirmWorkspaceMcpOAuthRequestSchema = z.object({
  transactionId: z.string().trim().min(1).max(128),
  confirmationCode: z.string().trim().min(4).max(32),
}).strict();

export const CancelWorkspaceMcpOAuthRequestSchema = z.object({
  transactionId: z.string().trim().min(1).max(128),
}).strict();

export const WorkspaceMcpToolSummarySchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});

export const WorkspaceMcpDiscoveryResultSchema = z.object({
  reachable: z.boolean(),
  authRequired: z.boolean(),
  recommendedAuthMode: z.enum(WORKSPACE_MCP_AUTH_MODES),
  resource: z.string().optional(),
  issuer: z.string().optional(),
  authorizationEndpoint: z.string().optional(),
  tokenEndpoint: z.string().optional(),
  deviceAuthorizationEndpoint: z.string().optional(),
  registrationEndpoint: z.string().optional(),
  scopesSupported: z.array(z.string()).optional(),
  supportsDynamicRegistration: z.boolean(),
  supportsDeviceCode: z.boolean(),
  tools: z.array(WorkspaceMcpToolSummarySchema).optional(),
  error: z.string().optional(),
});

export const WorkspaceMcpStatusSchema = z.enum(WORKSPACE_MCP_STATUSES);
export const WorkspaceMcpTransactionStateSchema = z.enum(WORKSPACE_MCP_TRANSACTION_STATES);

export const WorkspaceMcpStoredCredentialsSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("bearer"), token: z.string() }).strict(),
  z.object({ kind: z.literal("basic_pat"), username: z.string(), pat: z.string() }).strict(),
  z.object({ kind: z.literal("custom_headers"), headers: z.record(z.string(), z.string()) }).strict(),
  z.object({ kind: z.literal("stdio_env"), env: z.record(z.string(), z.string()) }).strict(),
  z.object({
    kind: z.literal("oauth"),
    grantId: z.string().optional(),
    accessToken: z.string().optional(),
    refreshToken: z.string().optional(),
    tokenType: z.string().optional(),
    scope: z.string().optional(),
    clientSecret: z.string().optional(),
  }).strict(),
]);

export const WorkspaceMcpCredentialsResponseSchema = z.object({
  authMode: z.enum(WORKSPACE_MCP_AUTH_MODES),
  transport: z.enum(WORKSPACE_MCP_TRANSPORTS),
  credentials: WorkspaceMcpStoredCredentialsSchema.nullable(),
}).strict();

export type WorkspaceMcpCredentialsResponse = z.infer<typeof WorkspaceMcpCredentialsResponseSchema>;

/**
 * Worker-side remote MCP execution operations (local or signed Mesh worker RPC).
 */
export const WorkerMcpOperationSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("discover"),
    url: HttpUrlSchema,
  }).strict(),
  z.object({
    operation: z.literal("registerClient"),
    registrationEndpoint: HttpUrlSchema,
    redirectUri: HttpUrlSchema,
    clientName: z.string().min(1).max(200),
    scopes: z.array(z.string()).optional(),
  }).strict(),
  z.object({
    operation: z.literal("exchangeCode"),
    tokenEndpoint: HttpUrlSchema,
    clientId: z.string().min(1),
    clientSecret: z.string().optional(),
    code: z.string().min(1),
    codeVerifier: z.string().min(1),
    redirectUri: HttpUrlSchema,
    resource: HttpUrlSchema.optional(),
  }).strict(),
  z.object({
    operation: z.literal("startDeviceAuth"),
    deviceAuthorizationEndpoint: HttpUrlSchema,
    clientId: z.string().min(1),
    scopes: z.array(z.string()).optional(),
    resource: HttpUrlSchema.optional(),
  }).strict(),
  z.object({
    operation: z.literal("pollDeviceToken"),
    tokenEndpoint: HttpUrlSchema,
    clientId: z.string().min(1),
    clientSecret: z.string().optional(),
    deviceCode: z.string().min(1),
    resource: HttpUrlSchema.optional(),
  }).strict(),
  z.object({
    operation: z.literal("refreshToken"),
    tokenEndpoint: HttpUrlSchema,
    clientId: z.string().min(1),
    clientSecret: z.string().optional(),
    refreshToken: z.string().min(1),
    scopes: z.array(z.string()).optional(),
    resource: HttpUrlSchema.optional(),
  }).strict(),
  z.object({
    operation: z.literal("verifyTools"),
    url: HttpUrlSchema,
    headers: z.record(z.string(), z.string()),
  }).strict(),
  z.object({
    operation: z.literal("verifyStdioTools"),
    command: z.string().min(1).max(1024),
    args: z.array(z.string().max(4096)).max(128),
    cwd: z.string().max(4096).optional(),
    env: z.record(z.string(), z.string()),
  }).strict(),
]);

export type WorkerMcpOperation = z.infer<typeof WorkerMcpOperationSchema>;

export const WorkerMcpProxyTargetSchema = z.object({
  serverId: z.string().min(1),
  serverKey: z.string().min(1),
  name: z.string().min(1),
  url: HttpUrlSchema,
  authMode: z.enum(WORKSPACE_MCP_AUTH_MODES),
  status: z.enum(WORKSPACE_MCP_STATUSES),
  headers: z.record(z.string(), z.string()),
  tokenVersion: z.number().int().nonnegative(),
  tokenExpiresAt: z.string().nullable(),
  authEpoch: z.string().optional(),
  canRefresh: z.boolean().optional(),
});

export const WorkerMcpStdioTargetSchema = z.object({
  serverId: z.string().min(1),
  serverKey: z.string().min(1),
  name: z.string().min(1),
  command: z.string().min(1).max(1024),
  args: z.array(z.string().max(4096)).max(128),
  cwd: z.string().max(4096).optional(),
  env: z.record(z.string(), z.string()),
  authEpoch: z.string().optional(),
});

export type WorkerMcpStdioTarget = z.infer<typeof WorkerMcpStdioTargetSchema>;

export const WorkerMcpProxyRefreshResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    headers: z.record(z.string(), z.string()),
    tokenVersion: z.number().int().nonnegative(),
    tokenExpiresAt: z.string().nullable(),
    canRefresh: z.boolean().optional(),
  }),
  z.object({
    ok: z.literal(false),
    authRequired: z.boolean(),
    error: z.string(),
  }),
]);

export type CreateWorkspaceMcpServerRequest = z.infer<typeof CreateWorkspaceMcpServerRequestSchema>;
export type UpdateWorkspaceMcpServerRequest = z.infer<typeof UpdateWorkspaceMcpServerRequestSchema>;
export type DiscoverWorkspaceMcpRequest = z.infer<typeof DiscoverWorkspaceMcpRequestSchema>;
export type StartWorkspaceMcpOAuthRequest = z.infer<typeof StartWorkspaceMcpOAuthRequestSchema>;
export type CompleteWorkspaceMcpOAuthRequest = z.infer<typeof CompleteWorkspaceMcpOAuthRequestSchema>;
export type CompleteWorkspaceMcpOAuthManualRequest = z.infer<typeof CompleteWorkspaceMcpOAuthManualRequestSchema>;
export type ConfirmWorkspaceMcpOAuthRequest = z.infer<typeof ConfirmWorkspaceMcpOAuthRequestSchema>;
export type CancelWorkspaceMcpOAuthRequest = z.infer<typeof CancelWorkspaceMcpOAuthRequestSchema>;
