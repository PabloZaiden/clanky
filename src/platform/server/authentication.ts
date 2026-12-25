import type { ClientTicketRequest, ClientTicketResponse, CurrentUser } from "../contracts";
import { authenticateApiKey } from "./auth/api-keys";
import {
  getPasskeySessionUser,
  getPasskeySession,
} from "./auth/passkeys";
import { verifyAccessToken } from "./auth/device-auth";
import { createClientTickets } from "./auth/client-tickets";
import { createUserRecord, toCurrentUser } from "./auth/users";
import type { ClankyAccountStore } from "./auth/store";
import { AuthError, type AuthenticatedRequestState } from "./auth/types";
import { errorResponse, jsonResponse, requestBodyErrorResponse } from "@pablozaiden/webapp/server";
import type { RuntimeConfig } from "./runtime-config";
import type { RouteAuth } from "./routes";

export interface AuthenticationDependencies {
  store: ClankyAccountStore;
  config: RuntimeConfig;
  passkeysEnabled: boolean;
  apiKeysEnabled: boolean;
  deviceAuthEnabled: boolean;
  realtimePath: string;
}

export interface Authentication {
  authorize(req: Request, required: boolean): Promise<AuthenticatedRequestState | Response>;
  prepareRequest(req: Request): Promise<Request>;
  issueClientTicket(req: Request, auth: AuthenticatedRequestState, input: ClientTicketRequest): ClientTicketResponse;
  clearClientTickets(): void;
  configUser(req: Request): Promise<CurrentUser | undefined>;
  currentUser(auth: AuthenticatedRequestState): CurrentUser | undefined;
  requireUser(auth: AuthenticatedRequestState): CurrentUser;
  requireAdmin(auth: AuthenticatedRequestState): CurrentUser;
  requireOwner(auth: AuthenticatedRequestState): CurrentUser;
  assertUser(auth: AuthenticatedRequestState, userId: string): CurrentUser;
}

function bearerToken(req: Request): string | undefined {
  const header = req.headers.get("authorization")?.trim();
  if (!header) {
    return undefined;
  }
  const [scheme, token] = header.split(/\s+/, 2);
  return scheme?.toLowerCase() === "bearer" ? token : undefined;
}

export function scopesFromBearer(claims: { scope: string }): string[] {
  return claims.scope.split(/\s+/).filter(Boolean);
}

function currentUser(auth: AuthenticatedRequestState): CurrentUser | undefined {
  return auth.kind === "anonymous" ? undefined : auth.user;
}

function requireUser(auth: AuthenticatedRequestState): CurrentUser {
  const user = currentUser(auth);
  if (!user) {
    throw new AuthError("authentication_required", "Authentication is required", 401);
  }
  return user;
}

function requireAdmin(auth: AuthenticatedRequestState): CurrentUser {
  const user = requireUser(auth);
  if (auth.kind === "delegated" || !user.isAdmin) {
    throw new AuthError("admin_required", "Admin permissions are required", 403);
  }
  return user;
}

function requireOwner(auth: AuthenticatedRequestState): CurrentUser {
  const user = requireUser(auth);
  if (auth.kind === "delegated" || !user.isOwner) {
    throw new AuthError("owner_required", "Owner permissions are required", 403);
  }
  return user;
}

function assertUser(auth: AuthenticatedRequestState, userId: string): CurrentUser {
  const user = requireUser(auth);
  if (user.id !== userId) {
    throw new AuthError("forbidden", "You cannot access another user's resource", 403);
  }
  return user;
}

export function requiresAuth(routeAuth: RouteAuth): boolean {
  return routeAuth !== "public" && routeAuth !== "optional";
}

export function enforceRouteAuth(routeAuth: RouteAuth, auth: AuthenticatedRequestState, authentication: Authentication): void {
  if (routeAuth === "user") {
    authentication.requireUser(auth);
  } else if (routeAuth === "admin") {
    authentication.requireAdmin(auth);
  } else if (routeAuth === "owner") {
    authentication.requireOwner(auth);
  }
}

export function tokenError(error: unknown): Response {
  if (error instanceof AuthError) {
    return jsonResponse({ error: error.code, error_description: error.message }, { status: error.status });
  }
  return jsonResponse({ error: "server_error", error_description: "An unexpected auth error occurred" }, { status: 500 });
}

export function frameworkRouteErrorResponse(error: unknown): Response | undefined {
  const requestBodyFailure = requestBodyErrorResponse(error);
  if (requestBodyFailure) {
    return requestBodyFailure;
  }
  if (error instanceof AuthError) {
    return errorResponse(error.status, error.code, error.message);
  }
  return undefined;
}

export function authErrorResponse(error: unknown): Response {
  return frameworkRouteErrorResponse(error) ?? errorResponse(500, "request_failed", "Request failed");
}

export function createAuthentication(dependencies: AuthenticationDependencies): Authentication {
  const { store, config, passkeysEnabled, apiKeysEnabled, deviceAuthEnabled } = dependencies;
  async function verifyBearer(token: string): Promise<Extract<AuthenticatedRequestState, { kind: "bearer" }>> {
    if (!deviceAuthEnabled) throw new AuthError("invalid_token", "Device authentication is disabled", 401);
    return verifyAccessToken(store, config, token);
  }
  const clientTickets = createClientTickets(verifyBearer, dependencies.realtimePath);

  async function disabledAuthOwner() {
    const owner = await store.getOwnerUser()
      ?? await store.getOrCreateDisabledAuthOwner(createUserRecord({ username: "admin", role: "owner" }));
    return { user: toCurrentUser(owner), authVersion: owner.authVersion };
  }

  async function authorize(req: Request, required: boolean): Promise<AuthenticatedRequestState | Response> {
    const ticket = clientTickets.authentication(req);
    if (ticket) return ticket;
    const token = bearerToken(req);
    if (token) {
      if (deviceAuthEnabled) {
        try {
          return await verifyBearer(token);
        } catch {
          // Fall through to API keys.
        }
      }
      if (apiKeysEnabled) {
        const apiKey = await authenticateApiKey(store, token);
        if (apiKey) {
          return { kind: "api-key", ...apiKey };
        }
      }
      return errorResponse(401, "invalid_token", "Invalid authentication token");
    }
    if (passkeysEnabled) {
      if (config.passkeyDisabled) {
        return { kind: "passkey", ...await disabledAuthOwner() };
      }
      const session = await getPasskeySession(req, store, config);
      if (session) {
        return { kind: "passkey", ...session };
      }
    }
    if (required && passkeysEnabled) {
      return errorResponse(401, "authentication_required", "Authentication is required", undefined, {
        headers: { "x-webapp-passkey-required": "true" },
      });
    }
    return { kind: "anonymous" };
  }

  async function configUser(req: Request): Promise<CurrentUser | undefined> {
    if (!passkeysEnabled) {
      return undefined;
    }
    if (config.passkeyDisabled) {
      return (await disabledAuthOwner()).user;
    }
    return getPasskeySessionUser(req, store, config);
  }

  return {
    authorize,
    prepareRequest: clientTickets.prepare,
    issueClientTicket(req, auth, input) {
      const token = bearerToken(req);
      if (auth.kind !== "bearer" || auth.clientTicket || !token) {
        throw new AuthError("bearer_required", "A device access token is required", 401);
      }
      return clientTickets.issue(req, auth, input, token);
    },
    clearClientTickets: clientTickets.clear,
    configUser,
    currentUser,
    requireUser,
    requireAdmin,
    requireOwner,
    assertUser,
  };
}
