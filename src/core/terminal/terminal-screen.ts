import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { TERMINAL_SCROLLBACK_LINES } from "@/shared/terminal-session";

const mouseEncodings = new Set([1005, 1006, 1015, 1016]);
const MAX_INCOMPLETE_SEQUENCE_LENGTH = 64 * 1024;
type EscapeState = "escape" | "csi" | "osc" | "string";

// Cells and modes do not represent the partial sequence still in the VT parser.
class IncompleteTerminalSequence {
  private readonly introducers = /[\x1b\x90\x98\x9b\x9d-\x9f]/g;
  private state?: EscapeState;
  value = "";

  advance(data: string): void {
    for (let i = 0; i < data.length; i++) {
      if (!this.state) {
        this.introducers.lastIndex = i;
        const next = this.introducers.exec(data);
        if (!next) return;
        i = next.index;
      }
      const character = data[i]!;
      const code = data.charCodeAt(i);
      if (code === 0x1b || code === 0x9b || code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
        this.state = code === 0x1b ? "escape" : code === 0x9b ? "csi" : code === 0x9d ? "osc" : "string";
        this.value = character;
      } else if (code === 0x18 || code === 0x1a || code === 0x9c || (code === 7 && this.state === "osc")) {
        this.clear();
      } else if (code < 0x20 || code === 0x7f) {
        // The emulator already executed any embedded C0 controls.
        continue;
      } else if (this.state === "escape") {
        if (this.value === "\x1b" && "[P]X^_".includes(character)) {
          this.state = character === "[" ? "csi" : character === "]" ? "osc" : "string";
          this.value += character;
        } else if (code >= 0x30) {
          this.clear();
        } else if (this.value.length < MAX_INCOMPLETE_SEQUENCE_LENGTH) {
          this.value += character;
        }
      } else if (this.state === "csi" && code >= 0x40) {
        this.clear();
      } else if (this.value.length < MAX_INCOMPLETE_SEQUENCE_LENGTH) {
        this.value += character;
      }
    }
  }

  private clear(): void {
    this.state = undefined;
    this.value = "";
  }
}

export class TerminalScreen {
  private readonly terminal = new Terminal({
    allowProposedApi: true,
    cols: 80,
    rows: 24,
    scrollback: TERMINAL_SCROLLBACK_LINES,
  });
  private readonly serializer = new SerializeAddon();
  private readonly incompleteSequence = new IncompleteTerminalSequence();
  private mouseEncoding: number | undefined;
  private cursorHidden = false;

  constructor(reply: (data: string) => void) {
    this.terminal.loadAddon(this.serializer);
    this.terminal.onData(reply);
    for (const final of ["h", "l"]) {
      this.terminal.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
        for (const param of params) {
          if (param === 25) this.cursorHidden = final === "l";
          if (typeof param === "number" && mouseEncodings.has(param)) {
            this.mouseEncoding = final === "h" ? param : undefined;
          }
        }
        return false;
      });
    }
    this.terminal.parser.registerEscHandler({ final: "c" }, () => {
      this.mouseEncoding = undefined;
      this.cursorHidden = false;
      return false;
    });
  }

  write(data: string, done: () => void): void {
    this.terminal.write(data, () => {
      this.incompleteSequence.advance(data);
      done();
    });
  }

  resize(cols: number, rows: number): void {
    this.terminal.resize(cols, rows);
  }

  snapshot() {
    const { cols, rows } = this.terminal;
    const data = this.serializer.serialize()
      + (this.mouseEncoding ? `\x1b[?${this.mouseEncoding}h` : "")
      + (this.cursorHidden ? "\x1b[?25l" : "")
      + this.incompleteSequence.value;
    return { cols, rows, data };
  }

  dispose(): void {
    this.terminal.dispose();
  }
}
