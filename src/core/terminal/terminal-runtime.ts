import { createLogger } from "@pablozaiden/webapp/server";
import { parseTerminalOscColorQueries } from "@/shared/terminal-osc";
import { MAX_PENDING_OSC_COLOR_QUERY_BYTES } from "@/shared/terminal-palette";
import { DomainError } from "../../domain/domain-error";
import type {
  InteractiveTerminalCallbacks,
  InteractiveTerminalConnection,
  InteractiveTerminalConnectResult,
} from "./interactive-terminal-connection";
import { TerminalScreen } from "./terminal-screen";

const log = createLogger("core:terminal:runtime");
const MAX_PENDING_WRITE_BYTES = 8 * 1024 * 1024;

export interface TerminalViewer extends InteractiveTerminalCallbacks {
  onDetach(): void;
}

export type TerminalSnapshot = ReturnType<TerminalScreen["snapshot"]>;

export class TerminalRuntime {
  private readonly screen = new TerminalScreen((reply) => {
    if (!this.viewer) this.reply(reply);
  });
  private connection?: InteractiveTerminalConnection;
  private creating?: Promise<InteractiveTerminalConnection>;
  private connecting?: Promise<InteractiveTerminalConnectResult>;
  private disposal?: Promise<void>;
  private releaseViewer?: () => void;
  private viewer?: TerminalViewer;
  private connected = false;
  private stopping = false;
  private ended = false;
  private failedStartup = false;
  private pendingOsc = "";
  private readonly pendingReplies: string[] = [];
  private pendingWriteBytes = 0;
  private readonly writeBarriers = new Set<() => void>();

  constructor(
    private readonly sessionId: string,
    private readonly create: (callbacks: InteractiveTerminalCallbacks) => Promise<InteractiveTerminalConnection>,
    private readonly release: () => void,
  ) {}

  connect(): Promise<InteractiveTerminalConnectResult> {
    if (this.stopping) return Promise.reject(this.closedError());
    return this.connecting ??= this.start().catch(async (error: unknown) => {
      const failedStartup = !this.stopping;
      // The pending attach reports the startup error before closing its transport.
      if (failedStartup && this.viewer) this.detach(this.viewer);
      try {
        await this.dispose();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Terminal startup and cleanup failed.", { cause: error });
      }
      this.failedStartup = failedStartup;
      throw error;
    });
  }

  get startupFailed(): boolean {
    return this.failedStartup;
  }

  private async start(): Promise<InteractiveTerminalConnectResult> {
    const connection = await (this.creating = this.create({
      onOutput: (chunk) => {
        if (this.stopping || this.ended) return;
        const parsed = parseTerminalOscColorQueries(this.pendingOsc + chunk);
        this.pendingOsc = parsed.remainder;
        let output = parsed.visibleOutput;
        if (this.pendingOsc.length > MAX_PENDING_OSC_COLOR_QUERY_BYTES) {
          output += this.pendingOsc;
          this.pendingOsc = "";
        }
        for (const reply of parsed.replies) this.reply(reply);
        if (!output) return;
        const bytes = Buffer.byteLength(output);
        this.pendingWriteBytes += bytes;
        if (this.pendingWriteBytes > MAX_PENDING_WRITE_BYTES) {
          const error = new Error("Terminal output exceeded the emulator write buffer.");
          this.viewer?.onError?.(error);
          this.stopAfterError(error);
          return;
        }
        this.screen.write(output, () => {
          this.pendingWriteBytes -= bytes;
          if (!this.stopping) this.viewer?.onOutput(output);
        });
      },
      onClipboardCopy: (text) => this.viewer?.onClipboardCopy?.(text),
      onError: (error) => {
        if (this.connected && !this.ended && !this.stopping) {
          this.viewer?.onError?.(error);
          this.stopAfterError(error);
        }
      },
      onExit: (code, signal) => {
        this.ended = true;
        if (!this.connected) return;
        void this.afterWrites().then(async () => {
          this.viewer?.onExit?.(code, signal);
          await this.dispose();
        }).catch((error: unknown) => log.error("Terminal exit cleanup failed", {
          sessionId: this.sessionId,
          error: String(error),
        }));
      },
    }));
    this.connection = connection;
    if (this.stopping) throw this.closedError();
    const result = await connection.connect();
    if (this.stopping || this.ended) throw this.closedError();
    this.connected = true;
    for (const reply of this.pendingReplies.splice(0)) this.reply(reply);
    return result;
  }

  async attach(viewer: TerminalViewer, restore?: (snapshot: TerminalSnapshot) => void, signal?: AbortSignal): Promise<void> {
    // Take the snapshot and install its successor stream in the same parser callback.
    await new Promise<void>((resolve, reject) => {
      const attach = () => {
        if (this.stopping || this.ended) {
          reject(this.closedError());
          return;
        }
        try {
          signal?.throwIfAborted();
          if (restore) restore(this.screen.snapshot());
          this.releaseViewer?.();
          this.viewer = viewer;
          this.releaseViewer = () => {
            this.detach(viewer);
            viewer.onDetach();
          };
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      this.atWriteBoundary(attach);
    });
  }

  detach(viewer: TerminalViewer): void {
    if (this.viewer !== viewer) return;
    this.viewer = undefined;
    this.releaseViewer = undefined;
  }

  sendInput(viewer: TerminalViewer, data: string): void {
    if (this.viewer === viewer && this.connected && !this.ended) this.connection?.sendInput(data);
  }

  async resize(viewer: TerminalViewer, cols: number, rows: number): Promise<void> {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1 || cols > 1_000 || rows > 1_000) {
      throw new DomainError("terminal_resize_failed", "The terminal dimensions are outside the supported range.");
    }
    await this.afterWrites();
    if (this.viewer !== viewer || !this.connected || this.ended) return;
    this.screen.resize(cols, rows);
    await this.connection?.resize(cols, rows);
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    const firstStop = !this.stopping;
    this.stopping = true;
    this.connected = false;
    return this.disposal = Promise.resolve().then(async () => {
      if (firstStop) {
        this.releaseViewer?.();
        this.screen.dispose();
        for (const done of this.writeBarriers) done();
        this.writeBarriers.clear();
      }
      // Startup already reports a failed factory; a pending factory may still yield a connection to close.
      const connection = this.connection ?? await this.creating?.catch(() => undefined);
      await connection?.dispose();
      this.release();
    }).catch((error: unknown) => {
      this.disposal = undefined;
      throw error;
    });
  }

  waitForStartup(): Promise<unknown> | undefined {
    return this.connecting;
  }

  private afterWrites(): Promise<void> {
    return new Promise((resolve) => this.atWriteBoundary(resolve));
  }

  private atWriteBoundary(done: () => void): void {
    if (this.stopping || this.pendingWriteBytes === 0) {
      done();
      return;
    }
    this.writeBarriers.add(done);
    this.screen.write("", () => {
      if (this.writeBarriers.delete(done)) done();
    });
  }

  private reply(data: string): void {
    if (this.ended || this.stopping) return;
    if (!this.connected) {
      if (this.pendingReplies.length < 128) this.pendingReplies.push(data);
      return;
    }
    try {
      this.connection?.sendInput(data);
    } catch (error) {
      log.warn("Failed to reply to a terminal query", { sessionId: this.sessionId, error: String(error) });
    }
  }

  private stopAfterError(error: Error): void {
    log.error("Terminal runtime failed", { sessionId: this.sessionId, error: String(error) });
    void this.dispose().catch((cleanup: unknown) =>
      log.error("Terminal failure cleanup failed", { sessionId: this.sessionId, error: String(cleanup) }));
  }

  private closedError(): DomainError {
    return new DomainError("terminal_connection_closed", "The terminal connection is closed.");
  }
}
