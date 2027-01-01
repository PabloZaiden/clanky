import { createLogger } from "@pablozaiden/webapp/server";
import type { Workspace } from "@/shared/workspace";
import { runForEachActiveUser } from "./background-users";
import { chatManager } from "./chat-manager";
import { chatPullRequestCache, pullRequestTargetKey } from "./chat-pull-request-cache";

const log = createLogger("core:chat-pull-request-refresh");
const SWEEP_INTERVAL_MS = 15_000;
const CHAT_BATCH_SIZE = 8;

export function startChatPullRequestRefresh(): () => Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  chatPullRequestCache.setBackgroundRefresh(true);
  let timer: ReturnType<typeof setTimeout>;
  let running: Promise<void> | undefined;

  const sweep = () => {
    running = chatPullRequestCache.retainActiveTargets(async (active) => {
      await runForEachActiveUser(async ({ id }) => {
        if (signal.aborted) return;
        const chats = await chatManager.getChatSummaries();
        const workspaces = new Map<string, Promise<Workspace | null>>();
        for (let offset = 0; offset < chats.length && !signal.aborted; offset += CHAT_BATCH_SIZE) {
          await Promise.all(chats.slice(offset, offset + CHAT_BATCH_SIZE).map(async (chat) => {
            const key = pullRequestTargetKey(id, chat.config.id);
            try {
              if (await chatManager.refreshPullRequests(chat, signal, workspaces)) active.add(key);
            } catch (error) {
              active.add(key);
              log.warn("Could not check the chat's pull request association", { chatId: chat.config.id, error: String(error) });
            }
          }));
        }
      });
    }, signal).catch((error: unknown) => {
      log.error("Pull request refresh sweep failed", { error: String(error) });
    }).finally(() => {
      if (!signal.aborted) timer = setTimeout(sweep, SWEEP_INTERVAL_MS);
    });
  };
  timer = setTimeout(sweep, 0);

  return async () => {
    chatPullRequestCache.setBackgroundRefresh(false);
    controller.abort();
    clearTimeout(timer);
    await running;
  };
}
