import type { Terminal } from "@xterm/xterm";

const SHELL_EXPIRE_MS = 1500;
const TUI_EXPIRE_MS = 2000;
const MIN_PREDICT_RTT_MS = 25;
const MAX_PREDICT_CHARS = 64;
const SHELL_NAMES = new Set(["bash", "zsh", "sh", "dash", "fish", "ash", "ksh"]);

interface CellMetrics {
  offsetX: number;
  offsetY: number;
  cellWidth: number;
  cellHeight: number;
  cols: number;
  rows: number;
}

/**
 * Terminal cell width of one code point: 1 for the ASCII/Latin case the predictor
 * supports, 2 for wide (CJK, emoji), 0 for combining/zero-width, -1 for anything
 * the overlay must not guess at.
 *
 * The overlay paints a plain DOM span, so it can only be correct for single-cell
 * glyphs. Painting a wide glyph with a 1-cell `maxWidth` clips it in half, which
 * is exactly the "garbled Chinese while typing" artifact — so the predictor simply
 * stays out of the way for those.
 */
function charCells(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return -1;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200b ||
    cp === 0x200d
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Cells needed by `text` (supports single-cell ASCII and double-cell CJK), or -1 if un-predictable. */
function predictedCells(text: string): number {
  let cells = 0;
  for (const ch of text) {
    const c = charCells(ch.codePointAt(0) ?? 0);
    if (c !== 1 && c !== 2) return -1;
    cells += c;
  }
  return cells;
}

export function isInteractiveShell(fgCommand: string): boolean {
  const base = fgCommand.split("/").pop()?.replace(/^-/, "") ?? "";
  return SHELL_NAMES.has(base);
}

type Mode = "off" | "shell" | "tui";

/**
 * Mosh-style predictive local echo overlay.
 *
 * Renders keystrokes immediately at the cursor cell in a non-invasive DOM
 * layer (never mutating the xterm.js buffer) and reconciles them against the
 * real PTY output, so typing costs no round trip on a WAN link.
 *
 * Two modes:
 *  - `shell`: normal screen with an interactive shell in the foreground and
 *    tty ECHO on. Conservative: single printable chars, cursor must be at EOL,
 *    the echoed prefix must match before the ink is retired.
 *  - `tui`: alt-screen applications (pi, vim, htop, …). Raw mode means tty
 *    ECHO is off, so that flag is ignored; ink is dropped as soon as the
 *    application repaints the cursor row (which is when the real glyph lands)
 *    or after a short expiry.
 *
 * Disabled while scrolled up, for control keys, and on links fast enough that
 * the prediction would only show a double paint (RTT < 60 ms).
 */
export class LocalEchoOverlay {
  private term: Terminal;
  private readonly wrap: HTMLElement;
  private readonly el: HTMLElement;

  private mode: Mode = "off";
  private rttMs = 0;
  private predicted = "";
  // shell reconciliation state
  private baseLineText = "";
  // tui reconciliation state
  private tuiRowText = "";
  private baseRow = -1;
  private expireTimer: number | null = null;
  private metrics: CellMetrics | null = null;

  constructor(term: Terminal, wrap: HTMLElement, el: HTMLElement) {
    this.term = term;
    this.wrap = wrap;
    this.el = el;
  }

  /**
   * Session switching: the overlay is one DOM layer shared by every session's
   * xterm, so it must follow the visible one. Prediction state belongs to the
   * session that is being hidden and is dropped rather than replayed.
   */
  public setTerm(term: Terminal): void {
    if (this.term === term) return;
    this.clear();
    this.metrics = null;
    this.term = term;
  }

  public updateRtt(rttMs: number): void {
    this.rttMs = rttMs;
  }

  public updateContext(altScreen: boolean, echoEnabled: boolean, fgCommand: string): void {
    const next: Mode = altScreen
      ? "tui"
      : echoEnabled && isInteractiveShell(fgCommand)
        ? "shell"
        : "off";
    if (next !== this.mode) {
      this.clear();
      this.mode = next;
    }
  }

  public invalidateMetrics(): void {
    this.metrics = null;
    if (this.predicted.length > 0) {
      this.paint();
    }
  }

  public getPredictedLength(): number {
    return this.predicted.length;
  }

  /** Called synchronously right as user input is handed to the send queue. */
  public onUserInput(data: string): void {
    // On fast links the native paint is already instant; prediction would only
    // add a second, slightly different paint. Stay out of the way.
    if (this.mode === "off" || this.rttMs < MIN_PREDICT_RTT_MS) {
      this.clear();
      return;
    }

    if (data === "\x7f" || data === "\b") {
      if (this.predicted.length > 0) {
        this.predicted = this.predicted.slice(0, -1);
        if (this.predicted.length === 0) {
          this.clear();
        } else {
          this.armExpireTimer();
          this.paint();
        }
      }
      return;
    }

    // Control keys, escape sequences and pastes: let the real render answer.
    if (data.length === 0 || /[\x00-\x1f\x7f]/.test(data)) {
      this.clear();
      return;
    }
    // Wide (CJK/emoji) or unknown-width glyphs cannot be predicted by a plain
    // DOM span without clipping them; let the real echo paint those.
    if (predictedCells(data) < 0) {
      this.clear();
      return;
    }
    if (this.mode === "shell" && data.length !== 1) {
      this.clear();
      return;
    }

    const buf = this.term.buffer.active;
    if (this.mode === "shell" && (buf.type !== "normal" || buf.viewportY < buf.baseY)) {
      this.clear();
      return;
    }

    const absRow = buf.baseY + buf.cursorY;
    const curLine = buf.getLine(absRow);
    if (!curLine) {
      this.clear();
      return;
    }

    if (this.predicted.length === 0) {
      if (this.mode === "shell") {
        // Only start predicting at end-of-line so edits never duplicate text.
        const fullText = curLine.translateToString(true);
        const beforeCursor = curLine.translateToString(false, 0, buf.cursorX);
        if (fullText.length > beforeCursor.trimEnd().length) {
          return;
        }
        this.baseLineText = beforeCursor;
      } else {
        // Snapshot the whole cursor row: the TUI repaint will change it.
        this.tuiRowText = curLine.translateToString(true);
      }
      this.baseRow = absRow;
    } else if (absRow !== this.baseRow) {
      this.clear();
      return;
    }

    // Avoid painting past the right margin (cells, not UTF-16 units).
    const cells = predictedCells(this.predicted + data);
    if (cells < 0 || buf.cursorX + cells > this.term.cols - 1) {
      this.clear();
      return;
    }

    this.predicted = (this.predicted + data).slice(0, MAX_PREDICT_CHARS);
    this.armExpireTimer();
    this.paint();
  }

  /** Called after xterm.js finishes rendering a server output chunk. */
  public onTerminalRendered(): void {
    if (this.predicted.length === 0) return;

    const buf = this.term.buffer.active;
    if (this.mode === "shell") {
      if (buf.type !== "normal" || buf.viewportY < buf.baseY) {
        this.clear();
        return;
      }
      const absRow = buf.baseY + buf.cursorY;
      if (absRow !== this.baseRow) {
        this.clear();
        return;
      }
      const curLine = buf.getLine(absRow);
      if (!curLine) {
        this.clear();
        return;
      }
      const curText = curLine.translateToString(false, 0, buf.cursorX);
      if (!curText.startsWith(this.baseLineText)) {
        this.clear();
        return;
      }
      const echoed = curText.slice(this.baseLineText.length);
      if (echoed.length === 0) {
        // Output chunk did not echo our characters yet (e.g. control sequence).
        return;
      }
      if (this.predicted.startsWith(echoed)) {
        this.baseLineText = curText;
        this.predicted = this.predicted.slice(echoed.length);
        if (this.predicted.length === 0) {
          this.clear();
        } else {
          this.armExpireTimer();
          this.paint();
        }
      } else {
        // Server echoed something different (completion rewrite, filter, …).
        this.clear();
      }
      return;
    }

    // TUI: the application owns the screen. Drop the optimistic ink as soon as
    // the cursor row is repainted (the real glyph has landed by then).
    if (buf.type !== "alternate") {
      this.clear();
      return;
    }
    const absRow = buf.baseY + buf.cursorY;
    const curLine = buf.getLine(absRow);
    if (!curLine) {
      this.clear();
      return;
    }
    const rowText = curLine.translateToString(true);
    if (absRow !== this.baseRow || rowText !== this.tuiRowText) {
      this.clear();
    }
  }

  public clear(): void {
    this.predicted = "";
    this.baseLineText = "";
    this.tuiRowText = "";
    this.baseRow = -1;
    if (this.expireTimer !== null) {
      window.clearTimeout(this.expireTimer);
      this.expireTimer = null;
    }
    if (!this.el.classList.contains("hidden")) {
      this.el.classList.add("hidden");
      this.el.textContent = "";
    }
  }

  private armExpireTimer(): void {
    if (this.expireTimer !== null) {
      window.clearTimeout(this.expireTimer);
    }
    const ttl = this.mode === "tui" ? TUI_EXPIRE_MS : SHELL_EXPIRE_MS;
    this.expireTimer = window.setTimeout(() => {
      this.expireTimer = null;
      this.clear();
    }, ttl);
  }

  private getMetrics(): CellMetrics | null {
    if (
      this.metrics &&
      this.metrics.cols === this.term.cols &&
      this.metrics.rows === this.term.rows
    ) {
      return this.metrics;
    }
    // Scope to THIS session's xterm: every session owns its own `.xterm-screen`
    // inside the shared terminal-wrap, so a wrap-level query would measure the
    // first (possibly hidden) session's grid.
    const screen = this.term.element?.querySelector<HTMLElement>(".xterm-screen") ?? null;
    if (!screen || this.term.cols <= 0 || this.term.rows <= 0) return null;

    const wrapRect = this.wrap.getBoundingClientRect();
    const screenRect = screen.getBoundingClientRect();
    if (screenRect.width <= 0 || screenRect.height <= 0) return null;

    this.metrics = {
      offsetX: screenRect.left - wrapRect.left,
      offsetY: screenRect.top - wrapRect.top,
      cellWidth: screenRect.width / this.term.cols,
      cellHeight: screenRect.height / this.term.rows,
      cols: this.term.cols,
      rows: this.term.rows,
    };
    return this.metrics;
  }

  private paint(): void {
    if (this.predicted.length === 0) {
      this.el.classList.add("hidden");
      return;
    }
    const m = this.getMetrics();
    if (!m) {
      this.el.classList.add("hidden");
      return;
    }
    const buf = this.term.buffer.active;
    const x = m.offsetX + buf.cursorX * m.cellWidth;
    const y = m.offsetY + buf.cursorY * m.cellHeight;
    const theme = this.term.options.theme;

    this.el.textContent = this.predicted;
    this.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    this.el.style.height = `${m.cellHeight}px`;
    this.el.style.lineHeight = `${m.cellHeight}px`;
    this.el.style.fontFamily = this.term.options.fontFamily || "monospace";
    this.el.style.fontSize = `${this.term.options.fontSize || 14}px`;
    const cells = predictedCells(this.predicted);
    this.el.style.whiteSpace = "pre";
    this.el.style.maxWidth = `${Math.max(0, m.cellWidth * (cells < 0 ? 0 : cells) + 4)}px`;
    this.el.style.color = theme?.foreground || "#c0caf5";
    this.el.style.backgroundColor = theme?.background || "#131620";
    this.el.classList.remove("hidden");
  }
}
