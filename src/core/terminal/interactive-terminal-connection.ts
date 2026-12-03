/**
 * Transport-neutral interactive terminal connection contract.
 */

export interface InteractiveTerminalCallbacks {
  onOutput: (chunk: string) => void;
  onClipboardCopy?: (text: string) => void;
  onExit?: (code: number | null, signal: string | null) => void;
  onError?: (error: Error) => void;
}

export interface InteractiveTerminalConnection {
  connect(): Promise<void>;
  sendInput(data: string): void;
  resize(cols: number, rows: number): Promise<void>;
  dispose(): Promise<void>;
}
