import type { ApiKeyKind, ApiKeySummary, AuditEventSummary, LogLevelName, ThemePreference, WebAppUserRole, WebAppUserSummary } from "../../contracts";
import type { OAuthStore } from "./oauth-types";

export interface UserRecord extends WebAppUserSummary {
  authVersion: number;
  authInitialized: boolean;
  disabledAt?: string;
}

export interface StoredPassword {
  identityId: string;
  hash: string;
  version: number;
}

export interface UserSetupLinkRecord {
  id: string;
  userId: string;
  tokenHash: string;
  kind: "invite" | "reset" | "owner-reset";
  createdByUserId?: string;
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
}

export interface AuditEventRecord extends AuditEventSummary {}

export interface StoredPasskey {
  id: string;
  userId: string;
  name: string;
  credentialId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
}

export interface ApiKeyRecord extends ApiKeySummary {
  userId: string;
  tokenHash: string;
  kind: ApiKeyKind;
  managedBy?: string;
}

export interface DeviceAuthRequestRecord {
  deviceCodeHash: string;
  userCode: string;
  clientId: string;
  scope: string;
  status: "pending" | "approved" | "denied" | "consumed";
  approvedByUserId?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface RefreshSessionRecord {
  id: string;
  userId: string;
  familyId: string;
  clientId: string;
  scope: string;
  refreshTokenHash: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export type DeviceAuthExchangeCandidate = Omit<RefreshSessionRecord, "userId"> & { userId?: string };

export interface SigningKeyRecord {
  alg: string;
  kid: string;
  publicJwk: Record<string, unknown>;
  privateJwk: Record<string, unknown>;
  createdAt: string;
  active?: boolean;
  retiredAt?: string;
}

export type DeviceAuthApprovalResult =
  | { kind: "approved"; record: DeviceAuthRequestRecord }
  | { kind: "already_approved"; record: DeviceAuthRequestRecord }
  | { kind: "not_found" | "expired" | "denied" | "consumed" | "conflict" };

export type DeviceAuthDenialResult =
  | { kind: "denied"; record: DeviceAuthRequestRecord }
  | { kind: "already_denied"; record: DeviceAuthRequestRecord }
  | { kind: "not_found" | "expired" | "approved" | "consumed" | "conflict" };

export type DeviceAuthExchangeResult =
  | {
      kind: "exchanged";
      request: DeviceAuthRequestRecord;
      user: UserRecord;
      session: RefreshSessionRecord;
    }
  | {
      kind:
        | "not_found"
        | "pending"
        | "denied"
        | "expired"
        | "consumed"
        | "client_mismatch"
        | "missing_user"
        | "disabled_user"
        | "conflict";
    };

export type SetupLinkCompletionResult =
  | { kind: "completed"; link: UserSetupLinkRecord; user: UserRecord }
  | { kind: "not_found" | "expired" | "consumed" | "user_mismatch" | "conflict" };

export type PasskeyPersistenceResult =
  | { kind: "saved"; user: UserRecord }
  | { kind: "missing_user" | "credential_conflict" | "conflict" };

export type RefreshSessionRotationResult =
  | {
      kind: "rotated";
      previous: RefreshSessionRecord;
      session: RefreshSessionRecord;
      user: UserRecord;
    }
  | { kind: "not_found" | "expired" | "client_mismatch" | "conflict" }
  | { kind: "replayed" | "disabled_user" | "missing_user"; familyId: string; userId?: string };

export type AccountDisableResult =
  | { kind: "disabled" | "already_disabled"; user: UserRecord }
  | { kind: "not_found" | "owner_immutable" | "conflict" };

export interface ClankyAccountStore {
  /** Required when OAuth is enabled; credentials must share account-store durability. */
  oauth?: OAuthStore;
  getPreference(key: string, userId?: string): Promise<string | undefined>;
  getOrCreateGlobalPreference(key: string, candidate: string): Promise<string>;
  setPreference(key: string, value: string, userId?: string): Promise<void>;
  deletePreference(key: string, userId?: string): Promise<void>;

  getThemePreference(userId?: string): Promise<ThemePreference | undefined>;
  setThemePreference(value: ThemePreference, userId?: string): Promise<void>;
  getLogLevelPreference(): Promise<LogLevelName | undefined>;
  setLogLevelPreference(value: LogLevelName): Promise<void>;
  getServerLogsEnabledPreference(): Promise<boolean | undefined>;
  setServerLogsEnabledPreference(value: boolean): Promise<void>;

  countUsers(): Promise<number>;
  listUsers(): Promise<UserRecord[]>;
  createUser(user: UserRecord): Promise<void>;
  inviteUser(user: UserRecord, link: UserSetupLinkRecord): Promise<boolean>;
  getUserById(id: string): Promise<UserRecord | undefined>;
  getUserByUsername(username: string): Promise<UserRecord | undefined>;
  getOwnerUser(): Promise<UserRecord | undefined>;
  getOrCreateDisabledAuthOwner(candidate: UserRecord): Promise<UserRecord>;
  createOwnerWithCredential(user: UserRecord, credential: StoredPassword | StoredPasskey): Promise<boolean>;
  setUserRole(id: string, role: WebAppUserRole, updatedAt: string): Promise<boolean>;
  markUserLogin(id: string, lastLoginAt: string): Promise<void>;
  incrementUserAuthVersion(id: string, updatedAt: string): Promise<void>;
  resetUserCredentials(id: string, link: UserSetupLinkRecord): Promise<UserRecord | undefined>;
  deleteUser(id: string): Promise<boolean>;

  getSetupLinkByTokenHash(tokenHash: string): Promise<UserSetupLinkRecord | undefined>;
  completeSetupLink(tokenHash: string, userId: string, passkey: StoredPasskey, completedAt: string): Promise<SetupLinkCompletionResult>;
  deletePendingSetupLinksForUser(userId: string, nowIso: string): Promise<void>;

  saveAuditEvent(record: AuditEventRecord): Promise<void>;
  listAuditEvents(limit?: number): Promise<AuditEventRecord[]>;

  listPasskeys(userId?: string): Promise<StoredPasskey[]>;
  getPasskeyByUserId(userId: string): Promise<StoredPasskey | undefined>;
  getPasskeyByCredentialId(credentialId: string): Promise<StoredPasskey | undefined>;
  savePasskey(passkey: StoredPasskey): Promise<void>;
  savePasskeyAndIncrementUserAuthVersion(passkey: StoredPasskey, updatedAt: string, expectedAuthVersion?: number, requireUninitialized?: boolean): Promise<PasskeyPersistenceResult>;
  recordPasskeyLogin(passkey: StoredPasskey, expectedAuthVersion: number, counter: number, lastUsedAt: string): Promise<boolean>;
  deletePasskeysForUser(userId: string): Promise<void>;
  deletePasskeyAndRevokeSessions(userId: string, timestamp: string): Promise<void>;

  getPassword(userId: string): Promise<StoredPassword | undefined>;
  setPassword(userId: string, expectedVersion: number | undefined, credential: Omit<StoredPassword, "identityId">, expectedAuthVersion: number): Promise<boolean>;
  listApiKeys(userId?: string): Promise<ApiKeyRecord[]>;
  getApiKeyByHash(tokenHash: string): Promise<ApiKeyRecord | undefined>;
  saveApiKey(record: ApiKeyRecord, maxActive?: number): Promise<boolean>;
  touchApiKey(id: string, lastUsedAt: string): Promise<boolean>;
  deleteApiKey(id: string, userId?: string): Promise<boolean>;
  deleteApiKeysForUser(userId: string): Promise<void>;
  deleteExpiredApiKeys?(nowIso: string): Promise<void>;

  saveDeviceAuthRequest(record: DeviceAuthRequestRecord): Promise<boolean>;
  getDeviceAuthByUserCode(userCode: string): Promise<DeviceAuthRequestRecord | undefined>;
  getDeviceAuthByDeviceCodeHash(deviceCodeHash: string): Promise<DeviceAuthRequestRecord | undefined>;
  approveDeviceAuth(userCode: string, userId: string, updatedAt: string): Promise<DeviceAuthApprovalResult>;
  denyDeviceAuth(userCode: string, updatedAt: string): Promise<DeviceAuthDenialResult>;
  exchangeDeviceAuth(deviceCodeHash: string, clientId: string | undefined, next: DeviceAuthExchangeCandidate, nowIso: string): Promise<DeviceAuthExchangeResult>;
  deleteExpiredDeviceAuthRequests(nowIso: string): Promise<void>;

  getSigningKey(): Promise<SigningKeyRecord | undefined>;
  listSigningKeys?(): Promise<SigningKeyRecord[]>;
  getOrCreateSigningKey(candidate: SigningKeyRecord): Promise<SigningKeyRecord>;
  rotateSigningKey?(expectedActiveKid: string, candidate: SigningKeyRecord, retiredAt: string): Promise<SigningKeyRecord>;
  pruneRetiredSigningKeys?(retiredBeforeIso: string): Promise<number>;

  saveRefreshSession(record: RefreshSessionRecord): Promise<void>;
  getRefreshSession(id: string, userId: string): Promise<RefreshSessionRecord | undefined>;
  getRefreshSessionByHash(refreshTokenHash: string): Promise<RefreshSessionRecord | undefined>;
  hasActiveRefreshFamily(userId: string, familyId: string, nowIso: string): Promise<boolean>;
  listRefreshSessions(userId?: string): Promise<RefreshSessionRecord[]>;
  rotateRefreshSession(oldHash: string, next: RefreshSessionRecord, nowIso: string, clientId?: string, resumable?: boolean): Promise<RefreshSessionRotationResult>;
  revokeRefreshSession(id: string, revokedAt: string, userId?: string): Promise<boolean>;
  revokeRefreshFamily(familyId: string, revokedAt: string): Promise<void>;
  revokeRefreshSessionsForUser(userId: string, revokedAt: string): Promise<void>;
  deleteExpiredRefreshSessions?(nowIso: string): Promise<void>;

  disableUser(id: string, disabledAt: string): Promise<AccountDisableResult>;
}
