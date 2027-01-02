import { AGENT_NOTIFICATION_INSTRUCTIONS } from "./agent-notifications";
import type { ChatAgentBundle, ChatAgentProfile } from "./agent-profile";
import type { ChatConfig } from "./chat";

export function composeCustomAgentInstructions(options: {
  userInstructions?: string | null;
  workspaceInstructions?: string | null;
  automationContext?: ChatConfig["automationContext"];
  agentProfile?: Pick<ChatAgentProfile, "name" | "description">;
  agentBundle?: Pick<ChatAgentBundle, "prompt" | "contextSections" | "inheritInstructions"> | null;
}): string | undefined {
  const sections: string[] = [];
  const inherit = options.agentBundle?.inheritInstructions !== false;
  if (inherit) {
    const user = options.userInstructions?.trim();
    if (user) {
      sections.push(`## User instructions\n\n${user}`);
    }
    const workspace = options.workspaceInstructions?.trim();
    if (workspace) {
      sections.push(`## Workspace instructions\n\n${workspace}`);
    }
  }
  if (options.agentBundle) {
    const header = options.agentProfile?.name
      ? `## Agent instructions (${options.agentProfile.name})`
      : "## Agent instructions";
    const promptText = options.agentBundle.prompt?.trim();
    if (promptText) {
      sections.push(`${header}\n\n${promptText}`);
    }
    if (options.agentBundle.contextSections && options.agentBundle.contextSections.length > 0) {
      const rendered = options.agentBundle.contextSections
        .map((section) => `### ${section.label}\n\n${section.content}`)
        .join("\n\n");
      sections.push(`## Preloaded context\n\n${rendered}`);
    }
  }
  const custom = sections.join("\n\n");
  if (!options.automationContext) return custom || undefined;

  const origin = JSON.stringify(options.automationContext).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  const prefix = "Opened from Clanky automation: ";
  const suffix = custom ? `\n\n${custom}` : "";
  return prefix + origin + suffix;
}

export const AGENT_MARKDOWN_MEDIA_INSTRUCTIONS =
  "You can embed images and videos (`.mp4`, `.m4v`, `.webm`) from the execution host inline in Markdown replies using Markdown image syntax with an absolute file path (for example `![screenshot](/abs/path/image.png)` or `![demo](/abs/path/video.mp4)`). Referenced files load live from the host while they exist on disk.";

export function buildAgentInstructions(options: {
  controlTools?: boolean;
  operationTools?: boolean;
  htmlArtifacts?: boolean;
  baseSkills?: boolean;
  chatId?: string;
  customInstructions?: string;
}): string | undefined {
  const sections: string[] = [];
  if (options.controlTools) {
    sections.push(
      "## Clanky tools",
      ...(options.operationTools ? [
        ...(options.chatId ? [`Current Clanky chat ID: \`${options.chatId}\`.`] : []),
        ...(options.baseSkills !== false ? [
          "Load the worker's `clanky` skill for Clanky actions and `clanky-automations` for automations. Names may have a `clanky:` prefix.",
        ] : []),
        "Use only authorized tools. For actions without a direct tool use `clanky_list_operations` and `clanky_describe_operation` before `clanky_execute_operation`. Never guess contracts or infer them from source. Delegate with `parentChat: \"current\"` unless the user requests a standalone chat.",
      ] : []),
      AGENT_NOTIFICATION_INSTRUCTIONS,
      AGENT_MARKDOWN_MEDIA_INSTRUCTIONS,
      ...(options.htmlArtifacts ? [
        "Use clanky_html_render for requested inline visuals and charts that explain data better than prose. Follow the `clanky` skill. Never start a development server or install a browser solely to preview an artifact.",
      ] : []),
    );
  } else {
    sections.push("## Clanky replies", AGENT_MARKDOWN_MEDIA_INSTRUCTIONS);
  }
  const custom = options.customInstructions?.trim();
  if (custom) {
    sections.push(custom);
  }
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}
