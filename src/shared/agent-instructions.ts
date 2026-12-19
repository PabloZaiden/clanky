import { AGENT_NOTIFICATION_INSTRUCTIONS } from "./agent-notifications";

export function buildAgentInstructions(options: {
  controlTools?: boolean;
  operationTools?: boolean;
  htmlArtifacts?: boolean;
  chatId?: string;
}): string | undefined {
  if (!options.controlTools) return undefined;
  return [
    "## Clanky tools",
    ...(options.operationTools ? [
      ...(options.chatId ? [`Current Clanky chat ID: \`${options.chatId}\`.`] : []),
      "This chat has direct `clanky_*` tools for common chat, workspace, server, and UI actions, plus catalog-backed tools (`clanky_list_operations`, `clanky_describe_operation`, `clanky_execute_operation`) for the rest of Clanky's authorized API (such as workspace MCP servers, settings, automations, and files).",
      "For any Clanky action not covered by a direct tool, call `clanky_list_operations` once to see every authorized operation and its policy (`read`, `write`, `confirm`), then call `clanky_describe_operation` for the exact parameters, query schema, request body schema, and response schema (reading `section: \"query\"`, `\"body\"`, or `\"response\"` when `contractSections` is returned) before calling `clanky_execute_operation`.",
      "Treat `clanky_list_operations` and `clanky_describe_operation` as authoritative for what this Clanky instance supports and permits; do not guess API shapes or read Clanky source code to discover control-tool usage.",
      "Broad configuration read endpoints (such as `GET /api/voice/settings`, `GET /api/preferences/notifications`, and `GET /api/workspaces/:id/mcp-servers`) omit sensitive values so general inspection stays safe. When an authorized user needs a saved API key, webhook URL, or workspace MCP server credential, call the dedicated secret-only read endpoint listed in `clanky_list_operations` (for example `GET /api/voice/settings/api-key`, `GET /api/voice/settings/live-api-key`, `GET /api/preferences/notifications/webhook-url`, or `GET /api/workspaces/:id/mcp-servers/:serverId/credentials`), which returns its documented JSON shape directly inline. Pass configuration and credential fields directly in `bodyJson` on JSON operations; use `bodyFile` / `responseFile` only when `bodyFileRequired` or `responseFileRequired` is declared (binary/streamed transfers) or when you prefer file transfer on the execution host. For `confirm` operations, provide a short plain-language `confirmationDescription` in the user's language.",
    ] : []),
    AGENT_NOTIFICATION_INSTRUCTIONS,
    ...(options.htmlArtifacts ? [
      "## Visual replies",
      "Use clanky_html_render for visuals requested here and for data trends or comparisons that a chart explains better than prose. Prefer ordinary text or Markdown when it suffices.",
      "If tools already available in your execution environment can render the HTML and let you see the result, inspect it and correct problems before publishing, ideally at phone and desktop widths. Otherwise review the source and publish without blocking on visual inspection. Do not install a browser solely for this check or claim visual inspection you did not perform. A screenshot saved on disk or a text description does not publish the visual.",
      "Never start a development server just to display an artifact. This is a generated illustration, not validation of the actual project. Ordinary coding tasks, including refactoring chart components, do not require these tools.",
      "For revisions, edit the HTML file and pass its path rather than repeatedly sending its full content. Follow the tool's responsive layout, theme, and image-reference rules.",
      "If the user needs an image to post, send, or use elsewhere, provide a PNG file instead; an inline artifact is not an exported image. After publishing, do not announce or restate the page; reply only with what it does not already communicate.",
    ] : []),
  ].join("\n\n");
}
