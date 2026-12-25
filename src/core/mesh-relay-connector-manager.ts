/**
 * Server adapter for the shared relay lifecycle and authoritative inbound serving.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type { MeshRelayPeerRoute } from "@/shared/mesh";
import type { MeshRelayAuthOkFrame, MeshRelayPeerIdentity } from "@/shared/mesh-relay";
import {
  MeshRelayConnectorManager as PortableRelayManager,
  type MeshRelayConnectionRequest as PortableConnectionRequest,
  type MeshRelayConnectorManagerOptions as PortableManagerOptions,
} from "../client-sdk/collaboration/relay-manager";
import {
  createMeshNodeRelayConnector,
} from "./mesh-relay-node-connector";
import { createMeshRelayInboundHandler, type MeshRelayInboundOptions } from "./mesh-relay-inbound";
import { setMeshRelayTransport } from "./mesh-peer-transport";
import { createMeshRelayPeerTransport } from "./mesh-relay-transport";

const log = createLogger("core:mesh-relay-connector-manager");

export function createRelayLifecycleRunner() {
  let tail = Promise.resolve();
  return async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = tail;
    const { promise, resolve } = Promise.withResolvers<void>();
    tail = promise;
    await previous;
    try {
      return await operation();
    } finally {
      resolve();
    }
  };
}

export interface MeshRelayConnectionRequest extends Omit<PortableConnectionRequest, "inbound" | "onStopped"> {
  dispatch(request: Request): Promise<Response | undefined>;
  openWorkspaceClientSocket?: MeshRelayInboundOptions["openWorkspaceClientSocket"];
}

export interface MeshRelayConnectorManagerOptions extends PortableManagerOptions {
  manageTransport?: boolean;
}

export class MeshRelayConnectorManager {
  private readonly lifecycle: PortableRelayManager;

  constructor(private readonly options: MeshRelayConnectorManagerOptions = {}) {
    this.lifecycle = new PortableRelayManager({
      ...options,
      logger: options.logger ?? log,
      createConnector: options.createConnector ?? createMeshNodeRelayConnector,
    });
  }

  get status() { return this.lifecycle.status; }
  get activeConfig() { return this.lifecycle.activeConfig; }

  start(request: MeshRelayConnectionRequest): void {
    this.lifecycle.start({
      config: request.config,
      onAuthenticated: request.onAuthenticated,
      onStatusChange: request.onStatusChange,
      shouldMaintain: request.shouldMaintain,
      refreshProtocol: request.refreshProtocol,
      inbound: createMeshRelayInboundHandler({
        role: request.config.role,
        dispatch: request.dispatch,
        openWorkspaceClientSocket: request.openWorkspaceClientSocket,
      }),
      onStopped: () => {
        if (this.options.manageTransport !== false) setMeshRelayTransport(null);
      },
    });
    if (this.options.manageTransport !== false) {
      setMeshRelayTransport(createMeshRelayPeerTransport((route) => this.resolveConnector(route)));
    }
  }

  async stop(): Promise<void> {
    if (this.options.manageTransport !== false) setMeshRelayTransport(null);
    await this.lifecycle.stop();
  }

  async waitUntilConnected(timeoutMs?: number): Promise<MeshRelayAuthOkFrame> {
    return await this.lifecycle.waitUntilConnected(timeoutMs);
  }

  async replaceAuthorization(workers: MeshRelayPeerIdentity[], clients?: MeshRelayPeerIdentity[]): Promise<number> {
    return await this.lifecycle.replaceAuthorization(workers, clients);
  }

  closeCurrentConnection(code?: number, reason?: string): void {
    this.lifecycle.closeCurrentConnection(code, reason);
  }

  resolveConnector(route: MeshRelayPeerRoute) {
    return this.lifecycle.resolveConnector(route);
  }
}
