/**
 * User preferences persistence for Clanky.
 */

import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import type { SidebarPin } from "@pablozaiden/webapp/contracts";
import { SidebarPinsSchema } from "@/contracts/schemas/sidebar-pins";
import { createLogger } from "@pablozaiden/webapp/server";
import { requirePersistenceUserId } from "./ownership";
import { DEFAULT_QUICK_CHAT_SETTINGS, DEFAULT_SCHEDULER_TIMEZONE, isValidIanaTimeZone, type QuickChatSettings } from "@/shared/preferences";
import { DEFAULT_TRANSLATION_SETTINGS, type TranslationSettings } from "@/shared/preferences";
import {
  normalizeQuickChatSettings,
  PromptTemplateListSchema,
  SetPromptTemplatesRequestSchema,
  TranslationSettingsSchema,
} from "@/contracts/schemas";
import type { PromptTemplate } from "@/shared/prompt-templates";
import type { WorkerUpdateMode, WorkerUpdatePreferences } from "@/shared/worker-update";
import { WorkerUpdatePreferencesSchema } from "@/contracts/schemas/worker-update";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@/shared/agent-notifications";
import {
  NotificationPreferencesSchema, NotificationDeliveryErrorSchema, NotificationPayloadSchema,
  type NotificationPreferences, type NotificationDeliveryError, type SetAgentNotificationSettings, type NotificationPayload,
} from "@/contracts/schemas/agent-notifications";

const log = createLogger("persistence:preferences");

export async function getTranslationSettings(): Promise<TranslationSettings> {
  const stored = await getPreference("translationSettings");
  if (stored === null) return structuredClone(DEFAULT_TRANSLATION_SETTINGS);
  try {
    return TranslationSettingsSchema.parse(JSON.parse(stored));
  } catch (error) {
    throw new Error("The stored translation settings are invalid.", { cause: error });
  }
}

export async function setTranslationSettings(settings: TranslationSettings): Promise<void> {
  await setPreference("translationSettings", JSON.stringify(TranslationSettingsSchema.parse(settings)));
}

const LEGACY_EXECUTION_HOST_CHAT_PIN_PREFIX = "execution-host-chat:";

function normalizeSidebarPinId(id: string): string {
  if (id.startsWith(LEGACY_EXECUTION_HOST_CHAT_PIN_PREFIX)) {
    const chatId = id.slice(LEGACY_EXECUTION_HOST_CHAT_PIN_PREFIX.length);
    if (chatId.length > 0) {
      return `chat:${chatId}`;
    }
  }
  return id;
}

function normalizeSidebarPins(pins: SidebarPin[]): SidebarPin[] {
  const seen = new Set<string>();
  const normalized: SidebarPin[] = [];
  for (const pin of pins) {
    const id = normalizeSidebarPinId(pin.id);
    if (seen.has(id)) continue;
    seen.add(id);
    normalized.push(id === pin.id ? pin : { ...pin, id });
  }
  return normalized;
}

export async function getSidebarPins(db?: SqlExecutor): Promise<SidebarPin[]> {
  const stored = await getPreference("sidebarPins", undefined, db);
  if (stored === null) return [];
  return normalizeSidebarPins(SidebarPinsSchema.parse(JSON.parse(stored)));
}

export async function addSidebarPin(pin: SidebarPin): Promise<void> {
  const normalizedPin = { ...pin, id: normalizeSidebarPinId(pin.id) };
  await getSqlConnection().transaction(async (db) => {
    const pins = [...(await getSidebarPins(db)).filter((item) => item.id !== normalizedPin.id), normalizedPin];
    await setPreference("sidebarPins", JSON.stringify(SidebarPinsSchema.parse(pins)), undefined, db);
  });
}

export async function removeSidebarPin(id: string): Promise<void> {
  const targetId = normalizeSidebarPinId(id);
  await getSqlConnection().transaction(async (db) => {
    await setPreference("sidebarPins", JSON.stringify((await getSidebarPins(db)).filter((pin) => pin.id !== targetId)), undefined, db);
  });
}

export async function getNotificationWebhookUrl(ownerUserId?: string): Promise<string | null> {
  return getPreference("notificationWebhookUrl", ownerUserId);
}

export function getNotificationWebhookGeneration(ownerUserId: string): Promise<string | null> {
  return getPreference("notificationWebhookGeneration", ownerUserId);
}

export async function getNotificationPayload(ownerUserId?: string): Promise<NotificationPayload> {
  const stored = await getPreference("notificationPayload", ownerUserId);
  if (stored === null) return { mode: "listen" };
  try {
    return NotificationPayloadSchema.parse(JSON.parse(stored));
  } catch (error) {
    throw new Error("The stored notification payload configuration is invalid.", { cause: error });
  }
}

export async function getNotificationPreferences(ownerUserId?: string, db?: SqlExecutor): Promise<NotificationPreferences> {
  const stored = await getPreference("notificationEvents", ownerUserId, db);
  if (stored === null) return structuredClone(DEFAULT_NOTIFICATION_PREFERENCES);
  try {
    return NotificationPreferencesSchema.parse(JSON.parse(stored));
  } catch (error) {
    throw new Error("The stored notification preferences are invalid.", { cause: error });
  }
}

export async function getNotificationDeliveryError(ownerUserId?: string): Promise<NotificationDeliveryError | null> {
  const stored = await getPreference("notificationDeliveryError", ownerUserId);
  if (stored === null) return null;
  try {
    return NotificationDeliveryErrorSchema.parse(JSON.parse(stored));
  } catch (error) {
    throw new Error("The stored notification delivery error is invalid.", { cause: error });
  }
}

export async function setNotificationDeliveryError(
  error: NotificationDeliveryError,
  ownerUserId: string,
  expectedGeneration: string | null,
): Promise<boolean> {
  return getSqlConnection().transaction(async (db) => {
    if (await getPreference("notificationWebhookGeneration", ownerUserId, db) !== expectedGeneration) return false;
    await setPreference("notificationDeliveryError", JSON.stringify(NotificationDeliveryErrorSchema.parse(error)), ownerUserId, db);
    return true;
  });
}

export async function updateNotificationSettings(input: SetAgentNotificationSettings): Promise<void> {
  await getSqlConnection().transaction(async (db) => {
    if (input.enabled !== undefined || input.events !== undefined) {
      const previous = await getNotificationPreferences(undefined, db);
      await setPreference("notificationEvents", JSON.stringify({
        enabled: input.enabled ?? previous.enabled,
        events: { ...previous.events, ...input.events },
      }), undefined, db);
    }
    if (input.webhookUrl !== undefined) {
      if (input.webhookUrl === null) await deletePreference("notificationWebhookUrl", db);
      else await setPreference("notificationWebhookUrl", input.webhookUrl, undefined, db);
    }
    if (input.payload !== undefined) {
      await setPreference("notificationPayload", JSON.stringify(input.payload), undefined, db);
    }
    if (input.webhookUrl !== undefined || input.payload !== undefined) {
      await setPreference("notificationWebhookGeneration", crypto.randomUUID(), undefined, db);
      await deletePreference("notificationDeliveryError", db);
    }
  });
}

export async function getControlApprovalRequired(): Promise<boolean> {
  const value = await getPreference("controlApprovalRequired");
  if (value === null || value === "false") return false;
  if (value === "true") return true;
  throw new Error("The stored control approval preference is invalid.");
}

export async function setControlApprovalRequired(required: boolean): Promise<void> {
  await setPreference("controlApprovalRequired", String(required));
}

/**
 * Default file explorer loading mode when no preference is set.
 */
export const DEFAULT_FILE_EXPLORER_FULL_TREE = true;

/**
 * User preferences structure.
 */
export interface UserPreferences {
  /** Last used model selection */
  lastModel?: {
    providerID: string;
    modelID: string;
    /** Model variant (e.g., "thinking"). Empty string or undefined for default. */
    variant?: string;
  };
  /** Last used working directory */
  lastDirectory?: string;
  /** GitHub username used to prefill automatic workspace repository URLs */
  githubUsername?: string;
  /** Whether markdown rendering is enabled (defaults to true) */
  markdownRenderingEnabled?: boolean;
  /** Whether the file explorer loads the entire tree in one request (defaults to true) */
  fileExplorerFullTreeEnabled?: boolean;
  /** Quick chat workspace/model settings */
  quickChatSettings?: QuickChatSettings;
  /** IANA timezone used by schedules such as Automations */
  schedulerTimezone?: string;
  workerUpdates?: WorkerUpdatePreferences;
}

export async function getWorkerUpdatePreferences(): Promise<WorkerUpdatePreferences> {
  return readWorkerUpdatePreferences();
}

async function readWorkerUpdatePreferences(): Promise<WorkerUpdatePreferences> {
  const raw = await getPreference("workerUpdates");
  if (raw === null) return { mode: "default", defaultChannel: "stable" };
  try {
    return WorkerUpdatePreferencesSchema.parse(JSON.parse(raw));
  } catch (error) {
    throw new Error("The stored worker update preferences are invalid.", { cause: error });
  }
}

export async function rememberWorkerUpdateMode(mode: WorkerUpdateMode): Promise<void> {
  const previous = await readWorkerUpdatePreferences();
  await setPreference("workerUpdates", JSON.stringify({
    mode,
    defaultChannel: mode === "default" ? previous.defaultChannel : mode,
  }));
}

/**
 * Get a preference value by key.
 */
async function getPreference(key: string, userId = requirePersistenceUserId(), db: SqlExecutor = getSqlConnection()): Promise<string | null> {
  log.trace("Getting preference", { key });
  const row = await db.get<{ value: string }>("SELECT value FROM preferences WHERE key = $1 AND user_id = $2", [key, userId]);
  const value = row?.value ?? null;
  log.trace("Preference retrieved", { key, found: value !== null });
  return value;
}

/**
 * Set a preference value by key.
 */
async function setPreference(key: string, value: string, userId = requirePersistenceUserId(), db: SqlExecutor = getSqlConnection()): Promise<void> {
  log.debug("Setting preference", { key });
  await db.run(`
    INSERT INTO preferences (key, user_id, value)
    VALUES ($1, $2, $3)
    ON CONFLICT(key, user_id) DO UPDATE SET value = excluded.value
  `, [key, userId, value]);
  log.trace("Preference set", { key });
}

/**
 * Delete a preference value for the current user.
 */
async function deletePreference(key: string, db: SqlExecutor = getSqlConnection()): Promise<void> {
  log.debug("Deleting preference", { key });
  await db.run("DELETE FROM preferences WHERE key = $1 AND user_id = $2", [key, requirePersistenceUserId()]);
  log.trace("Preference deleted", { key });
}

/**
 * Get the last used model.
 */
export async function getLastModel(): Promise<UserPreferences["lastModel"]> {
  log.debug("Getting last model preference");
  const lastModelJson = await getPreference("lastModel");
  if (!lastModelJson) {
    log.trace("No last model preference found");
    return undefined;
  }
  
  try {
    const model = JSON.parse(lastModelJson);
    log.trace("Last model preference retrieved", { providerID: model.providerID, modelID: model.modelID, variant: model.variant });
    return model;
  } catch {
    log.warn("Failed to parse last model preference");
    return undefined;
  }
}

/**
 * Set the last used model.
 */
export async function setLastModel(model: {
  providerID: string;
  modelID: string;
  variant?: string;
}): Promise<void> {
  log.debug("Setting last model preference", { providerID: model.providerID, modelID: model.modelID, variant: model.variant });
  await setPreference("lastModel", JSON.stringify(model));
}

/**
 * Get the last used working directory.
 */
export async function getLastDirectory(): Promise<string | undefined> {
  log.debug("Getting last directory preference");
  const dir = (await getPreference("lastDirectory")) ?? undefined;
  log.trace("Last directory preference", { found: dir !== undefined });
  return dir;
}

/**
 * Set the last used working directory.
 */
export async function setLastDirectory(directory: string): Promise<void> {
  log.debug("Setting last directory preference", { directory });
  await setPreference("lastDirectory", directory);
}

/**
 * Get the user's GitHub username used to prefill automatic workspace URLs.
 */
export async function getGithubUsername(): Promise<string | undefined> {
  log.debug("Getting GitHub username preference");
  const username = (await getPreference("githubUsername"))?.trim();
  if (!username) {
    log.trace("GitHub username preference is not set");
    return undefined;
  }
  return username;
}

/**
 * Set or clear the user's GitHub username.
 */
export async function setGithubUsername(username: string | null | undefined): Promise<void> {
  const normalized = username?.trim() ?? "";
  log.debug("Setting GitHub username preference", { hasUsername: normalized.length > 0 });
  if (!normalized) {
    await deletePreference("githubUsername");
    return;
  }
  await setPreference("githubUsername", normalized);
}

/**
 * Get the user's global custom agent instructions.
 */
export async function getAgentInstructions(ownerUserId?: string): Promise<string> {
  log.debug("Getting user agent instructions preference");
  return (await getPreference("agentInstructions", ownerUserId)) ?? "";
}

/**
 * Set or clear the user's global custom agent instructions.
 */
export async function setAgentInstructions(instructions: string): Promise<void> {
  log.debug("Setting user agent instructions preference", { length: instructions.length });
  if (instructions.length === 0) {
    await deletePreference("agentInstructions");
    return;
  }
  await setPreference("agentInstructions", instructions);
}

/**
 * Get whether markdown rendering is enabled.
 * Defaults to true if not set.
 */
export async function getMarkdownRenderingEnabled(): Promise<boolean> {
  log.debug("Getting markdown rendering preference");
  const value = await getPreference("markdownRenderingEnabled");
  if (value === null) {
    log.trace("Markdown rendering preference not set, using default", { default: true });
    return true; // Default to enabled
  }
  const enabled = value === "true";
  log.trace("Markdown rendering preference", { enabled });
  return enabled;
}

/**
 * Set whether markdown rendering is enabled.
 */
export async function setMarkdownRenderingEnabled(enabled: boolean): Promise<void> {
  log.debug("Setting markdown rendering preference", { enabled });
  await setPreference("markdownRenderingEnabled", String(enabled));
}

/**
 * Get whether the file explorer should load the full tree at once.
 * Defaults to true if not set.
 */
export async function getFileExplorerFullTreeEnabled(): Promise<boolean> {
  log.debug("Getting file explorer full-tree preference");
  const value = await getPreference("fileExplorerFullTreeEnabled");
  if (value === null) {
    log.trace("File explorer full-tree preference not set, using default", {
      default: DEFAULT_FILE_EXPLORER_FULL_TREE,
    });
    return DEFAULT_FILE_EXPLORER_FULL_TREE;
  }
  const enabled = value === "true";
  log.trace("File explorer full-tree preference", { enabled });
  return enabled;
}

/**
 * Set whether the file explorer should load the full tree at once.
 */
export async function setFileExplorerFullTreeEnabled(enabled: boolean): Promise<void> {
  log.debug("Setting file explorer full-tree preference", { enabled });
  await setPreference("fileExplorerFullTreeEnabled", String(enabled));
}

export async function getQuickChatSettings(): Promise<QuickChatSettings> {
  log.debug("Getting quick chat settings preference");
  const quickChatSettingsJson = await getPreference("quickChatSettings");
  if (!quickChatSettingsJson) {
    log.trace("Quick chat settings preference not set, using default");
    return DEFAULT_QUICK_CHAT_SETTINGS;
  }

  try {
    return normalizeQuickChatSettings(JSON.parse(quickChatSettingsJson));
  } catch (error) {
    log.warn("Failed to parse quick chat settings preference", {
      error: String(error),
    });
    return DEFAULT_QUICK_CHAT_SETTINGS;
  }
}

export async function setQuickChatSettings(settings: QuickChatSettings): Promise<void> {
  const normalized = normalizeQuickChatSettings(settings);
  log.debug("Setting quick chat settings preference", {
    workspaceId: normalized.workspaceId,
    hasModel: normalized.model !== null,
  });
  await setPreference("quickChatSettings", JSON.stringify(normalized));
}

export async function getPromptTemplates(): Promise<PromptTemplate[]> {
  const templatesJson = await getPreference("promptTemplates");
  if (!templatesJson) {
    return [];
  }

  try {
    const validation = PromptTemplateListSchema.safeParse(JSON.parse(templatesJson));
    if (!validation.success) {
      log.warn("Failed to validate prompt templates preference", {
        issues: validation.error.issues.map((issue) => issue.message),
      });
      return [];
    }
    return validation.data;
  } catch (error) {
    log.warn("Failed to parse prompt templates preference", {
      error: String(error),
    });
    return [];
  }
}

export async function getPlanningTemplateEnabled(): Promise<boolean> {
  const stored = await getPreference("planningTemplateEnabled");
  if (stored === null || stored === "true") return true;
  if (stored === "false") return false;
  throw new Error("The stored planning template preference is invalid.");
}

export async function getPlanningTemplateIndex(db?: SqlExecutor): Promise<number> {
  const stored = await getPreference("planningTemplateIndex", undefined, db);
  return stored === null ? 0
    : SetPromptTemplatesRequestSchema.shape.planningTemplateIndex.unwrap().parse(JSON.parse(stored));
}

export async function setPromptTemplates(
  templates: PromptTemplate[],
  planningTemplateEnabled?: boolean,
  planningTemplateIndex?: number,
): Promise<void> {
  const validated = SetPromptTemplatesRequestSchema.parse({ templates, planningTemplateEnabled, planningTemplateIndex });
  await getSqlConnection().transaction(async (db) => {
    const index = Math.min(validated.planningTemplateIndex ?? await getPlanningTemplateIndex(db), validated.templates.length);
    await setPreference("promptTemplates", JSON.stringify(validated.templates), undefined, db);
    await setPreference("planningTemplateIndex", String(index), undefined, db);
    if (validated.planningTemplateEnabled !== undefined) {
      await setPreference("planningTemplateEnabled", String(validated.planningTemplateEnabled), undefined, db);
    }
  });
}

export async function getSchedulerTimezone(ownerUserId?: string): Promise<string> {
  log.debug("Getting scheduler timezone preference");
  const value = await getPreference("schedulerTimezone", ownerUserId);
  if (value === null) {
    log.trace("Scheduler timezone preference not set, using default", {
      default: DEFAULT_SCHEDULER_TIMEZONE,
    });
    return DEFAULT_SCHEDULER_TIMEZONE;
  }
  if (isValidIanaTimeZone(value)) {
    return value;
  }
  log.warn("Invalid scheduler timezone preference, using default", {
    storedValue: value,
    default: DEFAULT_SCHEDULER_TIMEZONE,
  });
  return DEFAULT_SCHEDULER_TIMEZONE;
}

export async function setSchedulerTimezone(timezone: string): Promise<void> {
  log.debug("Setting scheduler timezone preference", { timezone });
  if (!isValidIanaTimeZone(timezone)) {
    log.error("Invalid scheduler timezone provided", { timezone });
    throw new Error(`Invalid scheduler timezone: ${timezone}`);
  }
  await setPreference("schedulerTimezone", timezone);
}
