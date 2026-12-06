/**
 * Browser/server-safe model domain types.
 *
 * Runtime validation for these types belongs in `src/contracts/schemas/model.ts`.
 *
 * @module shared/model
 */

import type { AgentProvider } from "./settings";

export interface ModelConfig {
  providerID: string;
  modelID: string;
  variant: string;
}

export interface RecentWorkspaceChatModel {
  chatId: string;
  model: ModelConfig;
  lastInteractionAt: string;
}

export interface RecentExecutionHostChatModel {
  chatId: string;
  provider: AgentProvider;
  model: ModelConfig;
  lastInteractionAt: string;
}
