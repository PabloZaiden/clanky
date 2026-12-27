import { createLogger } from "@pablozaiden/webapp/server";
import { defineRoutes } from "@/platform/server";
import { ChatTotalsPageSchema, ChatTotalsQuerySchema, StatsPageSchema, StatsQuerySchema } from "@/contracts/schemas/stats";
import { chatManager } from "../core/chat-manager";
import { isDomainError } from "../domain/domain-error";
import { errorResponse, internalErrorResponse } from "./helpers";

const log = createLogger("api:stats");

function statsError(error: unknown): Response {
  if (isDomainError(error) && error.code === "invalid_stats_cursor") {
    log.warn("Invalid stats cursor");
    return errorResponse(error.code, "Invalid stats cursor", 400);
  }
  log.error("Unable to load stats", { error: String(error) });
  return internalErrorResponse(error, { error: "stats_failed", message: "Could not load stats", status: 500 });
}

export const statsRoutes = defineRoutes({
  "/api/stats/turns": {
    auth: "user", sameOrigin: "mutations", tags: ["stats"], cliPath: "stats/turns",
    description: "Finalized turns owned by the current account, by start time from inclusive (optional; omitted starts at the earliest record) to until exclusive.",
    operations: { GET: { querySchema: StatsQuerySchema, responseSchema: StatsPageSchema, automation: { policy: "read" } } },
    async GET(req) {
      const parsed = StatsQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!parsed.success) {
        log.warn("Invalid stats range");
        return errorResponse("invalid_stats_query", "Use UTC timestamps with milliseconds where until is after from.", 400);
      }
      try {
        return Response.json(await chatManager.listUsageStats(parsed.data));
      } catch (error) {
        return statsError(error);
      }
    },
  },
  "/api/stats/chats": {
    auth: "user", sameOrigin: "mutations", tags: ["stats"], cliPath: "stats/chats",
    description: "Last known cumulative token counts per owned chat, newest chats first. Not additive with turn usage.",
    operations: { GET: { querySchema: ChatTotalsQuerySchema, responseSchema: ChatTotalsPageSchema, automation: { policy: "read" } } },
    async GET(req) {
      const parsed = ChatTotalsQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!parsed.success) {
        log.warn("Invalid chat totals query");
        return errorResponse("invalid_stats_query", "Invalid chat totals query", 400);
      }
      try {
        return Response.json(await chatManager.listChatTotals(parsed.data));
      } catch (error) {
        return statsError(error);
      }
    },
  },
});
