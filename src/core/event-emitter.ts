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

export interface EventContext {
  readonly userId?: string;
}

export type MeshStateEvent = {
  type: "mesh.changed";
  connectedWorkerId?: string;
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
}

export const chatEventEmitter = new SimpleEventEmitter<ChatEvent>();
export const clientActionEventEmitter = new SimpleEventEmitter<
  ControlUiActionEvent | LiveVoiceActivityEvent | LiveVoiceSnapshotRequestEvent
>();

export const automationEventEmitter = new SimpleEventEmitter<AutomationEvent>();

export const terminalSessionEventEmitter = new SimpleEventEmitter<TerminalSessionEvent>();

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

export interface HomeDispatchEvent {
  type: "home-dispatch.changed" | "home-dispatch.deleted";
  dispatchId: string;
  timestamp: string;
}

export const homeDispatchEventEmitter = new SimpleEventEmitter<HomeDispatchEvent>();
