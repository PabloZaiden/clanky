/**
 * Headless webapp server adapter for the transport-only Mesh relay.
 */

import type {
  Server,
  ServerWebSocket,
  WebSocketHandler,
} from "bun";
import {
  createLogger,
  createWebAppServer,
  defineRoutes,
  notFound,
  type WebAppServer,
  type WebAppWebSocketData,
} from "@pablozaiden/webapp/server";
import { readRuntimeConfig, webAppConfigPath, type RuntimeConfig } from "@/platform/server/runtime-config";
import {
  MESH_RELAY_CONTROL_PATH,
  MESH_RELAY_DESCRIPTOR_PATH,
  MESH_RELAY_STREAM_PATH,
  MESH_RELAY_WORKSPACE_CLIENT_VERSION,
  type MeshRelayWellKnownDescriptor,
} from "@/shared/mesh-relay";
import {
  MESH_PROTOCOL_VERSION,
  MESH_PROTOCOL_VERSION_HEADER,
  MESH_PROTOCOL_VERSIONS_HEADER,
  MESH_SUPPORTED_PROTOCOL_VERSIONS,
  negotiateMeshProtocolVersion,
  parseMeshProtocolVersionsHeader,
  serializeMeshProtocolVersions,
  meshProtocolProjection,
  type MeshProtocolVersion,
} from "@/shared/mesh-protocol";
import { CLANKY_VERSION } from "../version";
import { isSecureMeshRequest } from "./mesh-transport-security";
import {
  MeshRelayBroker,
  RELAY_MAX_DATA_FRAME_BYTES,
  type MeshRelaySocket,
} from "./mesh-relay-broker";
import {
  ensureMeshRelayIdentity,
  ensureRelayControllerTrust,
  type MeshRelaySigningIdentity,
} from "./mesh-relay-identity";
import { MeshRelayStore } from "./mesh-relay-store";

const log = createLogger("core:mesh-relay-server");
const RELAY_WEBSOCKET_HANDLER = "meshRelay";

export interface MeshRelayWebSocketData extends WebAppWebSocketData {
  webappSocketHandler: typeof RELAY_WEBSOCKET_HANDLER;
  relaySocketKind: "control" | "data";
  relayControlConnectionId?: string;
  relayDataReservationId?: string;
  relayProtocolVersion?: MeshProtocolVersion;
}

export interface CreateRelayServerOptions {
  dataDir?: string;
  controllerFingerprint?: string;
  runtimeConfig?: RuntimeConfig;
  version?: string;
}

export interface RelayServer {
  app: WebAppServer;
  broker: MeshRelayBroker;
  identity: MeshRelaySigningIdentity;
  store: MeshRelayStore;
  descriptor: MeshRelayWellKnownDescriptor;
  start(): Promise<Server<WebAppWebSocketData>>;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

export interface StartedRelayServer extends RelayServer {
  server: Server<WebAppWebSocketData>;
}

function resolveRelayRuntimeConfig(
  options: CreateRelayServerOptions,
): RuntimeConfig {
  const base = options.runtimeConfig ?? readRuntimeConfig({
    appName: "Clanky Relay",
    envPrefix: "CLANKY",
    appDirectoryName: ".clanky",
    readRelayConfiguration: true,
  });
  if (
    base.appName !== "Clanky Relay"
    || base.envPrefix !== "CLANKY"
  ) {
    throw new Error(
      "Relay runtimeConfig must use appName \"Clanky Relay\" and envPrefix \"CLANKY\".",
    );
  }
  if (!options.dataDir || options.dataDir === base.dataDir) {
    return base;
  }
  return {
    ...base,
    dataDir: options.dataDir,
    configPath: webAppConfigPath(options.dataDir),
  };
}

function isWebSocketUpgrade(req: Request): boolean {
  return req.headers.get("upgrade")?.toLowerCase() === "websocket";
}

function hasNoQuery(url: URL): boolean {
  return url.search.length === 0;
}

export function readMeshRelayControlVersion(url: URL): MeshProtocolVersion | undefined {
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== "protocolVersion") return undefined;
  return MESH_SUPPORTED_PROTOCOL_VERSIONS.find((version) => String(version) === url.searchParams.get("protocolVersion"));
}

export function hasValidStreamQuery(url: URL): boolean {
  const keys = [...url.searchParams.keys()];
  return keys.length === 2
    && keys.includes("ticket")
    && keys.includes("credential")
    && url.searchParams.getAll("ticket").length === 1
    && url.searchParams.getAll("credential").length === 1
    && Boolean(url.searchParams.get("ticket"))
    && Boolean(url.searchParams.get("credential"));
}

function relayRequestFilter(req: Request): boolean {
  const url = new URL(req.url);
  if (req.method !== "GET") {
    return false;
  }
  if (
    url.pathname === "/api/health"
    || url.pathname === MESH_RELAY_DESCRIPTOR_PATH
  ) {
    return hasNoQuery(url);
  }
  if (url.pathname === MESH_RELAY_CONTROL_PATH) {
    return readMeshRelayControlVersion(url) !== undefined && isWebSocketUpgrade(req);
  }
  if (url.pathname === MESH_RELAY_STREAM_PATH) {
    return isWebSocketUpgrade(req) && hasValidStreamQuery(url);
  }
  return false;
}

function relaySocket(
  socket: ServerWebSocket<MeshRelayWebSocketData>,
): MeshRelaySocket {
  return {
    send(data): number {
      return socket.send(data);
    },
    close(code, reason): void {
      socket.close(code, reason);
    },
    getBufferedAmount(): number {
      return socket.getBufferedAmount();
    },
  };
}

function upgradeServer(
  server: Server<unknown> | undefined,
): Server<MeshRelayWebSocketData> | undefined {
  return server as Server<MeshRelayWebSocketData> | undefined;
}

export function createRelayWebSocketHandler(
  broker: MeshRelayBroker,
): Partial<WebSocketHandler<WebAppWebSocketData>> {
  return {
    maxPayloadLength: RELAY_MAX_DATA_FRAME_BYTES,
    idleTimeout: 60,
    open(rawSocket): void {
      const socket = rawSocket as ServerWebSocket<MeshRelayWebSocketData>;
      if (socket.data.relaySocketKind === "control") {
        try {
          socket.data.relayControlConnectionId = broker.openControl(
            relaySocket(socket),
            socket.data.relayProtocolVersion,
          );
        } catch (error) {
          log.warn("Relay control connection could not be opened", {
            error: String(error),
          });
          socket.close(1013, "Relay connection unavailable");
        }
        return;
      }
      const reservationId = socket.data.relayDataReservationId;
      if (!reservationId) {
        socket.close(4401, "Relay stream reservation is missing");
        return;
      }
      broker.attachDataSocket(reservationId, relaySocket(socket));
    },
    message(rawSocket, message): void {
      const socket = rawSocket as ServerWebSocket<MeshRelayWebSocketData>;
      if (socket.data.relaySocketKind === "control") {
        const connectionId = socket.data.relayControlConnectionId;
        if (!connectionId) {
          socket.close(4401, "Relay control connection is not initialized");
          return;
        }
        broker.handleControlMessage(connectionId, message);
        return;
      }
      const reservationId = socket.data.relayDataReservationId;
      if (!reservationId) {
        socket.close(4401, "Relay stream reservation is missing");
        return;
      }
      broker.handleDataMessage(reservationId, message);
    },
    close(rawSocket, code, _reason): void {
      const socket = rawSocket as ServerWebSocket<MeshRelayWebSocketData>;
      if (socket.data.relaySocketKind === "control") {
        const connectionId = socket.data.relayControlConnectionId;
        if (connectionId) {
          broker.handleControlClose(connectionId, code);
        }
        return;
      }
      const reservationId = socket.data.relayDataReservationId;
      if (reservationId) {
        broker.closeData(
          reservationId,
          code,
          code === 1000
            ? "Relay stream closed normally"
            : "Relay stream disconnected",
        );
      }
    },
  };
}

export async function createRelayServer(
  options: CreateRelayServerOptions = {},
): Promise<RelayServer> {
  const runtimeConfig = resolveRelayRuntimeConfig(options);
  const databaseUrl = process.env["CLANKY_DATABASE_URL"];
  const controllerTrust = await ensureRelayControllerTrust(
    runtimeConfig.dataDir,
    databaseUrl,
    options.controllerFingerprint
      ?? process.env["CLANKY_RELAY_CONTROLLER_FINGERPRINT"],
  );
  const identity = await ensureMeshRelayIdentity(
    runtimeConfig.dataDir,
    databaseUrl,
    process.env["CLANKY_RELAY_IDENTITY_BOOTSTRAP"],
  );
  const store = new MeshRelayStore();
  const broker = new MeshRelayBroker({
    identity,
    store,
    controllerFingerprint: controllerTrust.get().controllerFingerprint,
    controllerTrust,
  });
  const descriptor = (
    request?: Request,
  ): MeshRelayWellKnownDescriptor => {
    const controllerProtocolVersion = broker.getControllerProtocolVersion();
    const negotiatedProtocolVersion = negotiateMeshProtocolVersion(
      [...MESH_SUPPORTED_PROTOCOL_VERSIONS],
      parseMeshProtocolVersionsHeader(
        request?.headers.get(MESH_PROTOCOL_VERSIONS_HEADER) ?? null,
      ),
    );
    const effectiveProtocol = negotiatedProtocolVersion ?? MESH_PROTOCOL_VERSION;
    const useLegacy = effectiveProtocol < 9 && Boolean(identity.legacy?.sign);
    const trust = controllerTrust.get();
    const publicKey = useLegacy ? identity.legacy!.publicKey : identity.publicKey;
    const fingerprint = useLegacy ? identity.legacy!.fingerprint : identity.fingerprint;
    const controllerFingerprint = useLegacy
      ? trust.bootstrapControllerFingerprint
      : trust.controllerFingerprint;
    return {
      role: "relay",
      ...meshProtocolProjection(effectiveProtocol),
      publicKey,
      fingerprint,
      controllerFingerprint,
      controllerNodeId: store.getController()?.nodeId ?? trust.controllerNodeId,
      ...(controllerProtocolVersion ? {
        controllerSupportedProtocolVersions: broker.getControllerSupportedProtocolVersions(),
      } : {}),
      binaryVersion: CLANKY_VERSION,
      negotiatedProtocolVersion,
      workspaceClientVersion: MESH_RELAY_WORKSPACE_CLIENT_VERSION,
      ...(effectiveProtocol >= 9 && identity.legacy
        ? { signingKeyMigration: identity.legacy.proof }
        : {}),
      ...(effectiveProtocol >= 9 && trust.migrationProof
        ? { controllerSigningKeyMigration: trust.migrationProof }
        : {}),
    };
  };
  const routes = defineRoutes({
    [MESH_RELAY_DESCRIPTOR_PATH]: {
      auth: "public",
      sameOrigin: "never",
      description: "Describe this Clanky Mesh relay and its public identity.",
      tags: ["mesh", "relay", "discovery"],
      GET(req): Response {
        if (!isSecureMeshRequest(req, runtimeConfig)) {
          return new Response("Mesh requires HTTPS", { status: 406 });
        }
        const protocol = negotiateMeshProtocolVersion(
          [...MESH_SUPPORTED_PROTOCOL_VERSIONS],
          parseMeshProtocolVersionsHeader(
            req.headers.get(MESH_PROTOCOL_VERSIONS_HEADER),
          ),
        );
        return Response.json(descriptor(req), {
          headers: {
            [MESH_PROTOCOL_VERSIONS_HEADER]: serializeMeshProtocolVersions(),
            ["x-clanky-binary-version"]: CLANKY_VERSION,
            [MESH_PROTOCOL_VERSION_HEADER]: String(
            protocol ?? MESH_PROTOCOL_VERSION,
            ),
          },
        });
      },
    },
    [MESH_RELAY_CONTROL_PATH]: {
      auth: "public",
      sameOrigin: "never",
      description: "Open an authenticated Mesh relay control connection.",
      tags: ["mesh", "relay"],
      GET(req, ctx): Response | undefined {
        if (!isWebSocketUpgrade(req)) {
          return new Response("WebSocket upgrade required", { status: 426 });
        }
        const server = upgradeServer(ctx.server);
        if (!server) {
          return new Response("Relay server unavailable", { status: 503 });
        }
        const protocolVersion = readMeshRelayControlVersion(new URL(req.url));
        if (!protocolVersion) return new Response("Unsupported Mesh generation", { status: 406 });
        if (!isSecureMeshRequest(req, runtimeConfig)) {
          return new Response("Mesh requires WSS", { status: 406 });
        }
        const upgraded = server.upgrade(req, {
          data: {
            webappSocketHandler: RELAY_WEBSOCKET_HANDLER,
            relaySocketKind: "control",
            relayProtocolVersion: protocolVersion,
          },
        });
        return upgraded
          ? undefined
          : new Response("WebSocket upgrade failed", { status: 503 });
      },
    },
    [MESH_RELAY_STREAM_PATH]: {
      auth: "public",
      sameOrigin: "never",
      description: "Attach one side of a ticketed Mesh relay stream.",
      tags: ["mesh", "relay"],
      GET(req, ctx): Response | undefined {
        if (!isWebSocketUpgrade(req)) {
          return new Response("WebSocket upgrade required", { status: 426 });
        }
        const url = new URL(req.url);
        const ticket = url.searchParams.get("ticket");
        const credential = url.searchParams.get("credential");
        if (!ticket || !credential || !hasValidStreamQuery(url)) {
          return new Response("Invalid relay stream ticket", { status: 401 });
        }
        const reservation = broker.reserveDataSocket(ticket, credential);
        if (!reservation) {
          return new Response("Invalid or expired relay stream ticket", {
            status: 401,
          });
        }
        if (!isSecureMeshRequest(req, runtimeConfig)) {
          broker.closeData(reservation.reservationId, 1008, "Mesh requires WSS");
          return new Response("Mesh requires WSS", { status: 403 });
        }
        const server = upgradeServer(ctx.server);
        if (!server) {
          broker.closeData(
            reservation.reservationId,
            1011,
            "Relay server unavailable",
          );
          return new Response("Relay server unavailable", { status: 503 });
        }
        const upgraded = server.upgrade(req, {
          data: {
            webappSocketHandler: RELAY_WEBSOCKET_HANDLER,
            relaySocketKind: "data",
            relayDataReservationId: reservation.reservationId,
          },
        });
        if (upgraded) {
          return undefined;
        }
        broker.closeData(
          reservation.reservationId,
          1011,
          "WebSocket upgrade failed",
        );
        return new Response("WebSocket upgrade failed", { status: 503 });
      },
    },
  });
  let app: WebAppServer;
  try {
    app = createWebAppServer({
      appName: "Clanky Relay",
      envPrefix: "CLANKY",
      appDirectoryName: ".clanky",
      runtimeConfig,
      server: {
        websocket: { backpressureLimit: 0, closeOnBackpressureLimit: false },
      },
      web: false,
      version: options.version ?? CLANKY_VERSION,
      request: (req) => {
        if (!relayRequestFilter(req)) return notFound();
        const url = new URL(req.url);
        if (url.pathname === "/api/health") {
          return Response.json({
            ok: true,
            version: options.version ?? CLANKY_VERSION,
            cryptoMigration: broker.getMigrationStatus(),
          });
        }
        return undefined;
      },
      routes,
      websockets: {
        [RELAY_WEBSOCKET_HANDLER]: createRelayWebSocketHandler(broker),
      },
      lifecycle: {
        beforeStop(): void {
          broker.stop();
        },
      },
    });
  } catch (error) {
    broker.stop();
    throw error;
  }
  let disposed = false;
  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    broker.stop();
  };
  const relayServer: RelayServer = {
    app,
    broker,
    identity,
    store,
    get descriptor() {
      return descriptor();
    },
    start: async () => {
      try {
        return await app.start();
      } catch (error) {
        dispose();
        throw error;
      }
    },
    stop: async (closeActiveConnections = true) => {
      try {
        await app.stop(closeActiveConnections);
      } finally {
        dispose();
      }
    },
  };
  return relayServer;
}

export async function startRelayServer(
  options: CreateRelayServerOptions = {},
): Promise<StartedRelayServer> {
  const relay = await createRelayServer(options);
  const server = await relay.start();
  return {
    ...relay,
    get descriptor() {
      return relay.descriptor;
    },
    server,
  };
}
