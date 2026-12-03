/**
 * Shared shell bootstrap helpers used by terminal startup commands.
 */

import { DEFAULT_COLOR_TERM } from "./terminal-env";

function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

export function buildShellBootstrapCommand(directory: string): string {
  return [
    `cd ${quoteShell(directory)} || exit 1;`,
    `COLORTERM=${quoteShell(DEFAULT_COLOR_TERM)};`,
    "export COLORTERM;",
    "shell=\"${SHELL:-/bin/sh}\";",
    "exec \"$shell\" -i",
  ].join(" ");
}
