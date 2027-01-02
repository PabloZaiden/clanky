import { createLogger } from "@pablozaiden/webapp/server";
import {
  AgentNotificationSchema,
  NotificationWebhookUrlSchema,
  SetAgentNotificationSettingsSchema,
  type AgentNotificationSettings,
  type AgentNotification,
  type AgentNotificationResult,
  type NotificationPayload,
} from "@/contracts/schemas/agent-notifications";
import {
  getNotificationWebhookUrl, getNotificationWebhookGeneration, getNotificationPreferences, getNotificationDeliveryError,
  setNotificationDeliveryError, updateNotificationSettings, getNotificationPayload,
} from "../persistence/preferences";
import { DomainError } from "../domain/domain-error";
import { requireCurrentUserId, requireExecutionOwnerUserId } from "../context/user-context";
import { renderNotificationTemplate, type NotificationEventKind } from "@/shared/agent-notifications";
import { automationEventEmitter } from "./event-emitter";
import { loadChatMetadata } from "../persistence/chats";
import { loadAutomation, loadAutomationRunSummary } from "../persistence/automations";
import { controlRequestPrivate, resourcePrivate } from "./control-request-privacy";
import type { PreparedOperation } from "./clanky-operation-service";
import type { ManagedContextIdentity } from "@/shared/context-api-key";

const log = createLogger("core:agent-notifications");

// External Listen webhook payload field limits.
const LISTEN_MAX_TITLE_LENGTH = 100;
const LISTEN_MAX_SHORT_DESCRIPTION_LENGTH = 500;

type AutomaticNotificationSource =
  | { kind: "Chat" | "Automation run"; id: string; context?: string }
  | { kind: "Agent operation"; operation: PreparedOperation; context: string; origin?: ManagedContextIdentity };

function normalizeSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clipListenText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const trimmed = value.slice(0, maxLength - 3).trimEnd();
  return trimmed.length > 0 ? `${trimmed}...` : value.slice(0, maxLength);
}

function markdownText(value: string): string {
  return value.replace(/[\\`*_{}[\]()<>#!|]/g, "\\$&");
}

class AgentNotificationService {
  private controller?: AbortController;
  private unsubscribe: Array<() => void> = [];
  private readonly pending = new Set<Promise<void>>();
  private changed?: (userId: string) => void;

  async settings(): Promise<AgentNotificationSettings> {
    const webhookUrl = await this.webhookUrl();
    return {
      configured: webhookUrl !== null,
      payload: await getNotificationPayload(),
      ...await getNotificationPreferences(),
      lastDeliveryError: await getNotificationDeliveryError(),
    };
  }

  async getWebhookUrl(): Promise<string | null> {
    return await this.webhookUrl();
  }

  async configure(input: unknown): Promise<AgentNotificationSettings> {
    await updateNotificationSettings(SetAgentNotificationSettingsSchema.parse(input));
    this.changed?.(requireCurrentUserId());
    return this.settings();
  }

  start(changed: (userId: string) => void): void {
    if (this.controller) throw new Error("Notification delivery is already running.");
    this.controller = new AbortController();
    this.changed = changed;
    this.unsubscribe = [
      automationEventEmitter.subscribe((event, context) => {
        if (!context.userId) return;
        if (event.type === "automation.run.failed") this.notify("error", { kind: "Automation run", id: event.automationId }, context.userId);
      }),
    ];
  }

  async stop(): Promise<void> {
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.unsubscribe = [];
    this.controller?.abort();
    await Promise.all(this.pending);
    this.controller = undefined;
    this.changed = undefined;
  }

  // The server lifecycle owns detached delivery; domain mutations never wait for a webhook.
  notify(event: NotificationEventKind, source: AutomaticNotificationSource,
    ownerUserId = requireExecutionOwnerUserId()): void {
    const signal = this.controller?.signal;
    if (!signal || signal.aborted) return;
    const work = this.sendAutomatic(event, source, ownerUserId, signal).catch(() => {
      log.error("Could not record automatic notification delivery failure", { event, ownerUserId });
    }).finally(() => this.pending.delete(work));
    this.pending.add(work);
  }

  private async sourceDetails(source: AutomaticNotificationSource): Promise<{
    kind?: AutomaticNotificationSource["kind"]; name?: string; context?: string;
  }> {
    if (source.kind === "Agent operation") {
      if (await controlRequestPrivate(source.operation)) return {};
      const origin = source.origin;
      if (!origin) return { context: source.context };
      let work: AutomaticNotificationSource;
      if (origin.contextType === "chat") {
        work = { kind: "Chat", id: origin.contextId };
      } else if (origin.contextType === "automation_run") {
        const run = await loadAutomationRunSummary(origin.contextId);
        if (!run) return {};
        work = { kind: "Automation run", id: run.automationId };
      } else {
        return {};
      }
      const details = await this.sourceDetails(work);
      return details.name ? { ...details, context: source.context } : {};
    }
    const resource = source.kind === "Chat" ? "chat" : "automation";
    const work = source.kind === "Chat" ? await loadChatMetadata(source.id)
      : await loadAutomation(source.id);
    if (!work || await resourcePrivate(resource, source.id)) return {};
    return { kind: source.kind, name: work.config.name, context: source.context };
  }

  private async sendAutomatic(event: NotificationEventKind, source: AutomaticNotificationSource, ownerUserId: string,
    signal: AbortSignal): Promise<void> {
    const generation = await getNotificationWebhookGeneration(ownerUserId);
    let failure: string | undefined;
    try {
      const preferences = await getNotificationPreferences(ownerUserId);
      if (!preferences.enabled || !preferences.events[event]) return;
      const url = await this.webhookUrl(ownerUserId);
      if (!url || signal.aborted || generation !== await getNotificationWebhookGeneration(ownerUserId)) return;
      const details = await this.sourceDetails(source);
      const current = await getNotificationPreferences(ownerUserId);
      const payload = await getNotificationPayload(ownerUserId);
      if (!current.enabled || !current.events[event] || signal.aborted
        || generation !== await getNotificationWebhookGeneration(ownerUserId)) return;
      const descriptions: Record<NotificationEventKind, string> = {
        error: "An error occurred.",
        question: "A question needs your answer.",
        secret: "A private secret request needs your attention.",
        approval: "A permission or approval request needs your decision.",
        completed: "Work has finished.",
      };
      const description = descriptions[event];
      const name = details.name ? normalizeSingleLine(details.name) : undefined;
      const label = name ? `${details.kind ?? source.kind}: ${name}` : source.kind;
      const context = details.context ? normalizeSingleLine(details.context) : undefined;
      const result = await this.deliver(url, {
        title: `${label}: ${description}`,
        shortDescription: `${name ? `${label}: ` : ""}${description}${context ? ` ${context}` : ""}`,
        markdownContent: `${markdownText(label)}: ${description}${context ? `\n\n${markdownText(context)}` : ""}\n\nOpen Clanky to view the details.`,
      }, signal, payload);
      if (!result.ok) failure = result.message;
    } catch {
      failure = "Automatic notification delivery could not be confirmed. Inspect the receiving service before sending again; no automatic retry will occur.";
    }
    if (failure) {
      await this.recordFailure(ownerUserId, failure, generation);
    }
  }

  private async recordFailure(ownerUserId: string, message: string, generation: string | null): Promise<void> {
    if (!await setNotificationDeliveryError({ message, timestamp: new Date().toISOString() }, ownerUserId, generation)) {
      log.debug("Ignoring a delivery failure for an outdated webhook configuration", { ownerUserId });
      return;
    }
    log.warn("Automatic notification delivery failed", { ownerUserId });
    this.changed?.(ownerUserId);
  }

  private async webhookUrl(ownerUserId?: string): Promise<string | null> {
    const stored = await getNotificationWebhookUrl(ownerUserId);
    if (stored === null) return null;
    const parsed = NotificationWebhookUrlSchema.safeParse(stored);
    if (!parsed.success) {
      throw new DomainError("notification_configuration_invalid", "The saved notification webhook is invalid. Replace it in Settings.");
    }
    return parsed.data;
  }

  async send(input: unknown, signal: AbortSignal): Promise<AgentNotificationResult> {
    const payload = AgentNotificationSchema.parse(input);
    const url = await this.webhookUrl();
    if (!url) {
      log.warn("Notification webhook is not configured");
      return {
        ok: false, code: "notification_not_configured", completion: "not_executed",
        message: "Configure a notification webhook in Settings > Agents & integrations before sending notifications.",
      };
    }
    return this.deliver(url, payload, signal, await getNotificationPayload());
  }

  private async deliver(url: string, payload: AgentNotification, signal: AbortSignal, configuration: NotificationPayload): Promise<AgentNotificationResult> {
    signal.throwIfAborted();
    const rendered = configuration.mode === "listen"
      ? {
          success: true as const,
          body: JSON.stringify({
            ...payload,
            title: clipListenText(payload.title, LISTEN_MAX_TITLE_LENGTH),
            shortDescription: clipListenText(payload.shortDescription, LISTEN_MAX_SHORT_DESCRIPTION_LENGTH),
          }),
        }
      : renderNotificationTemplate(configuration.template, payload);
    if (!rendered.success) {
      log.warn("Notification payload exceeds the delivery limit");
      return {
        ok: false, code: "notification_payload_invalid", completion: "not_executed",
        message: rendered.error,
      };
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rendered.body,
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      });
    } catch {
      log.warn("Notification webhook outcome is unknown");
      return {
        ok: false, code: "notification_delivery_unknown", completion: "outcome_unknown",
        message: "No authoritative webhook response was received. Delivery may have occurred; do not automatically retry.",
      };
    }
    await response.body?.cancel().catch(() => {
      log.warn("Could not close the notification webhook response");
    });
    if (!response.ok) {
      log.warn("Notification webhook rejected the request", { status: response.status });
      return {
        ok: false, code: "notification_webhook_rejected",
        completion: response.status >= 400 && response.status < 500 ? "not_executed" : "outcome_unknown",
        status: response.status,
        message: "The webhook did not accept the notification. Inspect the receiving service before deciding whether to send again.",
      };
    }
    log.info("Notification accepted by webhook", { status: response.status });
    return {
      ok: true, completion: "completed", status: "accepted",
      message: "The webhook accepted the notification. This does not confirm downstream delivery or that the user read it.",
    };
  }
}

export const agentNotificationService = new AgentNotificationService();
