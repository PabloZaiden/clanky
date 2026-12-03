/**
 * Inbound Mesh relay stream handling.
 *
 * Offers arrive on the control connection; this module dials the receiving
 * side of the ticketed stream and serves it either as an in-process HTTP
 * exchange or as an authorized Mesh gateway socket. Routes and methods are
 * re-validated locally even though the relay broker already allowlists them.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type {
  MeshRelayPeerRole,
  MeshRelayStreamOfferFrame,
} from "@/shared/mesh-relay";
import { MESH_RELAY_CLIENT_SOCKET_PATH } from "@/shared/mesh-relay";
import { isSupportedMeshProtocolVersion } from "@/shared/mesh-protocol";
import {
  closeMeshInboundSocket,
  openMeshInboundSocket,
  type MeshInboundSocket,
  type MeshInboundSocketAttachment,
} from "./mesh-inbound-socket";
import type {
  MeshRelayInboundHandler,
  MeshRelayOfferContext,
} from "./mesh-relay-connector";
import type { MeshRelayDataStream } from "./mesh-relay-data-stream";
import { MeshRelayStreamError } from "./mesh-relay-errors";
import { serveMeshRelayHttpStream } from "./mesh-relay-http";
import {
  isMeshRelayRouteAllowed,
  meshRelayInitiatorRole,
} from "./mesh-relay-policy";

const log = createLogger("core:mesh-relay-inbound");

export interface MeshRelayInboundOptions {
  /** Role of this node, used to derive which initiator role is expected. */
  role: MeshRelayPeerRole;
  /** In-process HTTP dispatcher, normally `WebAppServer.handleRequest`. */
  dispatch(request: Request): Promise<Response | undefined>;
  openWorkspaceClientSocket?(input: {
    headers: Record<string, string>;
    initiatorNodeId: string;
    secureTransport: boolean;
    socket: MeshInboundSocket;
    signal: AbortSignal;
  }): Promise<MeshInboundSocketAttachment>;
}

export async function serveSocketStream(
  stream: MeshRelayDataStream,
  offer: Pick<MeshRelayStreamOfferFrame, "path" | "headers" | "initiatorNodeId">,
  secureTransport: boolean,
  openWorkspaceClientSocket: MeshRelayInboundOptions["openWorkspaceClientSocket"],
): Promise<void> {
  const socket: MeshInboundSocket = {
    send: (data) => stream.send(data),
    close: (code, reason) => stream.close(code, reason),
  };
  const openingController = new AbortController();
  void stream.waitUntilClosed().then((item) => {
    openingController.abort(new MeshRelayStreamError(
      "mesh_relay_socket_open_aborted",
      item.reason || "The peer closed while the Mesh socket was starting.",
    ));
  });
  let attachment;
  try {
    const pathname = new URL(offer.path, "https://mesh.invalid").pathname;
    if (pathname === MESH_RELAY_CLIENT_SOCKET_PATH) {
      if (!secureTransport || !openWorkspaceClientSocket) {
        throw new MeshRelayStreamError(
          "mesh_workspace_client_unavailable",
          "Workspace client sockets are not available on this connection.",
          { status: 403 },
        );
      }
      attachment = await openWorkspaceClientSocket({
        headers: offer.headers,
        initiatorNodeId: offer.initiatorNodeId,
        secureTransport,
        socket,
        signal: openingController.signal,
      });
    } else {
      attachment = await openMeshInboundSocket(
        offer.path,
        offer.headers,
        socket,
        { signal: openingController.signal, secureTransport, maximumProtocolVersion: stream.protocolVersion },
      );
    }
  } catch (error) {
    stream.close(1011, "The Mesh socket could not be authorized");
    stream.dispose();
    throw error;
  }
  try {
    while (true) {
      const item = await stream.next();
      if (item.kind === "closed") {
        return;
      }
      try {
        await attachment.message(item.kind === "text" ? item.text : item.bytes);
      } catch (error) {
        log.warn("An inbound Mesh relay socket frame was rejected", {
          path: attachment.path,
          error: String(error),
        });
        stream.close(1003, "Invalid Mesh socket frame");
        return;
      }
    }
  } finally {
    await closeMeshInboundSocket(attachment);
    stream.dispose();
  }
}

/**
 * Build the inbound handler a `MeshRelayConnector` uses for `stream.offer`.
 */
export function createMeshRelayInboundHandler(
  options: MeshRelayInboundOptions,
): MeshRelayInboundHandler {
  const initiatorRole = meshRelayInitiatorRole(options.role);
  return {
    async handleOffer(
      offer: MeshRelayStreamOfferFrame,
      context: MeshRelayOfferContext,
    ): Promise<void> {
      const pathname = new URL(
        offer.path.startsWith("/") ? offer.path : `/${offer.path}`,
        "https://mesh.invalid",
      ).pathname;
      const method = offer.method?.toUpperCase();
      const allowed = options.role === "controller"
        ? isMeshRelayRouteAllowed("worker", offer.kind, method, pathname)
          || isMeshRelayRouteAllowed("client", offer.kind, method, pathname)
        : options.role === "worker"
          && isMeshRelayRouteAllowed(initiatorRole, offer.kind, method, pathname);
      if (!allowed) {
        log.error("Refusing a Mesh relay offer for a route that is not allowed", {
          streamId: offer.streamId,
          kind: offer.kind,
          method: method ?? "none",
          path: pathname,
        });
        throw new MeshRelayStreamError(
          "mesh_relay_route_forbidden",
          `The Mesh relay offered a route that is not served here: ${pathname}`,
          { status: 403 },
        );
      }
      const stream = await context.openDataStream();
      const transportProtocolVersion = offer.compatibilityProtocolVersion ?? offer.protocolVersion;
      const secureTransport = new URL(context.relayUrl).protocol === "https:"
        && isSupportedMeshProtocolVersion(transportProtocolVersion);
      if (offer.kind === "socket") {
        await serveSocketStream(
          stream, offer, secureTransport, options.openWorkspaceClientSocket,
        );
        return;
      }
      await serveMeshRelayHttpStream({
        stream,
        method: method!,
        path: offer.path,
        headers: offer.headers,
        initiatorNodeId: offer.initiatorNodeId,
        secureTransport,
        transportProtocolVersion,
        dispatch: options.dispatch,
        reportStatus: context.reportStatus,
      });
    },
  };
}
