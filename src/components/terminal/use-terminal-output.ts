/**
 * Hooks for writing terminal output.
 */

import { useCallback } from "react";
import type { Terminal } from "@xterm/xterm";
import { createLogger } from "@pablozaiden/webapp/web";
import {
  MAX_PENDING_TERMINAL_OUTPUT_CHARACTERS,
  MAX_PENDING_TERMINAL_OUTPUT_CHUNKS,
} from "./terminal-constants";

const log = createLogger("terminal-output");

interface UseTerminalOutputParams {
  pendingOutputRef: React.MutableRefObject<string[]>;
  terminalRef: React.MutableRefObject<Terminal | null>;
  terminalReadyRef: React.MutableRefObject<boolean>;
}

export function useTerminalOutput({
  pendingOutputRef,
  terminalRef,
  terminalReadyRef,
}: UseTerminalOutputParams) {
  const writeTerminalOutput = useCallback((nextVisibleOutput: string) => {
    if (!terminalRef.current || !terminalReadyRef.current) {
      const pending = pendingOutputRef.current;
      pending.push(nextVisibleOutput);
      let characters = pending.reduce((total, chunk) => total + chunk.length, 0);
      let truncated = false;
      while (pending.length > MAX_PENDING_TERMINAL_OUTPUT_CHUNKS || characters > MAX_PENDING_TERMINAL_OUTPUT_CHARACTERS) {
        characters -= pending.shift()!.length;
        truncated = true;
      }
      if (truncated) log.warn("Old terminal output was truncated before the renderer became available.");
      return;
    }

    terminalRef.current.write(nextVisibleOutput);
  }, [pendingOutputRef, terminalReadyRef, terminalRef]);

  const flushPendingOutput = useCallback(() => {
    if (!terminalRef.current || !terminalReadyRef.current || pendingOutputRef.current.length === 0) {
      return;
    }
    for (const chunk of pendingOutputRef.current) {
      terminalRef.current.write(chunk);
    }
    pendingOutputRef.current = [];
  }, [pendingOutputRef, terminalReadyRef, terminalRef]);

  return { writeTerminalOutput, flushPendingOutput };
}
