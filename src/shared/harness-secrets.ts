export const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;
export const SECRET_TOOL_NAME = "clanky_request_secret";
export const LIST_SECRETS_TOOL_NAME = "clanky_list_secrets";

export interface SecretFileReference {
  path: string;
  expiresAt: number;
}

export type SecretFileResult =
  | ({ status: "saved" } & SecretFileReference)
  | { status: "declined" };

export interface ListSecretsResult {
  secrets: string[];
}

export interface ResolvedHarnessWorkspaceSecret {
  name: string;
  value: string;
  updatedAt: string;
}

export interface WorkspaceSecretResolver {
  listNames(signal?: AbortSignal): Promise<string[]>;
  resolve(name: string, signal?: AbortSignal): Promise<ResolvedHarnessWorkspaceSecret | null>;
}
