import { z } from "zod";
import type { ControlToolDefinition } from "@/contracts/schemas/control";
import { ClientPerformanceDetailSchema } from "@/shared/client-performance-stats";
import { contentReadPage, readBytes, readRevision } from "../client-sdk/collaboration/resource-read";
import { directUiAction, ControlNavigationIntentSchema } from "./control-direct-tools";
import type { ControlToolContext } from "./control-tool-context";

export const controlUiToolSchemas = {
  clanky_get_ui_state: z.object({
    section: z.literal("route").nullable().describe(
      "Snapshot section to read: pass 'route' to paginate a large route snapshot, or null for the full UI state snapshot.",
    ),
    cursor: z.string().max(4096).nullable().describe(
      "Pagination cursor returned as nextCursor when reading section 'route'. Pass null for the first page or when section is null.",
    ),
  }).strict(),
  clanky_ui_action: z.object({
    action: ControlNavigationIntentSchema,
  }).strict(),
  clanky_get_client_performance_stats: z.object({
    detail: ClientPerformanceDetailSchema.describe(
      "Detail level to read: 'summary' for aggregate counts and timings, or 'recent' for bounded individual timing samples.",
    ),
  }).strict(),
};

export const controlUiToolDescriptions = {
  clanky_get_ui_state: "Read fresh acknowledged originating-client navigation context when a browser client is attached, not authoritative entity state. Returns { status: 'unavailable', reason: 'no_originating_client' } if no browser tab is attached. Start with section: null and cursor: null; use section: 'route' and nextCursor if the snapshot is large.",
  clanky_ui_action: "Navigate or control the originating client's sidebar. open_named resolves an exact chat/workspace/host name or ID directly (pass workspace: null when not disambiguating a chat). Other actions use known canonical IDs. Returns success only after that tab acknowledges the effect. Never supplies confirmation approval.",
  clanky_get_client_performance_stats: "Only on user request, read already enabled Performance Stats from this chat turn's originating client tab. Use detail: 'summary' first; detail: 'recent' returns bounded individual timing samples. Does not enable capture. sampleCount is the retained count; discarded counts samples dropped by the capture limit.",
};

export const controlUiToolDefinitions: ControlToolDefinition[] = Object.entries(controlUiToolSchemas).map(([name, schema]) => {
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(schema, { io: "input" });
  return {
    name,
    description: controlUiToolDescriptions[name as keyof typeof controlUiToolSchemas],
    inputSchema,
  };
});

export function isControlUiToolName(name: string): name is keyof typeof controlUiToolSchemas {
  return Object.hasOwn(controlUiToolSchemas, name);
}

export async function executeControlUiTool(context: ControlToolContext, name: keyof typeof controlUiToolSchemas, input: unknown): Promise<unknown> {
  if (name === "clanky_ui_action") {
    return await directUiAction(context, controlUiToolSchemas.clanky_ui_action.parse(input).action);
  }
  if (name === "clanky_get_client_performance_stats") {
    const { detail } = controlUiToolSchemas[name].parse(input);
    const outcome = await context.options.actions.getClientPerformanceStats(detail, context.options.requestId);
    if (outcome.status !== "performance_stats") {
      return { status: "unavailable", ...(outcome.status === "failed" ? { code: outcome.code } : {}) };
    }
    const { stats } = outcome;
    if (stats.state !== "captured") return stats;
    const result = { ...stats, samples: [...stats.samples] };
    while (context.options.maxBytes !== undefined && result.samples.length > 0 && readBytes(result) > context.options.maxBytes) {
      result.samples.shift();
    }
    return result;
  }
  const { section, cursor } = controlUiToolSchemas.clanky_get_ui_state.parse(input);
  const outcome = await context.options.actions.getUiState(context.options.requestId);
  if (outcome.status !== "context") return outcome;
  if (!section && !cursor && (context.options.maxBytes === undefined || readBytes(outcome) <= context.options.maxBytes)) return outcome;
  if (!section) return { status: "context", revision: outcome.context.revision, sections: ["route"] };
  const source = outcome.context.route;
  return contentReadPage({
    source, options: { ...(cursor ? { cursor } : {}), ...(context.options.maxBytes !== undefined ? { maxBytes: context.options.maxBytes } : {}) },
    scope: readRevision(["originating_ui", section]),
  });
}
