import { requireResourceOwnerUserId } from "@/context/user-context";
import type { RouteContext } from "@/platform/server";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";

export function publishWorkspaceChanged(ctx: RouteContext, workspaceId: string): void {
  ctx.realtime.publishEntityChanged(CLANKY_REALTIME_RESOURCES.workspaces, workspaceId, {
    target: { userId: requireResourceOwnerUserId(workspaceId) },
  });
}
