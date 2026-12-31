/**
 * Prompt provenance and transient UI commands for Clanky control chats.
 */

import { z } from "zod";
import type { Chat } from "./chat";
import type { HarnessCapabilities } from "./harness-control";
import { ControlClientContextSchema, ControlClientActionSchema } from "./control-interactions";
import { HARNESS_ADAPTER_IDS } from "./harness-events";
import { ClientPerformanceStatsSchema } from "./client-performance-stats";

export const ClankyControlContextSchema = z.object({
  chatId: z.string().min(1).max(500),
  clientId: z.string().uuid().optional(),
  turnId: z.string().uuid(),
  workspaceId: z.string().min(1).max(500),
  defaultModel: z.object({
    providerID: z.string().min(1).max(500),
    modelID: z.string().min(1).max(500),
    variant: z.string().max(1000).optional(),
  }).strict(),
}).strict();

export type ClankyControlContext = z.infer<typeof ClankyControlContextSchema>;

export function isClankyControlChat(
  chat: Pick<Chat, "config">,
  adapter: HarnessCapabilities["adapter"] | undefined,
): boolean {
  return chat.config.source?.kind !== "execution_host"
    && Boolean(chat.config.source?.workspaceId ?? chat.config.workspaceId)
    && adapter !== undefined && HARNESS_ADAPTER_IDS.includes(adapter);
}

export function hasScopedAgentControl(
  chat: Pick<Chat, "config">,
  adapter: HarnessCapabilities["adapter"] | undefined,
): boolean {
  return chat.config.source?.kind === "execution_host"
    && (Boolean(chat.config.agentProfile) || chat.config.scope === "side_chat")
    && adapter !== undefined && HARNESS_ADAPTER_IDS.includes(adapter);
}

export const ControlNavigationActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("open_workspace").describe("Open a workspace by its canonical workspaceId."),
    workspaceId: z.string().min(1).max(500).describe("Canonical workspace ID to open."),
  }).strict().describe("Open a workspace by ID."),
  z.object({
    type: z.literal("open_workspace_file").describe("Open a file inside a workspace."),
    workspaceId: z.string().min(1).max(500).describe("Canonical workspace ID containing the file."),
    filePath: z.string().min(1).max(16_384).describe("Workspace-relative path of the file to open."),
  }).strict().describe("Open a workspace file in the editor."),
  z.object({
    type: z.literal("open_chat").describe("Open a chat by its canonical chatId."),
    chatId: z.string().min(1).max(500).describe("Canonical chat ID to open."),
  }).strict().describe("Open a chat by ID."),
  z.object({
    type: z.literal("open_automation").describe("Open an automation by its canonical automationId."),
    automationId: z.string().min(1).max(500).describe("Canonical automation ID to open."),
  }).strict().describe("Open an automation by ID."),
  z.object({
    type: z.literal("open_terminal").describe("Open a terminal session by its canonical terminalSessionId."),
    terminalSessionId: z.string().min(1).max(500).describe("Canonical terminal session ID to open."),
  }).strict().describe("Open a terminal session by ID."),
  z.object({
    type: z.literal("open_execution_host").describe("Open an execution host by kind and canonical id."),
    kind: z.enum(["local", "mesh"]).describe("Execution host kind: 'local' or 'mesh'."),
    id: z.string().min(1).max(500).describe("Canonical execution host ID."),
  }).strict().describe("Open an execution host by kind and ID."),
  z.object({
    type: z.literal("open_home").describe("Navigate to the Home view."),
  }).strict().describe("Navigate to Home."),
  z.object({
    type: z.literal("open_settings").describe("Navigate to the Settings view."),
  }).strict().describe("Navigate to Settings."),
  z.object({
    type: z.literal("sidebar").describe("Control the sidebar."),
    command: z.enum(["open", "search", "show_section"]).describe("Sidebar command: 'open', 'search', or 'show_section'."),
    sectionId: z.enum(["workspaces", "archived-workspaces", "execution-hosts", "automations", "terminals", "stats", "trash"])
      .nullable().describe("Sidebar section to show when command is 'show_section'. Pass null for Active work or when command is 'open' or 'search'."),
  }).strict().describe("Open, search, or switch a section in the sidebar."),
]);

export const ControlUiActionSchema = z.union([ControlNavigationActionSchema, ControlClientActionSchema]);
export type ControlUiAction = z.infer<typeof ControlUiActionSchema>;

export const ControlUiSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("chat_turn"),
    chatId: z.string().min(1).max(500),
    workspaceId: z.string().min(1).max(500),
    turnId: z.string().uuid(),
  }).strict(),
  z.object({
    kind: z.literal("live_voice"),
    callId: z.string().uuid(),
    requestId: z.string().min(1).max(500),
  }).strict(),
]);
export type ControlUiSource = z.infer<typeof ControlUiSourceSchema>;

export const ControlUiActionOutcomeSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("opened"),
    action: ControlUiActionSchema,
  }).strict(),
  z.object({ status: z.literal("presented") }).strict(),
  z.object({ status: z.literal("context"), context: ControlClientContextSchema }).strict(),
  z.object({ status: z.literal("performance_stats"), stats: ClientPerformanceStatsSchema }).strict(),
  z.object({
    status: z.literal("failed"),
    code: z.enum([
      "workspace_unavailable",
      "editor_dirty",
      "file_open_failed",
      "file_not_loaded",
      "navigation_failed",
      "control_action_timeout",
      "control_action_busy",
    ]),
    message: z.string().trim().min(1).max(1000),
  }).strict(),
]);

export type ControlUiActionOutcome = z.infer<typeof ControlUiActionOutcomeSchema>;

export const ControlUiActionEventSchema = z.object({
  type: z.literal("control.ui_action"),
  actionId: z.string().uuid(),
  source: ControlUiSourceSchema,
  clientId: z.string().uuid(),
  expiresAt: z.number().int().positive(),
  action: ControlUiActionSchema,
}).strict();

export type ControlUiActionEvent = z.infer<typeof ControlUiActionEventSchema>;
