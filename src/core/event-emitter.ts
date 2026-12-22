/**
 * Simple event emitter for Clanky.
 * A minimal pub/sub implementation for internal event handling.
 * No external dependencies - uses native patterns.
 */

import type {
  AutomationEvent,
  ChatEvent,
  PreviewEvent,
  ProvisioningEvent,
  TerminalSessionEvent,
  WorkerUpdateEvent,
} from "@/shared";
import { log } from "@pablozaiden/webapp/server";
import { getExecutionOwnerUserId } from "../context/user-context";
import type { ControlUiActionEvent } from "@/shared/clanky-control";
import type { LiveVoiceActivityEvent, LiveVoiceSnapshotRequestEvent } from "@/shared/live-voice";
import type { SubagentEvent } from "@/shared/subagent";
import type { ServerEvent } from "./backend/backend-state";

export interface EventContext {
  readonly userId?: string;
}

export type MeshStateEvent = {
  type: "mesh.changed";
  reason: "enrollment" | "endpoint" | "health" | "revoked" | "removed" | "identity";
} & (
  | { impact: "inventory" }
  | {
      impact: "cache" | "resources";
      scope: {
        userId: string;
        workerNodeIds: readonly [string, ...string[]];
      };
    }
);

type EventHandler<T> = (event: T, context: EventContext) => void;
type Unsubscribe = () => void;

/**
 * Simple typed event emitter.
 * Provides basic pub/sub functionality for domain events.
 */
export class SimpleEventEmitter<T> {
  private handlers = new Set<EventHandler<T>>();

  /**
   * Subscribe to all events.
   * Returns an unsubscribe function.
   */
  subscribe(handler: EventHandler<T>): Unsubscribe {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /**
   * Emit an event to all subscribers.
   */
  emit(event: T, context: EventContext = { userId: getExecutionOwnerUserId() }): void {
    for (const handler of this.handlers) {
      try {
        handler(event, context);
      } catch (error) {
        // Don't let one handler's error break others
        log.error("Event handler error:", String(error));
      }
    }
  }

  /**
   * Get the number of active subscribers.
   */
  get subscriberCount(): number {
    return this.handlers.size;
  }

  /**
   * Remove all subscribers.
   */
  clear(): void {
    this.handlers.clear();
  }
}

/**
 * Backend connection notifications remain separate from conversation events.
 */
export const serverEventEmitter = new SimpleEventEmitter<ServerEvent>();

/**
 * Global event emitter instance for chat events.
 */
export const chatEventEmitter = new SimpleEventEmitter<ChatEvent>();
export const clientActionEventEmitter = new SimpleEventEmitter<
  ControlUiActionEvent | LiveVoiceActivityEvent | LiveVoiceSnapshotRequestEvent
>();

/**
 * Global event emitter instance for scheduled automation events.
 */
export const automationEventEmitter = new SimpleEventEmitter<AutomationEvent>();

/**
 * Global event emitter instance for terminal session events.
 */
export const terminalSessionEventEmitter = new SimpleEventEmitter<TerminalSessionEvent>();

/**
 * Global event emitter instance for provisioning job events.
 */
export const provisioningEventEmitter = new SimpleEventEmitter<ProvisioningEvent>();

/**
 * Global event emitter for persisted Mesh worker update jobs.
 */
export const workerUpdateEventEmitter = new SimpleEventEmitter<WorkerUpdateEvent>();

/**
 * Global event emitter instance for workspace and direct server preview events.
 */
export const previewEventEmitter = new SimpleEventEmitter<PreviewEvent>();

export const meshStateEventEmitter = new SimpleEventEmitter<MeshStateEvent>();

export interface HarnessStateEvent {
  type: "harness.changed";
  context: { kind: "chat"; id: string };
  runs?: Array<{ id: string; automationId: string }>;
}

export const harnessEventEmitter = new SimpleEventEmitter<HarnessStateEvent>();
export const subagentEventEmitter = new SimpleEventEmitter<SubagentEvent>();
export const resourcePrivacyEventEmitter = new SimpleEventEmitter<{ type: "resource.privacy_changed" }>();

export interface WorkspaceMcpStateEvent {
  type: "workspace-mcp.changed";
  workspaceId: string;
  serverId?: string;
  credentialInvalidated?: boolean;
  timestamp: string;
}

export const workspaceMcpEventEmitter = new SimpleEventEmitter<WorkspaceMcpStateEvent>();

export interface WorkspaceSecretStateEvent {
  type: "workspace-secret.changed";
  workspaceId: string;
  secretId?: string;
  timestamp: string;
}

export const workspaceSecretEventEmitter = new SimpleEventEmitter<WorkspaceSecretStateEvent>();
