import { createLogger } from "@pablozaiden/webapp/server";
import type { MeshTerminalServerFrame } from "@/shared/mesh-terminal";
import type { TerminalRuntime, TerminalSnapshot, TerminalViewer } from "./terminal-runtime";

type Frame = Exclude<MeshTerminalServerFrame, { type: "pong" | "terminal.error" }>;
const log = createLogger("core:terminal:view");
const RESTORE_CHUNK_CHARACTERS = 16_384;
const MAX_PENDING_OUTPUT_BYTES = 512 * 1_024;
const RESTORE_ACK_TIMEOUT_MS = 15_000;

function* terminalChunks(data: string): Iterable<string> {
  for (let offset = 0; offset < data.length;) {
    let end = offset + RESTORE_CHUNK_CHARACTERS;
    const last = data.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    yield data.slice(offset, end);
    offset = end;
  }
}

export class TerminalView {
  private readonly viewer: TerminalViewer;
  private attaching?: Promise<void>;
  private pendingAck?: { sequence: number; resolve: () => void };
  private readonly abort = new AbortController();
  private readonly pendingOutput: string[] = [];
  private pendingOutputBytes = 0;
  private ready = false;

  constructor(private readonly runtime: TerminalRuntime, private readonly transport: {
    send(frame: Frame): void;
    fail(error: unknown): void;
    close(): void;
  }) {
    this.viewer = {
      onOutput: (data) => {
        if (this.ready) {
          for (const chunk of terminalChunks(data)) this.send({ type: "terminal.output", data: chunk });
          return;
        }
        this.pendingOutputBytes += Buffer.byteLength(data);
        if (this.pendingOutputBytes > MAX_PENDING_OUTPUT_BYTES) {
          this.transport.fail(new Error("Terminal output exceeded the replay buffer."));
          return;
        }
        this.pendingOutput.push(data);
      },
      onClipboardCopy: (text) => {
        if (this.ready) this.send({ type: "terminal.clipboard", text });
      },
      onError: (error) => this.transport.fail(error),
      onExit: async (code, signal) => {
        // Replay ACKs gate both the snapshot and any output queued behind it.
        try {
          await this.attaching;
        } catch {
          // The attach caller handles cancellation and replay failures.
          return;
        }
        this.send({ type: "terminal.exit", code, signal });
      },
      onDetach: () => this.transport.close(),
    };
  }

  attach(restore: boolean): Promise<void> {
    return this.attaching = this.start(restore);
  }

  private async start(restore: boolean): Promise<void> {
    let snapshot: TerminalSnapshot | undefined;
    if (restore) await this.runtime.connect();
    this.abort.signal.throwIfAborted();
    await this.runtime.attach(this.viewer, restore ? (value) => {
      snapshot = value;
    } : undefined, this.abort.signal);
    if (this.abort.signal.aborted) {
      this.runtime.detach(this.viewer);
      return;
    }
    if (snapshot) await this.restore(snapshot);
    if (!restore) await this.runtime.connect();
    if (this.abort.signal.aborted) return;
    this.ready = true;
    for (const data of terminalChunks(this.pendingOutput.splice(0).join(""))) {
      this.send({ type: "terminal.output", data });
    }
    this.pendingOutputBytes = 0;
    this.send({ type: "terminal.ready" });
  }

  acknowledge(sequence: number): void {
    if (this.pendingAck?.sequence === sequence) this.pendingAck.resolve();
  }

  sendInput(data: string): void {
    if (this.ready) this.runtime.sendInput(this.viewer, data);
  }

  async resize(cols: number, rows: number): Promise<void> {
    if (this.ready) await this.runtime.resize(this.viewer, cols, rows);
  }

  detach(): void {
    this.abort.abort();
    this.runtime.detach(this.viewer);
    this.pendingOutput.length = 0;
  }

  private async restore({ cols, rows, data }: TerminalSnapshot): Promise<void> {
    await this.sendAndWaitForAck({ type: "terminal.restore", cols, rows, sequence: 0 });
    let sequence = 1;
    for (const chunk of terminalChunks(data)) {
      await this.sendAndWaitForAck({ type: "terminal.restore.output", data: chunk, sequence: sequence++ });
    }
  }

  private async sendAndWaitForAck(frame: Extract<Frame, { sequence: number }>): Promise<void> {
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(RESTORE_ACK_TIMEOUT_MS)]);
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
      this.pendingAck = {
        sequence: frame.sequence,
        resolve: () => {
          signal.removeEventListener("abort", aborted);
          resolve();
        },
      };
      this.send(frame);
    }).finally(() => { this.pendingAck = undefined; });
  }

  private send(frame: Frame): void {
    if (this.abort.signal.aborted) return;
    try {
      this.transport.send(frame);
    } catch (error) {
      log.debug("Failed to send terminal frame", { error: String(error) });
      this.transport.close();
    }
  }
}
