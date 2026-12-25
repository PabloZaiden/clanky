import { quoteShell } from "../remote-executor/utils";
import { DEFAULT_COLOR_TERM } from "./terminal-env";

export function buildShellBootstrapCommand(directory: string): string {
  return [
    `cd ${quoteShell(directory)} || exit 1;`,
    `COLORTERM=${quoteShell(DEFAULT_COLOR_TERM)};`,
    "export COLORTERM;",
    "shell=\"${SHELL:-/bin/sh}\";",
    "exec \"$shell\" -i",
  ].join(" ");
}
