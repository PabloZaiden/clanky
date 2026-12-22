/**
 * Core user-preference operations.
 *
 * Persistence stores the values; this service owns cross-domain validation
 * such as ensuring quick-chat workspaces belong to the current user.
 */

import {
  getSidebarPins,
  addSidebarPin,
  removeSidebarPin,
  getControlApprovalRequired,
  setControlApprovalRequired,
  getFileExplorerFullTreeEnabled as getFileExplorerFullTreeEnabledRecord,
  getAgentInstructions as getAgentInstructionsRecord,
  getGithubUsername as getGithubUsernameRecord,
  getLastDirectory as getLastDirectoryRecord,
  getLastModel as getLastModelRecord,
  getMarkdownRenderingEnabled as getMarkdownRenderingEnabledRecord,
  getTranslationSettings as getTranslationSettingsRecord,
  getPromptTemplates as getPromptTemplatesRecord,
  getPlanningTemplateEnabled,
  getPlanningTemplateIndex,
  getQuickChatSettings as getQuickChatSettingsRecord,
  getSchedulerTimezone as getSchedulerTimezoneRecord,
  getWorkerUpdatePreferences as getWorkerUpdatePreferencesRecord,
  setFileExplorerFullTreeEnabled as setFileExplorerFullTreeEnabledRecord,
  setAgentInstructions as setAgentInstructionsRecord,
  setGithubUsername as setGithubUsernameRecord,
  setLastDirectory as setLastDirectoryRecord,
  setLastModel as setLastModelRecord,
  setMarkdownRenderingEnabled as setMarkdownRenderingEnabledRecord,
  setTranslationSettings as setTranslationSettingsRecord,
  setPromptTemplates as setPromptTemplatesRecord,
  setQuickChatSettings as setQuickChatSettingsRecord,
  setSchedulerTimezone as setSchedulerTimezoneRecord,
  rememberWorkerUpdateMode as rememberWorkerUpdateModeRecord,
} from "../persistence/preferences";
import type { SidebarPin } from "@pablozaiden/webapp/contracts";
import type { PromptTemplate, PromptTemplatePreferences } from "@/shared/prompt-templates";
import type { QuickChatSettings, TranslationSettings } from "@/shared/preferences";
import { DomainError } from "../domain/domain-error";
import { workspaceManager } from "./workspace-manager";
import { workspaceConnections } from "./workspace-connections";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { getCollaborationActor, requireResourceOwnerUserId } from "../context/user-context";
import type { WorkerUpdateMode, WorkerUpdatePreferences } from "@/shared/worker-update";

export interface LastModelPreference {
  providerID: string;
  modelID: string;
  variant?: string;
}

export interface QuickChatModelRequest {
  workspaceId: string;
  model: {
    providerID: string;
    modelID: string;
    variant?: string;
  };
}

export class PreferencesManager {
  async getTranslationSettings(): Promise<TranslationSettings> {
    return await getTranslationSettingsRecord();
  }

  async setTranslationSettings(settings: TranslationSettings): Promise<void> {
    await setTranslationSettingsRecord(settings);
  }

  getSidebarPins(): Promise<SidebarPin[]> {
    return getSidebarPins();
  }

  addSidebarPin(pin: SidebarPin): Promise<void> {
    return addSidebarPin(pin);
  }

  removeSidebarPin(id: string): Promise<void> {
    return removeSidebarPin(id);
  }

  async getControlApprovalRequired(): Promise<boolean> {
    return await getControlApprovalRequired();
  }

  async setControlApprovalRequired(required: boolean): Promise<void> {
    await setControlApprovalRequired(required);
  }

  async getWorkerUpdatePreferences(): Promise<WorkerUpdatePreferences> {
    return await getWorkerUpdatePreferencesRecord();
  }

  async rememberWorkerUpdateMode(mode: WorkerUpdateMode): Promise<void> {
    await rememberWorkerUpdateModeRecord(mode);
  }

  async getLastModel(): Promise<LastModelPreference | undefined> {
    return await getLastModelRecord();
  }

  async setLastModel(model: LastModelPreference): Promise<void> {
    await setLastModelRecord(model);
  }

  async getLastDirectory(): Promise<string | undefined> {
    return await getLastDirectoryRecord();
  }

  async setLastDirectory(directory: string): Promise<void> {
    await setLastDirectoryRecord(directory);
  }

  async getGithubUsername(): Promise<string | undefined> {
    return await getGithubUsernameRecord();
  }

  async setGithubUsername(username: string): Promise<void> {
    await setGithubUsernameRecord(username);
  }

  async getAgentInstructions(ownerUserId?: string): Promise<string> {
    return await getAgentInstructionsRecord(ownerUserId);
  }

  async setAgentInstructions(instructions: string): Promise<void> {
    await setAgentInstructionsRecord(instructions);
  }

  async getMarkdownRenderingEnabled(): Promise<boolean> {
    return await getMarkdownRenderingEnabledRecord();
  }

  async setMarkdownRenderingEnabled(enabled: boolean): Promise<void> {
    await setMarkdownRenderingEnabledRecord(enabled);
  }

  async getFileExplorerFullTreeEnabled(): Promise<boolean> {
    return await getFileExplorerFullTreeEnabledRecord();
  }

  async setFileExplorerFullTreeEnabled(enabled: boolean): Promise<void> {
    await setFileExplorerFullTreeEnabledRecord(enabled);
  }

  async getQuickChatSettings(): Promise<QuickChatSettings> {
    return await getQuickChatSettingsRecord();
  }

  async setQuickChatSettings(settings: QuickChatSettings): Promise<void> {
    if (settings.workspaceId) {
      const remote = decodeCollaborationResourceReference(settings.workspaceId);
      if (remote) {
        await workspaceConnections.requireWorkspaceReference(remote);
      } else if (!await workspaceManager.getWorkspace(settings.workspaceId)) {
        throw new DomainError(
          "workspace_not_found",
          "Quick chat workspace does not exist",
          { details: { workspaceId: settings.workspaceId } },
        );
      }
    }
    await setQuickChatSettingsRecord(settings);
  }

  async getPromptTemplates(): Promise<PromptTemplatePreferences> {
    const templates = await getPromptTemplatesRecord();
    return {
      templates,
      planningTemplateEnabled: await getPlanningTemplateEnabled(),
      planningTemplateIndex: Math.min(await getPlanningTemplateIndex(), templates.length),
    };
  }

  async setPromptTemplates(templates: PromptTemplate[], planningTemplateEnabled?: boolean, planningTemplateIndex?: number): Promise<void> {
    await setPromptTemplatesRecord(templates, planningTemplateEnabled, planningTemplateIndex);
  }

  async validateQuickChatModel(request: QuickChatModelRequest): Promise<void> {
    if (getCollaborationActor()?.kind === "guest") {
      // Personal preferences are validated by the guest's instance, not its controller.
      requireResourceOwnerUserId(request.workspaceId);
      return;
    }
    const settings = await this.getQuickChatSettings();
    const configuredModel = settings.model;
    if (
      settings.workspaceId !== request.workspaceId
      || !configuredModel
      || configuredModel.providerID !== request.model.providerID
      || configuredModel.modelID !== request.model.modelID
      || configuredModel.variant !== (request.model.variant ?? "")
    ) {
      throw new DomainError(
        "quick_chat_model_mismatch",
        "Quick chat requests must use the saved quick chat workspace and model settings",
      );
    }
  }

  async getSchedulerTimezone(workspaceId?: string): Promise<string> {
    if (workspaceId && !await workspaceManager.getWorkspace(workspaceId)) {
      throw new DomainError("workspace_not_found", "The scheduling workspace is unavailable.");
    }
    return await getSchedulerTimezoneRecord(workspaceId ? requireResourceOwnerUserId(workspaceId) : undefined);
  }

  async setSchedulerTimezone(timezone: string): Promise<void> {
    await setSchedulerTimezoneRecord(timezone);
  }
}

export const preferencesManager = new PreferencesManager();
