import type { AgentProvider } from "@/shared/settings";
import { ChatIcon } from "./Icons";
import claudePath from "./provider-icons/claude.svg" with { type: "file" };
import grokPath from "./provider-icons/grok.svg" with { type: "file" };
import openaiMarkPath from "./provider-icons/openai-mark.svg" with { type: "file" };
import copilotPath from "./provider-icons/copilot-24.svg" with { type: "file" };
import opencodeDarkThemePath from "./provider-icons/opencode-logo-dark-square.svg" with { type: "file" };
import opencodeLightThemePath from "./provider-icons/opencode-logo-light-square.svg" with { type: "file" };

export type ProviderIconKind = "opencode" | "codex" | "copilot" | "claude" | "grok" | "generic";

export function getProviderIconKind(provider: AgentProvider | string): ProviderIconKind {
  if (
    provider === "opencode"
    || provider === "codex"
    || provider === "copilot"
    || provider === "claude"
    || provider === "grok"
  ) {
    return provider;
  }
  return "generic";
}

export function ProviderIcon({
  provider,
  size = "h-3.5 w-3.5",
  className = "",
}: {
  provider: AgentProvider | string;
  size?: string;
  className?: string;
}) {
  const kind = getProviderIconKind(provider);
  const imageClassName = `${size} shrink-0 object-contain ${className}`.trim();

  if (kind === "opencode") {
    return (
      <>
        <img
          className={`${imageClassName} dark:hidden`}
          src={opencodeLightThemePath}
          alt=""
          aria-hidden="true"
        />
        <img
          className={`${imageClassName} hidden dark:inline-block`}
          src={opencodeDarkThemePath}
          alt=""
          aria-hidden="true"
        />
      </>
    );
  }

  if (kind === "generic") {
    return <ChatIcon size={size} className={`shrink-0 ${className}`} />;
  }

  return (
    <img
      className={`${imageClassName} dark:invert`}
      src={
        kind === "codex"
          ? openaiMarkPath
          : kind === "claude"
            ? claudePath
            : kind === "grok"
              ? grokPath
              : copilotPath
      }
      alt=""
      aria-hidden="true"
    />
  );
}
