import type { Chat, HarnessAdapter, SubscriptionLimitsSnapshot, Workspace } from "@/shared";
import { executionHostBindingsEqual } from "@/shared/execution-host";
import {
  isEffectivelyPrivate,
  shouldObscurePrivateItem,
} from "../../lib/private-items";

export interface WorkspaceSubscriptionUsage {
  limits: SubscriptionLimitsSnapshot;
  stale: boolean;
}

function finiteTimeOrNegInf(iso: string | undefined): number {
  if (!iso) return -Infinity;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

export function selectWorkspaceSubscriptionUsage(
  workspace: Workspace,
  chats: readonly Chat[],
  showPrivateItems: boolean,
  standaloneLimits?: SubscriptionLimitsSnapshot | null,
  adapter?: HarnessAdapter,
): WorkspaceSubscriptionUsage | null {
  if (shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems)) {
    return null;
  }

  const targetAdapter = adapter ?? workspace.serverSettings.agent.adapter;

  let best: {
    limits: SubscriptionLimitsSnapshot;
    stale: boolean;
    limitsObservedMs: number;
    usageObservedMs: number;
    chatUpdatedMs: number;
  } | null = null;

  for (const chat of chats) {
    if (chat.config.workspaceId !== workspace.id) continue;
    if (shouldObscurePrivateItem(isEffectivelyPrivate(chat.config, [workspace]), showPrivateItems)) {
      continue;
    }

    const usage = chat.state.usage;
    const limits = usage?.subscriptionLimits;
    if (!usage || !limits || limits.items.length === 0) continue;

    const binding = chat.state.session?.binding;
    if (!binding || binding.adapter !== targetAdapter) continue;
    if (!binding.executionHost || !executionHostBindingsEqual(binding.executionHost, workspace.executionHostBinding)) {
      continue;
    }

    const limitsObservedMs = Date.parse(limits.observedAt);
    if (!Number.isFinite(limitsObservedMs)) continue;

    const stale = usage.status === "stale";
    const usageObservedMs = finiteTimeOrNegInf(usage.observedAt);
    const chatUpdatedMs = finiteTimeOrNegInf(chat.config.updatedAt);

    if (
      !best
      || limitsObservedMs > best.limitsObservedMs
      || (limitsObservedMs === best.limitsObservedMs && !stale && best.stale)
      || (limitsObservedMs === best.limitsObservedMs
        && stale === best.stale
        && usageObservedMs > best.usageObservedMs)
      || (limitsObservedMs === best.limitsObservedMs
        && stale === best.stale
        && usageObservedMs === best.usageObservedMs
        && chatUpdatedMs > best.chatUpdatedMs)
    ) {
      best = {
        limits,
        stale,
        limitsObservedMs,
        usageObservedMs,
        chatUpdatedMs,
      };
    }
  }

  if (standaloneLimits && standaloneLimits.items.length > 0) {
    const standaloneObservedMs = Date.parse(standaloneLimits.observedAt);
    if (
      Number.isFinite(standaloneObservedMs)
      && (
        !best
        || standaloneObservedMs > best.limitsObservedMs
        || (standaloneObservedMs === best.limitsObservedMs && best.stale)
      )
    ) {
      return { limits: standaloneLimits, stale: false };
    }
  }

  return best ? { limits: best.limits, stale: best.stale } : null;
}
