/**
 * Owns managed CLI credentials for explicit human terminal sessions.
 *
 * Each launch receives a fresh credential. Only key metadata is persisted here.
 */

import {
  createManagedApiKey,
  listManagedApiKeys,
  revokeManagedApiKey,
  type RuntimeConfig,
  type ClankyAccountStore,
} from "@/platform/server";
import type { ManagedContextIdentity } from "@/shared/context-api-key";
import {
  createContextApiKeyAssociationForUser,
  getNextContextApiKeyGenerationForUser,
  listContextApiKeyAssociationsForUser,
  listContextApiKeyAssociationsForContextForUser,
  revokeContextApiKeyAssociationForUser,
  type ContextApiKeyAssociation,
} from "../persistence/context-api-keys";
import { getWorkspace } from "../persistence/workspaces";
import { DomainError } from "../domain/domain-error";
import { requireExecutionOwnerUser } from "../context/user-context";
import { managedContextIdentityResolver } from "./managed-context-identity";

const MANAGED_BY = "clanky.execution-context";
const RETIRED_RUNTIME_CREDENTIALS = new Set([
  "clanky.deterministic-agent-runtime", "clanky.control-chat", "clanky.control-runtime",
]);

export type ManagedCredentialErrorCode =
  | "managed_context_not_configured"
  | "managed_context_base_url_missing"
  | "managed_context_base_url_invalid"
  | "managed_context_disabled"
  | "managed_context_owner_mismatch"
  | "managed_context_setup_failed"
  | "managed_context_revocation_failed";

export class ManagedCredentialError extends DomainError<ManagedCredentialErrorCode> {}

export interface ManagedRuntimeCredential extends ManagedContextIdentity {
  apiKeyId: string;
  generation: number;
  baseUrl: string;
  token: string;
}

function contextKey(identity: ManagedContextIdentity): string {
  return JSON.stringify([
    identity.userId,
    identity.workspaceId,
    identity.contextType,
    identity.contextId,
  ]);
}

function contextDetails(identity: ManagedContextIdentity): Record<string, string> {
  return {
    workspaceId: identity.workspaceId,
    contextType: identity.contextType,
    contextId: identity.contextId,
  };
}

export class ManagedCredentialService {
  private store: ClankyAccountStore | undefined;
  private publicBaseUrl: string | undefined;
  private localBaseUrl: string | undefined;
  private readonly credentialLocks = new Map<string, Promise<void>>();

  configure(
    store: ClankyAccountStore,
    config: Pick<RuntimeConfig, "publicBaseUrl"> & { localBaseUrl?: string },
  ): void {
    this.store = store;
    this.publicBaseUrl = config.publicBaseUrl;
    this.localBaseUrl = config.localBaseUrl;
    this.credentialLocks.clear();
  }

  private async issueCredential(
    identity: ManagedContextIdentity,
  ): Promise<ManagedRuntimeCredential> {
    const user = requireExecutionOwnerUser();
    this.assertOwner(identity, user.id);
    if (identity.contextType !== "terminal_session") {
      throw new ManagedCredentialError(
        "managed_context_disabled",
        "Automatic Clanky credentials are unavailable for this execution adapter",
        { details: contextDetails(identity) },
      );
    }
    return await this.withCredentialLock(identity, async () => {
      const store = this.requireStore();
      const associations = await listContextApiKeyAssociationsForContextForUser(
        user.id,
        identity.workspaceId,
        identity.contextType,
        identity.contextId,
      );

      const workspace = await getWorkspace(identity.workspaceId);
      if (associations.length === 0) {
        if (!workspace) {
          throw new ManagedCredentialError("managed_context_not_configured", "Managed context workspace was not found", {
            details: contextDetails(identity),
          });
        }
        if (workspace.allowClankyContext !== true) {
          throw new ManagedCredentialError(
            "managed_context_disabled",
            "This workspace does not allow new Clanky execution contexts",
            { details: contextDetails(identity) },
          );
        }
      }

      // Listing also prunes expired keys before issuance.
      await listManagedApiKeys(store, user.id);
      const baseUrl = await this.requirePublicBaseUrl(identity);
      const generation = await getNextContextApiKeyGenerationForUser(
        user.id,
        identity.workspaceId,
        identity.contextType,
        identity.contextId,
      );
      const created = await createManagedApiKey(store, user, {
        name: "Clanky execution context",
        managedBy: MANAGED_BY,
        scopes: ["*"],
      });

      let association: ContextApiKeyAssociation;
      try {
        association = await createContextApiKeyAssociationForUser(user.id, {
          workspaceId: identity.workspaceId,
          contextType: identity.contextType,
          contextId: identity.contextId,
          apiKeyId: created.key.id,
          generation,
        });
      } catch (error) {
        try {
          await revokeManagedApiKey(store, created.key.id, user.id);
        } catch (cleanupError) {
          throw new ManagedCredentialError(
            "managed_context_setup_failed",
            "Failed to persist a managed execution credential and clean it up",
            {
              cause: new AggregateError([error, cleanupError], "Managed credential setup cleanup failed"),
              details: contextDetails(identity),
            },
          );
        }
        throw new ManagedCredentialError(
          "managed_context_setup_failed",
          "Failed to persist a managed execution credential",
          { cause: error, details: contextDetails(identity) },
        );
      }

      return {
        ...identity,
        apiKeyId: association.apiKeyId,
        generation: association.generation,
        baseUrl,
        token: created.token,
      };
    });
  }

  async ensureCredentialForRuntime(
    identity: ManagedContextIdentity,
  ): Promise<ManagedRuntimeCredential | undefined> {
    const user = requireExecutionOwnerUser();
    this.assertOwner(identity, user.id);
    if (identity.contextType !== "terminal_session") return undefined;
    const associations = await listContextApiKeyAssociationsForContextForUser(
      user.id,
      identity.workspaceId,
      identity.contextType,
      identity.contextId,
    );
    if (associations.length === 0) {
      const workspace = await getWorkspace(identity.workspaceId);
      if (!workspace) {
        throw new ManagedCredentialError("managed_context_not_configured", "Managed context workspace was not found", {
          details: contextDetails(identity),
        });
      }
      if (workspace.allowClankyContext !== true) {
        return undefined;
      }
    }

    return await this.issueCredential(identity);
  }

  async revokeCredential(credential: ManagedRuntimeCredential): Promise<void> {
    const user = requireExecutionOwnerUser();
    this.assertOwner(credential, user.id);
    await this.withCredentialLock(credential, async () => {
      const store = this.requireStore();
      try {
        await revokeManagedApiKey(store, credential.apiKeyId, user.id);
        await revokeContextApiKeyAssociationForUser(user.id, credential.apiKeyId);
      } catch (error) {
        throw new ManagedCredentialError(
          "managed_context_revocation_failed",
          "Failed to revoke a managed execution credential",
          {
            cause: error,
            details: contextDetails(credential),
          },
        );
      }
    });
  }

  async revokeContext(identity: ManagedContextIdentity): Promise<void> {
    const user = requireExecutionOwnerUser();
    this.assertOwner(identity, user.id);
    await this.withCredentialLock(identity, async () => {
      const store = this.requireStore();
      const associations = await listContextApiKeyAssociationsForContextForUser(
        user.id,
        identity.workspaceId,
        identity.contextType,
        identity.contextId,
      );
      let firstError: unknown;

      for (const association of associations) {
        try {
          await revokeManagedApiKey(store, association.apiKeyId, user.id);
          await revokeContextApiKeyAssociationForUser(user.id, association.apiKeyId);
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) {
        throw new ManagedCredentialError(
          "managed_context_revocation_failed",
          "Failed to revoke one or more managed execution credentials",
          { cause: firstError, details: contextDetails(identity) },
        );
      }
    });
  }

  async revokeContextIfConfigured(identity: ManagedContextIdentity): Promise<void> {
    if (!this.store) {
      return;
    }
    await this.revokeContext(identity);
  }

  async revokeWorkspace(workspaceId: string): Promise<void> {
    if (!this.store) {
      return;
    }
    const user = requireExecutionOwnerUser();
    const associations = await listContextApiKeyAssociationsForUser(user.id);
    const contextKeys = new Set<string>();
    for (const association of associations) {
      if (association.workspaceId !== workspaceId) {
        continue;
      }
      const identityKey = contextKey(association);
      if (contextKeys.has(identityKey)) {
        continue;
      }
      contextKeys.add(identityKey);
      await this.revokeContext(association);
    }
  }

  async reconcileCurrentUser(): Promise<number> {
    if (!this.store) {
      return 0;
    }
    const user = requireExecutionOwnerUser();
    const associations = await listContextApiKeyAssociationsForUser(user.id);
    const managedKeys = await listManagedApiKeys(this.store, user.id);
    const managedKeysById = new Map(managedKeys.map((key) => [key.id, key]));
    const activeAssociationKeyIds = new Set<string>();
    const contextKeys = new Set<string>();
    let revokedContextCount = 0;
    for (const association of associations) {
      if (association.revokedAt) {
        continue;
      }
      const key = managedKeysById.get(association.apiKeyId);
      if (!key) {
        await revokeContextApiKeyAssociationForUser(user.id, association.apiKeyId);
        revokedContextCount += 1;
        continue;
      }
      activeAssociationKeyIds.add(association.apiKeyId);
      if (association.contextType !== "terminal_session") {
        await revokeManagedApiKey(this.store, association.apiKeyId, user.id);
        await revokeContextApiKeyAssociationForUser(user.id, association.apiKeyId);
        revokedContextCount += 1;
        continue;
      }
      const identityKey = contextKey(association);
      if (contextKeys.has(identityKey)) {
        continue;
      }
      contextKeys.add(identityKey);
      if (await managedContextIdentityResolver.isActive(association)) {
        continue;
      }
      await this.revokeContext(association);
      revokedContextCount += 1;
    }
    for (const managedKey of managedKeys) {
      if (
        RETIRED_RUNTIME_CREDENTIALS.has(managedKey.managedBy ?? "")
        && !activeAssociationKeyIds.has(managedKey.id)
      ) {
        await revokeManagedApiKey(this.store, managedKey.id, user.id);
        revokedContextCount += 1;
      }
    }
    return revokedContextCount;
  }

  async cleanupFailedLaunch(
    credential: ManagedRuntimeCredential,
    launchError: unknown,
  ): Promise<never> {
    try {
      await this.revokeCredential(credential);
    } catch (cleanupError) {
      throw new ManagedCredentialError(
        "managed_context_setup_failed",
        "Managed runtime launch failed and its credential could not be revoked",
        {
          cause: new AggregateError([launchError, cleanupError], "Managed runtime launch cleanup failed"),
          details: contextDetails(credential),
        },
      );
    }
    throw launchError;
  }

  private assertOwner(identity: ManagedContextIdentity, userId: string): void {
    if (identity.userId !== userId) {
      throw new ManagedCredentialError(
        "managed_context_owner_mismatch",
        "Managed execution context belongs to another user",
        { details: contextDetails(identity) },
      );
    }
  }

  private requireStore(): ClankyAccountStore {
    if (!this.store) {
      throw new ManagedCredentialError(
        "managed_context_not_configured",
        "Managed execution credentials are not configured",
      );
    }
    return this.store;
  }

  private async requirePublicBaseUrl(identity: ManagedContextIdentity): Promise<string> {
    let rawValue = this.publicBaseUrl?.trim();
    if (!rawValue) {
      const workspace = await getWorkspace(identity.workspaceId);
      if (workspace?.executionHostBinding.host.kind === "local") {
        rawValue = this.localBaseUrl?.trim();
      }
    }
    if (!rawValue) {
      throw new ManagedCredentialError(
        "managed_context_base_url_missing",
        "A reachable Clanky public base URL must be configured before starting a managed execution context on a remote workspace",
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(rawValue);
    } catch (error) {
      throw new ManagedCredentialError(
        "managed_context_base_url_invalid",
        "CLANKY_PUBLIC_BASE_URL must be an absolute HTTP(S) origin",
        { cause: error },
      );
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      || parsed.username
      || parsed.password
      || parsed.pathname !== "/"
      || parsed.search
      || parsed.hash
    ) {
      throw new ManagedCredentialError(
        "managed_context_base_url_invalid",
        "CLANKY_PUBLIC_BASE_URL must be an absolute HTTP(S) origin",
      );
    }
    return parsed.origin;
  }

  private async withCredentialLock<T>(
    identity: ManagedContextIdentity,
    operation: () => Promise<T>,
  ): Promise<T> {
    const lockKey = contextKey(identity);
    const previous = this.credentialLocks.get(lockKey);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.credentialLocks.set(lockKey, current);
    if (previous) {
      await previous;
    }
    try {
      return await operation();
    } finally {
      release();
      if (this.credentialLocks.get(lockKey) === current) {
        this.credentialLocks.delete(lockKey);
      }
    }
  }
}

export const managedCredentialService = new ManagedCredentialService();
