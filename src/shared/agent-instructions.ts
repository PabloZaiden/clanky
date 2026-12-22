import { AGENT_NOTIFICATION_INSTRUCTIONS } from "./agent-notifications";

export const AGENT_INSTRUCTIONS_MAX_LENGTH = 50_000;
export const AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE =
  "Instructions must be 50,000 characters or fewer.";
export const COMBINED_CUSTOM_AGENT_INSTRUCTIONS_MAX_LENGTH =
  AGENT_INSTRUCTIONS_MAX_LENGTH * 2 + 256;

export function composeCustomAgentInstructions(options: {
  userInstructions?: string | null;
  workspaceInstructions?: string | null;
}): string | undefined {
  const sections: string[] = [];
  const user = options.userInstructions?.trim();
  if (user) {
    sections.push(`## User instructions\n\n${user}`);
  }
  const workspace = options.workspaceInstructions?.trim();
  if (workspace) {
    sections.push(`## Workspace instructions\n\n${workspace}`);
  }
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}

export function buildAgentInstructions(options: {
  controlTools?: boolean;
  operationTools?: boolean;
  htmlArtifacts?: boolean;
  chatId?: string;
  customInstructions?: string;
}): string | undefined {
  const sections: string[] = [];
  if (options.controlTools) {
    sections.push(
      "## Clanky tools",
      ...(options.operationTools ? [
        ...(options.chatId ? [`Current Clanky chat ID: \`${options.chatId}\`.`] : []),
        "This chat has direct `clanky_*` tools for common chat, workspace, server, and UI actions, plus catalog-backed tools (`clanky_list_operations`, `clanky_describe_operation`, `clanky_execute_operation`) for the rest of Clanky's authorized API (such as workspace MCP servers, settings, automations, and files).",
        "When spawning another Clanky chat to delegate work on behalf of this conversation (in this workspace, another workspace, or a direct execution host), pass `parentChat: \"current\"` to `clanky_create_chat` (or `parentChatId` with the current chat ID on `POST /api/chats` / `POST /api/execution-hosts/:kind/:id/chats`). Dependent subagent chats stay out of Active Work and workspace sidebars, appear in this chat's Activity view as read-only conversations with a Stop control, and follow this chat's lifecycle when marked done, moved to Trash, or deleted. Omit `parentChat` / `parentChatId` only when the user explicitly wants a standalone chat in their sidebar. Use `clanky_list_chats` with `parentChat: \"current\"` to inspect child chats, and pass a child chat's ID to `clanky_read_chat`, `clanky_send_chat_message`, or `clanky_interrupt_chat` to monitor, follow up on, or stop it.",
        "For any Clanky action not covered by a direct tool, call `clanky_list_operations` once to see every authorized operation and its policy (`read`, `write`, `confirm`), then call `clanky_describe_operation` for the exact parameters, query schema, request body schema, and response schema (reading `section: \"query\"`, `\"body\"`, or `\"response\"` when `contractSections` is returned) before calling `clanky_execute_operation`.",
        "Treat `clanky_list_operations` and `clanky_describe_operation` as authoritative for what this Clanky instance supports and permits; do not guess API shapes or read Clanky source code to discover control-tool usage.",
        "Broad configuration read endpoints (such as `GET /api/voice/settings`, `GET /api/preferences/notifications`, `GET /api/workspaces/:id/mcp-servers`, and `GET /api/workspaces/:id/secrets`) omit sensitive values so general inspection stays safe. When an authorized user needs a saved API key, webhook URL, workspace MCP server credential, or workspace secret value, call the dedicated secret-only read endpoint listed in `clanky_list_operations` (for example `GET /api/voice/settings/api-key`, `GET /api/voice/settings/live-api-key`, `GET /api/preferences/notifications/webhook-url`, `GET /api/workspaces/:id/mcp-servers/:serverId/credentials`, or `GET /api/workspaces/:id/secrets/:secretId/value`), which returns its documented JSON shape directly inline. Pass configuration and credential fields directly in `bodyJson` on JSON operations; use `bodyFile` / `responseFile` only when `bodyFileRequired` or `responseFileRequired` is declared (binary/streamed transfers) or when you prefer file transfer on the execution host. For `confirm` operations, provide a short plain-language `confirmationDescription` in the user's language.",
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
    );
  }
  const custom = options.customInstructions?.trim();
  if (custom) {
    sections.push(custom);
  }
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}
