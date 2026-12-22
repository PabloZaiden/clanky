/**
 * Resolves workspace and participant authority for private realtime publications.
 */
import type { RealtimePublication } from "@/platform/contracts";
import type { CollaborationGuestGrant } from "@/shared/collaboration";
import { WORKSPACE_REALTIME_RESOURCE_KINDS } from "@/shared/realtime";
import { findResourceWorkspace } from "../persistence/workspace-resource-index";
import { collaborationService } from "./collaboration-service";
import { isReadRecord } from "../client-sdk/collaboration/resource-read";

export async function findGuestResourceWorkspace(
  guest: CollaborationGuestGrant,
  resource: string,
  id: string,
): Promise<string | undefined> {
  const workspaceId = await findResourceWorkspace({ resource, id, ownerUserId: guest.ownerUserId });
  return workspaceId && guest.workspaceIds.includes(workspaceId) ? workspaceId : undefined;
}

export async function resolveWorkspaceEventAuthority(
  guest: CollaborationGuestGrant,
  publication: RealtimePublication<unknown>,
): Promise<string | undefined> {
  if (publication.target.userId !== guest.ownerUserId || !isReadRecord(publication.event)) return undefined;
  const { target, event } = publication;
  let resource = target.resource ? WORKSPACE_REALTIME_RESOURCE_KINDS[target.resource] : undefined;
  let id = target.id;
  if (publication.kind === "content") {
    const type = event["type"];
    if (typeof type !== "string") return undefined;
    if (type === "subagent.transcript") {
      resource = "subagent";
      id = target["subagentId"];
    } else if (type.startsWith("chat.")) {
      resource = "chat";
      id = target["chatId"];
    } else if (type.startsWith("automation.run.")) {
      resource = "automation-run";
      id = target["automationRunId"];
    } else return undefined;
  } else if (publication.kind !== "state") return undefined;
  if (!resource || (publication.kind === "content" && !id)) return undefined;
  const workspaceId = target["workspaceId"]
    ?? (id ? await findGuestResourceWorkspace(guest, resource, id) : undefined)
    ?? (resource === "subagent" && target["chatId"]
      ? await findGuestResourceWorkspace(guest, "chat", target["chatId"]) : undefined)
    ?? (resource === "automation-run" && target.scope
      ? await findGuestResourceWorkspace(guest, "automation", target.scope) : undefined)
    ?? (resource === "preview" && target.scope && guest.workspaceIds.includes(target.scope)
      ? target.scope : undefined);
  if (!workspaceId || !guest.workspaceIds.includes(workspaceId)) return undefined;
  if (resource === "terminal" || resource === "preview") {
    if (!id) return undefined;
    const membershipId = target["membershipId"]
      ?? (await collaborationService.getInteractiveResourceInternal({
        kind: resource === "terminal" ? "terminal" : "preview", id, workspaceId,
      }))?.membershipId;
    if (membershipId !== guest.id) return undefined;
  }
  return workspaceId;
}
