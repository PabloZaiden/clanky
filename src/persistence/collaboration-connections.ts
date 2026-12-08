/**
 * User-bound connection metadata and private pairing keys, never content.
 */

import { z } from "zod";
import type { CollaborationConnection } from "@/shared/collaboration";
import { COLLABORATION_MAX_CONNECTIONS, collaborationRoute } from "@/shared/collaboration";
import { CollaborationConnectionSchema } from "@/contracts/schemas/collaboration";
import { DomainError } from "../domain/domain-error";
import {
  activateCollaborationPairing, assertCollaborationPairingRevision,
} from "../client-sdk/collaboration/pairing-state";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { getCollaborationOwner, parseCollaborationRecord } from "./collaboration-storage";

const ConnectionRowSchema = z.object({
  id: z.string(),
  protocol_version: z.literal(1),
  local_user_id: z.string(),
  name: z.string().nullable(),
  controller_node_id: z.string(),
  controller_public_key: z.string(),
  controller_fingerprint: z.string(),
  node_id: z.string(),
  public_key: z.string(),
  fingerprint: z.string(),
  guest_id: z.string().nullable(),
  status: z.enum(["pending", "active", "revoked"]),
  created_at: z.string(),
  pending_expires_at: z.string(),
}).and(z.union([
  z.object({ controller_url: z.string(), relay_url: z.null(), relay_fingerprint: z.null() }),
  z.object({ controller_url: z.null(), relay_url: z.string(), relay_fingerprint: z.string() }),
]));

const CONNECTION_METADATA = `
  connection.id, connection.protocol_version, connection.local_user_id, connection.name,
  connection.controller_node_id, connection.controller_public_key, connection.controller_fingerprint,
  connection.controller_url, connection.relay_url, connection.relay_fingerprint, connection.node_id,
  connection.public_key, connection.fingerprint, connection.guest_id, connection.status,
  connection.created_at, connection.pending_expires_at
`;

function decodeConnection(value: unknown): CollaborationConnection {
  const row = parseCollaborationRecord(ConnectionRowSchema, value);
  return parseCollaborationRecord(CollaborationConnectionSchema, {
    id: row.id,
    protocolVersion: row.protocol_version,
    name: row.name,
    controller: { nodeId: row.controller_node_id, publicKey: row.controller_public_key,
      fingerprint: row.controller_fingerprint },
    identity: { nodeId: row.node_id, publicKey: row.public_key, fingerprint: row.fingerprint },
    ...collaborationRoute(row.controller_url === null
      ? { relayUrl: row.relay_url, relayFingerprint: row.relay_fingerprint }
      : { controllerUrl: row.controller_url }),
    guestId: row.guest_id,
    status: row.status,
    createdAt: row.created_at,
    pendingExpiresAt: row.pending_expires_at,
  });
}

export async function insertCollaborationConnection(
  localUserId: string,
  connection: CollaborationConnection,
  privateKey: string,
): Promise<void> {
  const route = collaborationRoute(connection);
  await getSqlConnection().transaction(async (db) => {
    if (!await getCollaborationOwner(localUserId, db)) {
      throw new DomainError("collaboration_user_unavailable", "The local user is unavailable.");
    }
    const count = parseCollaborationRecord(z.object({ count: z.number().int() }),
      await db.get("SELECT count(*) AS count FROM collaboration_connections WHERE local_user_id = $1", [localUserId]));
    if (count.count >= COLLABORATION_MAX_CONNECTIONS) {
      throw new DomainError("collaboration_connection_limit", "Remove an unused connection before creating another.");
    }
    await db.run(`
      INSERT INTO collaboration_connections
        (id, local_user_id, protocol_version, name, controller_node_id, controller_public_key, controller_fingerprint,
         controller_url, relay_url, relay_fingerprint, node_id, public_key, fingerprint, private_key,
         guest_id, status, created_at, pending_expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NULL, 'pending', $15, $16)
    `, [connection.id, localUserId, connection.protocolVersion, connection.name, connection.controller.nodeId,
      connection.controller.publicKey, connection.controller.fingerprint,
      route.controllerUrl ?? null, route.relayUrl ?? null, route.relayFingerprint ?? null, connection.identity.nodeId,
      connection.identity.publicKey, connection.identity.fingerprint, privateKey,
      connection.createdAt, connection.pendingExpiresAt]);
  });
}

export async function getCollaborationConnection(
  localUserId: string,
  connectionId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<CollaborationConnection | undefined> {
  const row = await db.get(`
    SELECT ${CONNECTION_METADATA} FROM collaboration_connections connection
    JOIN webapp_users owner ON owner.id = connection.local_user_id AND owner.disabled_at IS NULL
    WHERE connection.id = $1 AND connection.local_user_id = $2
  `, [connectionId, localUserId]);
  return row ? decodeConnection(row) : undefined;
}

export async function requireCollaborationConnection(
  localUserId: string, connectionId: string, db: SqlExecutor = getSqlConnection(),
): Promise<CollaborationConnection> {
  const connection = await getCollaborationConnection(localUserId, connectionId, db);
  if (!connection) {
    throw new DomainError("collaboration_connection_not_found", "Connection not found.");
  }
  return connection;
}

export async function listCollaborationConnections(localUserId: string): Promise<CollaborationConnection[]> {
  const rows = await getSqlConnection().all(`
    SELECT ${CONNECTION_METADATA} FROM collaboration_connections connection
    JOIN webapp_users owner ON owner.id = connection.local_user_id AND owner.disabled_at IS NULL
    WHERE connection.local_user_id = $1 ORDER BY connection.created_at, connection.id
  `, [localUserId]);
  return rows.map(decodeConnection);
}

export async function listActiveCollaborationConnectionsInternal(): Promise<{
  localUserId: string;
  connection: CollaborationConnection;
}[]> {
  const rows = await getSqlConnection().all(`
    SELECT ${CONNECTION_METADATA} FROM collaboration_connections connection
    JOIN webapp_users owner ON owner.id = connection.local_user_id AND owner.disabled_at IS NULL
    WHERE connection.status = 'active' ORDER BY connection.id
  `);
  return rows.map((value) => ({
    localUserId: parseCollaborationRecord(ConnectionRowSchema, value).local_user_id,
    connection: decodeConnection(value),
  }));
}

export async function activateCollaborationConnection(
  localUserId: string,
  connectionId: string,
  guestId: string,
  expectedRevision: string,
): Promise<CollaborationConnection> {
  return getSqlConnection().transaction(async (db) => {
    const connection = await requireCollaborationConnection(localUserId, connectionId, db);
    activateCollaborationPairing(connection, guestId, expectedRevision);
    await db.run(`
      UPDATE collaboration_connections SET status = 'active', guest_id = $1
      WHERE id = $2 AND local_user_id = $3
    `, [guestId, connectionId, localUserId]);
    return requireCollaborationConnection(localUserId, connectionId, db);
  });
}

export async function getCollaborationConnectionPrivateKeyInternal(
  localUserId: string,
  connectionId: string,
  now: string,
): Promise<string> {
  return getSqlConnection().transaction(async (db) => {
    const connection = await requireCollaborationConnection(localUserId, connectionId, db);
    if (connection.status === "revoked"
      || (connection.status === "pending" && connection.pendingExpiresAt <= now)) {
      throw new DomainError("collaboration_connection_inactive", "The connection identity is no longer available.");
    }
    const value = await db.get(`
      SELECT private_key FROM collaboration_connections WHERE id = $1 AND local_user_id = $2
    `, [connectionId, localUserId]);
    return parseCollaborationRecord(z.object({ private_key: z.string().min(1) }), value).private_key;
  });
}

export async function updateCollaborationConnectionPeerIdentities(
  localUserId: string,
  connectionId: string,
  expectedRevision: string,
  update: {
    controller?: { publicKey: string; fingerprint: string };
    relayFingerprint?: string;
  },
): Promise<CollaborationConnection> {
  return getSqlConnection().transaction(async (db) => {
    const connection = await requireCollaborationConnection(localUserId, connectionId, db);
    assertCollaborationPairingRevision(connection, expectedRevision);
    const nextControllerPublicKey = update.controller?.publicKey ?? connection.controller.publicKey;
    const nextControllerFingerprint = update.controller?.fingerprint ?? connection.controller.fingerprint;
    const nextRelayFingerprint = connection.controllerUrl === undefined
      ? (update.relayFingerprint ?? connection.relayFingerprint)
      : null;
    await db.run(`
      UPDATE collaboration_connections
      SET controller_public_key = $1,
          controller_fingerprint = $2,
          relay_fingerprint = $3
      WHERE id = $4 AND local_user_id = $5
    `, [nextControllerPublicKey, nextControllerFingerprint, nextRelayFingerprint, connectionId, localUserId]);
    return requireCollaborationConnection(localUserId, connectionId, db);
  });
}

export async function migrateCollaborationConnectionIdentity(
  localUserId: string,
  connectionId: string,
  expectedRevision: string,
  next: { publicKey: string; fingerprint: string; privateKey: string },
): Promise<CollaborationConnection> {
  return getSqlConnection().transaction(async (db) => {
    const connection = await requireCollaborationConnection(localUserId, connectionId, db);
    assertCollaborationPairingRevision(connection, expectedRevision);
    await db.run(`
      UPDATE collaboration_connections
      SET public_key = $1,
          fingerprint = $2,
          private_key = $3
      WHERE id = $4 AND local_user_id = $5
    `, [next.publicKey, next.fingerprint, next.privateKey, connectionId, localUserId]);
    return requireCollaborationConnection(localUserId, connectionId, db);
  });
}

export async function revokeCollaborationConnection(localUserId: string, connectionId: string, expectedRevision: string): Promise<void> {
  await getSqlConnection().transaction(async (db) => {
    assertCollaborationPairingRevision(await requireCollaborationConnection(localUserId, connectionId, db), expectedRevision);
    await db.run(`
      UPDATE collaboration_connections SET status = 'revoked', private_key = NULL
      WHERE id = $1 AND local_user_id = $2
    `, [connectionId, localUserId]);
  });
}

export async function deleteCollaborationConnection(localUserId: string, connectionId: string, expectedRevision: string): Promise<void> {
  await getSqlConnection().transaction(async (db) => {
    assertCollaborationPairingRevision(await requireCollaborationConnection(localUserId, connectionId, db), expectedRevision);
    await db.run("DELETE FROM collaboration_connections WHERE id = $1 AND local_user_id = $2", [connectionId, localUserId]);
  });
}
