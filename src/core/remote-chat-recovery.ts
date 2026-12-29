import { createLogger } from "@pablozaiden/webapp/server";
import type { ChatMetadata } from "@/shared/chat";
import { hasRemoteChatContinuity } from "@/shared/chat";
import type { CurrentUser } from "@/platform/contracts";
import { requireExecutionOwnerUser, runWithExecutionOwner } from "../context/user-context";
import { runForEachActiveUser } from "./background-users";
import { chatEventEmitter } from "./event-emitter";
import { chatManager } from "./chat-manager";
import { loadAutomationRunSummaryByChatId } from "../persistence/automations";
import { isAutomationCodeEnabled, isAutomationRunActiveStatus } from "@/shared/automation";
import { listPendingRemoteInterruptions, listRecoverableChats } from "../persistence/chats/queries";

const log = createLogger("core:remote-chat-recovery");

function getRemoteExecutionNodeId(chat: ChatMetadata): string | undefined {
  const host = chat.state.session?.binding?.executionHost?.host;
  return host?.kind === "mesh" ? host.nodeId : undefined;
}

interface Recovery {
  owner: CurrentUser;
  chatId: string;
  executionNodeId?: string;
  controller: AbortController;
  failures: number;
  retryImmediately: boolean;
  timer?: ReturnType<typeof setTimeout>;
  operation?: Promise<void>;
}

class RemoteChatRecovery {
  private readonly jobs = new Map<string, Recovery>();
  private unsubscribe?: () => void;
  private stopped = true;

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.unsubscribe = chatEventEmitter.subscribe((event) => {
      if (event.type === "chat.updated") this.schedule(event.chat);
    });
    await runForEachActiveUser(async () => {
      for (const chat of await listRecoverableChats()) {
        this.schedule(chat, true);
      }
      for (const chat of await listPendingRemoteInterruptions()) {
        if (chat.config.scope !== "automation") this.schedule(chat, true);
      }
    });
  }

  private eligible(chat: ChatMetadata): boolean {
    if (chat.config.scope === "home_dispatch" || chat.config.scope === "live_voice") return false;
    return hasRemoteChatContinuity(chat) && chat.state.connectionStatus !== "connected"
      && (chat.state.interruptRequested || !["done", "stopped", "blocked", "failed", "interrupting"].includes(chat.state.status));
  }

  recover(chat: ChatMetadata): void {
    this.schedule(chat, true);
  }

  wake(workerNodeId?: string): void {
    if (this.stopped) return;
    for (const [key, job] of this.jobs.entries()) {
      if (job.controller.signal.aborted) continue;
      if (workerNodeId && job.executionNodeId && job.executionNodeId !== workerNodeId) continue;
      job.failures = 0;
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = undefined;
        job.retryImmediately = false;
        this.enqueue(key, job);
      } else if (job.operation) {
        job.retryImmediately = true;
      }
    }
  }

  private schedule(chat: ChatMetadata, startup = false): void {
    if (this.stopped || !this.eligible(chat)) return;
    if (!startup && chat.state.status !== "reconnecting" && !chat.state.interruptRequested) return;
    const owner = requireExecutionOwnerUser();
    const key = JSON.stringify([owner.id, chat.config.id]);
    const existing = this.jobs.get(key);
    if (existing) {
      existing.executionNodeId = getRemoteExecutionNodeId(chat) ?? existing.executionNodeId;
      return;
    }
    const job: Recovery = {
      owner,
      chatId: chat.config.id,
      executionNodeId: getRemoteExecutionNodeId(chat),
      controller: new AbortController(),
      failures: 0,
      retryImmediately: false,
    };
    this.jobs.set(key, job);
    this.enqueue(key, job);
  }

  private enqueue(key: string, job: Recovery): void {
    if (this.stopped || job.controller.signal.aborted) { this.jobs.delete(key); return; }
    const retryCeilingMs = Math.min(30_000, 250 * 2 ** Math.min(job.failures, 7));
    job.timer = setTimeout(() => {
      job.timer = undefined;
      job.operation = runWithExecutionOwner(job.owner, async () => {
        let retry = false;
        try {
          const current = await chatManager.getChatSummary(job.chatId);
          if (!current || !this.eligible(current)) return;
          job.executionNodeId = getRemoteExecutionNodeId(current) ?? job.executionNodeId;
          if (current.config.scope === "automation" && !current.state.interruptRequested) {
            const run = await loadAutomationRunSummaryByChatId(job.chatId);
            if (!run || !isAutomationRunActiveStatus(run.status) || isAutomationCodeEnabled(run.configSnapshot)) return;
          }
          if (current.state.interruptRequested) {
            await chatManager.interruptChat(job.chatId, undefined, job.controller.signal);
          } else await chatManager.reconnectSession(job.chatId, { signal: job.controller.signal });
        } catch (error) {
          if (job.controller.signal.aborted) return;
          log.warn("Remote conversation reattachment failed", { chatId: job.chatId, error: String(error) });
          job.failures++;
          const current = await chatManager.getChatSummary(job.chatId);
          retry = current !== null && this.eligible(current);
        } finally {
          job.operation = undefined;
          if (retry && !this.stopped) {
            if (job.retryImmediately) {
              job.retryImmediately = false;
              job.failures = 0;
            }
            this.enqueue(key, job);
          } else {
            this.jobs.delete(key);
          }
        }
      }).catch((error: unknown) => {
        this.jobs.delete(key);
        log.error("Remote conversation recovery failed", { chatId: job.chatId, error: String(error) });
      });
    }, job.failures ? retryCeilingMs * (0.5 + Math.random() * 0.5) : 0);
    job.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    const jobs = [...this.jobs.values()];
    for (const job of jobs) {
      clearTimeout(job.timer);
      job.controller.abort();
    }
    await Promise.all(jobs.map((job) => job.operation));
    this.jobs.clear();
  }
}

export const remoteChatRecovery = new RemoteChatRecovery();
