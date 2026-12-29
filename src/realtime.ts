/**
 * Server-side realtime contracts shared by Clanky domain event adapters.
 *
 * Core services remain transport-neutral. This module defines the narrow
 * application boundary used to translate owner-aware domain notifications into
 * framework resource events or intentionally retained streaming events.
 */

import type {
  AutomationEvent,
  ChatEvent,
  PreviewEvent,
  ProvisioningEvent,
  TerminalSessionEvent,
  WorkerUpdateEvent,
} from "@/shared";
import {
  CLANKY_REALTIME_RESOURCES, type ClankyRealtimeResource, type ClankyStreamEvent,
  type ClankyRealtimeEvent, type RetainedChatEvent, type TranscriptResourceChange,
} from "@/shared/realtime";
import type {
  MeshStateEvent,
  HarnessStateEvent,
  HomeDispatchEvent,
  WorkspaceMcpStateEvent,
  WorkspaceSecretStateEvent,
} from "./core/event-emitter";
import type { ChatPullRequestChange } from "./core/chat-pull-request-cache";
import { createToolCallSummary, projectTranscriptMessage, serializeExecutionHostRef } from "@/shared";
import type { ControlUiActionEvent } from "@/shared/clanky-control";
import type { LiveVoiceActivityEvent, LiveVoiceSnapshotRequestEvent } from "@/shared/live-voice";
import type { SubagentEvent } from "@/shared/subagent";
import { sanitizeProvisioningEvent } from "./lib/sensitive-data";
import { withLiveToolCallRevision } from "./core/transcript-service";
import type {
  RealtimeBus,
  RealtimeAction,
  RealtimeTarget,
} from "@pablozaiden/webapp/server";

export type ClankyDomainEvent =
  | ChatEvent
  | ChatPullRequestChange
  | AutomationEvent
  | TerminalSessionEvent
  | ProvisioningEvent
  | WorkerUpdateEvent
  | PreviewEvent
  | HarnessStateEvent
  | MeshStateEvent
  | ControlUiActionEvent
  | LiveVoiceActivityEvent
  | LiveVoiceSnapshotRequestEvent
  | SubagentEvent
  | WorkspaceMcpStateEvent
  | WorkspaceSecretStateEvent
  | HomeDispatchEvent;

type ResourceAction = Extract<RealtimeAction, "changed" | "deleted">;

export interface ResourcePublication<TPayload = unknown> {
  resource: ClankyRealtimeResource;
  action: ResourceAction;
  id?: string;
  scope?: string;
  workspaceId?: string;
  membershipId?: string | null;
  payload?: TPayload;
  chatId?: string;
}

export interface RealtimeOwner {
  userId: string;
}

export interface ClankyRealtimePublisher {
  publishResource<TPayload>(
    owner: RealtimeOwner,
    publication: ResourcePublication<TPayload>,
  ): void;
  publishStream(
    owner: RealtimeOwner,
    event: ClankyStreamEvent,
    target: Omit<RealtimeTarget, "userId">,
  ): void;
}

export function createClankyRealtimePublisher(
  realtime: RealtimeBus<ClankyRealtimeEvent>,
): ClankyRealtimePublisher {
  return {
    publishResource<TPayload>(owner: RealtimeOwner, publication: ResourcePublication<TPayload>): void {
      const target: RealtimeTarget = {
        resource: publication.resource,
        userId: owner.userId,
        ...(publication.id ? { id: publication.id } : {}),
        ...(publication.scope ? { scope: publication.scope } : {}),
        ...(publication.workspaceId ? { workspaceId: publication.workspaceId } : {}),
        ...(publication.membershipId !== undefined ? { membershipId: publication.membershipId ?? "owner" } : {}),
        ...(publication.chatId ? { chatId: publication.chatId } : {}),
      };
      const options = {
        ...(publication.scope ? { scope: publication.scope } : {}),
        ...(publication.payload !== undefined ? { payload: publication.payload } : {}),
        target,
      };

      if (publication.action === "deleted") {
        if (!publication.id) {
          throw new Error(`Deleted realtime publication requires an id for ${publication.resource}`);
        }
        realtime.publishDeleted(publication.resource, publication.id, options);
        return;
      }
      if (publication.id) {
        realtime.publishEntityChanged(publication.resource, publication.id, options);
        return;
      }
      realtime.publishChanged(publication.resource, options);
    },
    publishStream(owner, event, target): void {
      realtime.publish(event, {
        kind: event.type === "control.ui_action" ? "action" : "content",
        target: {
          ...target,
          userId: owner.userId,
        },
      });
    },
  };
}

function publishChanged(
  publisher: ClankyRealtimePublisher,
  owner: RealtimeOwner,
  resource: ClankyRealtimeResource,
  id?: string,
  scope?: string,
  payload?: TranscriptResourceChange,
): void {
  publisher.publishResource(owner, {
    resource,
    action: "changed",
    ...(id ? { id } : {}),
    ...(scope ? { scope } : {}),
    ...(payload ? { payload } : {}),
  });
}

function publishDeleted(
  publisher: ClankyRealtimePublisher,
  owner: RealtimeOwner,
  resource: ClankyRealtimeResource,
  id: string,
  scope?: string,
  authority?: { workspaceId?: string; membershipId?: string | null },
): void {
  publisher.publishResource(owner, {
    resource,
    action: "deleted",
    id,
    ...(scope ? { scope } : {}),
    ...authority,
  });
}

function publishChatActivity(
  publisher: ClankyRealtimePublisher,
  owner: RealtimeOwner,
  event: RetainedChatEvent,
): void {
  publisher.publishResource(owner, {
    resource: CLANKY_REALTIME_RESOURCES.chatActivity,
    action: "changed",
    id: event.chatId,
    payload: {
      timestamp: event.timestamp,
      source: event.type === "chat.message" && event.message.role === "user" ? "user" : "stream",
    },
  });
}

function assertNever(value: never): never {
  throw new Error(`Unhandled realtime event: ${String((value as { type?: unknown }).type)}`);
}

export function publishClankyDomainEvent(
  publisher: ClankyRealtimePublisher,
  event: ClankyDomainEvent,
  owner: RealtimeOwner,
): void {
  switch (event.type) {
    case "subagent.changed":
      publisher.publishResource(owner, {
        resource: CLANKY_REALTIME_RESOURCES.subagents,
        action: "changed",
        ...(event.subagentId ? { id: event.subagentId } : {}),
        chatId: event.chatId,
      });
      return;
    case "subagent.transcript":
      publisher.publishStream(owner, {
        ...event,
        event: event.event.type === "transcript.message" ? {
          ...event.event,
          message: projectTranscriptMessage(
            event.event.message,
            `/api/chats/${encodeURIComponent(event.chatId!)}/subagents/${encodeURIComponent(event.subagentId)}`,
          ),
        } : event.event,
      }, { subagentId: event.subagentId, chatId: event.chatId });
      return;
    case "harness.changed": {
      const payload: TranscriptResourceChange = { transcript: "unchanged" };
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.chats, event.context.id, undefined, payload);
      for (const run of event.runs ?? []) {
        publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.automationRuns, run.id, run.automationId, payload);
      }
      return;
    }
    case "mesh.changed":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.mesh);
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.executionHosts);
      return;
    case "chat.deleted":
      publishDeleted(publisher, owner, CLANKY_REALTIME_RESOURCES.chats, event.chatId, undefined, { workspaceId: event.workspaceId });
      if (event.workspaceId) {
        publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.workspaces, event.workspaceId);
      }
      return;
    case "chat.stats.changed":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.stats);
      return;
    case "chat.trash.changed":
      for (const resource of [CLANKY_REALTIME_RESOURCES.trash, CLANKY_REALTIME_RESOURCES.chats]) {
        publisher.publishResource(owner, {
          resource, action: "changed", id: event.chatId, workspaceId: event.workspaceId,
        });
      }
      if (event.workspaceId) {
        publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.workspaces, event.workspaceId);
      }
      return;
    case "chat.message":
      if (event.message.role === "user") {
        publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.chats, event.chatId);
      }
      publishChatActivity(publisher, owner, event);
      publisher.publishStream(owner, {
        ...event,
        message: projectTranscriptMessage(event.message, `/api/chats/${encodeURIComponent(event.chatId)}`),
      }, { chatId: event.chatId });
      return;
    case "chat.message.delta":
    case "chat.log":
    case "chat.log.delta":
      publishChatActivity(publisher, owner, event);
      publisher.publishStream(owner, event, { chatId: event.chatId });
      return;
    case "chat.tool_call":
      publishChatActivity(publisher, owner, event);
      publisher.publishStream(
        owner,
        {
          ...event,
          tool: createToolCallSummary(withLiveToolCallRevision(event.tool)),
        },
        { chatId: event.chatId },
      );
      return;
    case "chat.pull-requests":
      publisher.publishResource(owner, {
        resource: CLANKY_REALTIME_RESOURCES.chatPullRequests, action: "changed", id: event.chatId, chatId: event.chatId,
      });
      return;
    case "chat.created":
    case "chat.status":
    case "chat.updated":
    case "chat.interrupted":
    case "chat.error":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.chats, event.chatId);
      return;
    case "control.ui_action":
      publisher.publishStream(owner, event, {
        ...(event.source.kind === "chat_turn"
          ? { chatId: event.source.chatId, workspaceId: event.source.workspaceId } : {}),
        clientId: event.clientId,
      });
      return;
    case "voice.activity":
    case "voice.snapshot_request":
      publisher.publishStream(owner, event, { clientId: event.clientId });
      return;

    case "automation.sources":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.automations, undefined, event.workspaceId);
      return;
    case "automation.created":
    case "automation.updated":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.automations, event.automationId);
      return;
    case "automation.deleted":
      publishDeleted(publisher, owner, CLANKY_REALTIME_RESOURCES.automations, event.automationId, undefined, { workspaceId: event.workspaceId });
      return;
    case "automation.run.message":
      publisher.publishStream(owner, {
        ...event,
        message: projectTranscriptMessage(event.message, `/api/automation-runs/${encodeURIComponent(event.automationRunId)}`),
      }, { automationId: event.automationId, automationRunId: event.automationRunId });
      return;
    case "automation.run.message.delta":
    case "automation.run.log":
    case "automation.run.log.delta":
      publisher.publishStream(owner, event, {
        automationId: event.automationId,
        automationRunId: event.automationRunId,
      });
      return;
    case "automation.run.tool_call":
      publisher.publishStream(
        owner,
        {
          ...event,
          tool: createToolCallSummary(withLiveToolCallRevision(event.tool)),
        },
        {
          automationId: event.automationId,
          automationRunId: event.automationRunId,
        },
      );
      return;
    case "automation.run.scheduled":
    case "automation.run.started":
    case "automation.run.status":
    case "automation.run.skipped":
    case "automation.run.completed":
    case "automation.run.failed":
    case "automation.run.interrupted":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.automationRuns, event.automationRunId, event.automationId);
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.automations, event.automationId);
      return;
    case "automation.run.deleted":
      publishDeleted(publisher, owner, CLANKY_REALTIME_RESOURCES.automationRuns, event.automationRunId, event.automationId);
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.automations, event.automationId);
      return;
    case "automation.runs.purged":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.automationRuns, undefined, event.automationId);
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.automations, event.automationId);
      return;

    case "terminal_session.created":
    case "terminal_session.updated":
    case "terminal_session.status":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.terminalSessions, event.terminalSessionId);
      return;
    case "terminal_session.deleted":
      publishDeleted(publisher, owner, CLANKY_REALTIME_RESOURCES.terminalSessions, event.terminalSessionId, undefined, {
        workspaceId: event.workspaceId, membershipId: event.membershipId,
      });
      if (event.workspaceId) {
        publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.workspaces, event.workspaceId);
      }
      return;

    case "provisioning.started":
    case "provisioning.completed":
    case "provisioning.failed":
    case "provisioning.cancelled":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.provisioningJobs, event.provisioningJobId);
      return;
    case "provisioning.dismissed":
      publishDeleted(publisher, owner, CLANKY_REALTIME_RESOURCES.provisioningJobs, event.provisioningJobId);
      return;
    case "provisioning.step":
    case "provisioning.updated":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.provisioningJobs, event.provisioningJobId);
      publisher.publishStream(owner, sanitizeProvisioningEvent(event), {
        provisioningJobId: event.provisioningJobId,
      });
      return;
    case "provisioning.output":
      publisher.publishStream(owner, event, {
        provisioningJobId: event.provisioningJobId,
      });
      return;

    case "worker-update.changed":
      publishChanged(
        publisher,
        owner,
        CLANKY_REALTIME_RESOURCES.workerUpdateJobs,
        event.workerUpdateJobId,
      );
      return;
    case "workspace-mcp.changed":
    case "workspace-secret.changed":
      publishChanged(
        publisher,
        owner,
        CLANKY_REALTIME_RESOURCES.workspaces,
        event.workspaceId,
      );
      return;
    case "worker-update.deleted":
      publishDeleted(
        publisher,
        owner,
        CLANKY_REALTIME_RESOURCES.workerUpdateJobs,
        event.workerUpdateJobId,
      );
      return;

    case "preview.created":
    case "preview.closed":
    case "preview.failed": {
      const binding = event.executionHostBinding ?? event.preview?.config.executionHostBinding;
      const scope = event.workspaceId ?? (binding ? serializeExecutionHostRef(binding.host) : undefined);
      if (event.type === "preview.created") {
        publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.previews, event.previewId, scope);
        return;
      }
      publishDeleted(
        publisher,
        owner,
        CLANKY_REALTIME_RESOURCES.previews,
        event.previewId,
        scope,
        { workspaceId: event.workspaceId, membershipId: event.membershipId },
      );
      return;
    }

    case "home-dispatch.changed":
      publishChanged(publisher, owner, CLANKY_REALTIME_RESOURCES.homeDispatches, event.dispatchId);
      return;
    case "home-dispatch.deleted":
      publishDeleted(publisher, owner, CLANKY_REALTIME_RESOURCES.homeDispatches, event.dispatchId);
      return;

    default:
      assertNever(event);
  }
}
