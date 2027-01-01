import { createLogger } from "@pablozaiden/webapp/server";
import { runWithExecutionOwner } from "../context/user-context";
import { listActiveUsers } from "../persistence/users";
import { getWorkspace, listWorkspaces } from "../persistence/workspaces";
import { loadChatMetadata } from "../persistence/chats";
import {
  getAutomationEnabled,
  listActiveAutomationRuns,
  listAutomationEnabledWorkspaceIds,
  listAutomations,
  listDueAutomations,
} from "../persistence/automations";
import { refreshSources } from "./automation-catalog";
import { startAutomation } from "./automation-manager";
import { automationRunner } from "./automation-runner";
import { chatPullRequestEvents } from "./chat-pull-request-cache";
import { meshStateEventEmitter } from "./event-emitter";

const log = createLogger("automation-scheduler");
const BACKGROUND_REFRESH_INTERVAL_MS = 30 * 60_000;

class AutomationScheduler {
  private timer?: Timer;
  private discovery?: Timer;
  private subscriptions: Array<() => void> = [];

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 5_000);
    this.background(async () => {
      await Promise.all((await listAutomations(true)).map(async automation => {
        const runs = await listActiveAutomationRuns(automation.config.id);
        for (const run of runs) automationRunner.start(run, true);
      }));
    });
    this.refresh();
    this.discovery = setInterval(() => this.refresh(), BACKGROUND_REFRESH_INTERVAL_MS);
    this.subscriptions = [
      chatPullRequestEvents.subscribe(({ chatId, merged }, { userId }) => {
        if (!userId || !merged) return;
        this.background(async () => {
          const chat = await loadChatMetadata(chatId);
          const workspace = chat?.config.workspaceId && await getWorkspace(chat.config.workspaceId);
          if (workspace && await getAutomationEnabled(workspace.id)) refreshSources(workspace, true);
        }, userId);
      }),
      meshStateEventEmitter.subscribe(({ connectedWorkerId }, { userId }) => {
        if (!userId || !connectedWorkerId) return;
        this.background(async () => {
          const enabledIds = await listAutomationEnabledWorkspaceIds();
          if (enabledIds.size === 0) return;
          for (const workspace of await listWorkspaces()) {
            if (!enabledIds.has(workspace.id)) continue;
            const host = workspace.executionHostBinding.host;
            if (host.kind === "mesh" && host.nodeId === connectedWorkerId) refreshSources(workspace, true);
          }
        }, userId);
      }),
    ];
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.discovery);
    this.timer = this.discovery = undefined;
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
  }

  private background(task: () => Promise<void>, ownerId?: string) {
    void listActiveUsers().then(users => {
      for (const user of users) {
        if (!this.timer) break;
        if (ownerId && user.id !== ownerId) continue;
        void runWithExecutionOwner(user, task).catch(error => {
          log.error("Automation background operation failed", { error: String(error) });
        });
      }
    }).catch(error => log.error("Could not enumerate automation owners", { error: String(error) }));
  }

  private refresh() {
    this.background(async () => {
      const enabledIds = await listAutomationEnabledWorkspaceIds();
      if (enabledIds.size === 0) return;
      for (const workspace of await listWorkspaces()) {
        if (enabledIds.has(workspace.id)) refreshSources(workspace);
      }
    });
  }

  private tick() {
    this.background(async () => {
      const due = await listDueAutomations(new Date().toISOString());
      await Promise.all(due.map(async ({ config, state }) => {
        if (state.nextRunAt) await startAutomation(config.id, { attachments: [] }, state.nextRunAt);
      }));
    });
  }
}

export const automationScheduler = new AutomationScheduler();
