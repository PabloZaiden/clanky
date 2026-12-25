import { useRef } from "react";
import type { WebAppDuplex } from "@pablozaiden/webapp/web";

export interface TerminalSocketState {
  terminalSocketRef: React.MutableRefObject<WebAppDuplex | null>;
  terminalReadyRef: React.MutableRefObject<boolean>;
  pendingOutputRef: React.MutableRefObject<string[]>;
  lastSentResizeRef: React.MutableRefObject<{ cols: number; rows: number } | null>;
  terminalConnectInFlightRef: React.MutableRefObject<boolean>;
}

export function useTerminalSocketState(): TerminalSocketState {
  const terminalSocketRef = useRef<WebAppDuplex | null>(null);
  const terminalReadyRef = useRef(false);
  const pendingOutputRef = useRef<string[]>([]);
  const lastSentResizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const terminalConnectInFlightRef = useRef(false);

  return {
    terminalSocketRef,
    terminalReadyRef,
    pendingOutputRef,
    lastSentResizeRef,
    terminalConnectInFlightRef,
  };
}
