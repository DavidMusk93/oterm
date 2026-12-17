import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { copyTextToClipboard } from "./clipboard";

/**
 * Font stack used by terminals created from now on. The app sets this to the
 * chosen family before the first view is built (see web/src/fonts.ts); existing
 * views are switched with `OtermView.setFontFamily`.
 */
let defaultFontFamily =
  '"oterm mono jb", "JetBrains Mono", "Fira Code", "SF Mono", Menlo, Monaco, Consolas, monospace';

export function setDefaultFontFamily(stack: string): void {
  defaultFontFamily = stack;
}

export const THEMES: Record<string, ITheme> = {
  tokyo: {
    background: "#131620",
    foreground: "#c0caf5",
    cursor: "#7aa2f7",
    cursorAccent: "#131620",
    selectionBackground: "rgba(122, 162, 247, 0.30)",
    black: "#15161e",
    red: "#f7768e",
    green: "#9ece6a",
    yellow: "#e0af68",
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#7dcfff",
    white: "#a9b1d6",
    brightBlack: "#414868",
    brightRed: "#f7768e",
    brightGreen: "#9ece6a",
    brightYellow: "#e0af68",
    brightBlue: "#7aa2f7",
    brightMagenta: "#bb9af7",
    brightCyan: "#7dcfff",
    brightWhite: "#c0caf5",
  },
  catppuccin: {
    background: "#1e1e2e",
    foreground: "#cdd6f4",
    cursor: "#f5e0dc",
    cursorAccent: "#1e1e2e",
    selectionBackground: "rgba(137, 180, 250, 0.28)",
    black: "#45475a",
    red: "#f38ba8",
    green: "#a6e3a1",
    yellow: "#f9e2af",
    blue: "#89b4fa",
    magenta: "#f5c2e7",
    cyan: "#94e2d5",
    white: "#bac2de",
    brightBlack: "#585b70",
    brightRed: "#f38ba8",
    brightGreen: "#a6e3a1",
    brightYellow: "#f9e2af",
    brightBlue: "#89b4fa",
    brightMagenta: "#f5c2e7",
    brightCyan: "#94e2d5",
    brightWhite: "#a6adc8",
  },
  dracula: {
    background: "#1e1f29",
    foreground: "#f8f8f2",
    cursor: "#ff79c6",
    cursorAccent: "#1e1f29",
    selectionBackground: "rgba(189, 147, 249, 0.32)",
    black: "#21222c",
    red: "#ff5555",
    green: "#50fa7b",
    yellow: "#f1fa8c",
    blue: "#bd93f9",
    magenta: "#ff79c6",
    cyan: "#8be9fd",
    white: "#f8f8f2",
    brightBlack: "#6272a4",
    brightRed: "#ff6e6e",
    brightGreen: "#69ff94",
    brightYellow: "#ffffa5",
    brightBlue: "#d6acff",
    brightMagenta: "#ff92df",
    brightCyan: "#a4ffff",
    brightWhite: "#ffffff",
  },
  gruvbox: {
    background: "#1d2021",
    foreground: "#ebdbb2",
    cursor: "#fe8019",
    cursorAccent: "#1d2021",
    selectionBackground: "rgba(254, 128, 25, 0.28)",
    black: "#282828",
    red: "#cc241d",
    green: "#98971a",
    yellow: "#d79921",
    blue: "#458588",
    magenta: "#b16286",
    cyan: "#689d6a",
    white: "#a89984",
    brightBlack: "#928374",
    brightRed: "#fb4934",
    brightGreen: "#b8bb26",
    brightYellow: "#fabd2f",
    brightBlue: "#83a598",
    brightMagenta: "#d3869b",
    brightCyan: "#8ec07c",
    brightWhite: "#ebdbb2",
  },
  light: {
    background: "#fdf6e3",
    foreground: "#586e75",
    cursor: "#268bd2",
    cursorAccent: "#fdf6e3",
    selectionBackground: "rgba(38, 139, 210, 0.22)",
    black: "#073642",
    red: "#dc322f",
    green: "#859900",
    yellow: "#b58900",
    blue: "#268bd2",
    magenta: "#d33682",
    cyan: "#2aa198",
    white: "#eee8d5",
    brightBlack: "#002b36",
    brightRed: "#cb4b16",
    brightGreen: "#586e75",
    brightYellow: "#657b83",
    brightBlue: "#839496",
    brightMagenta: "#6c71c4",
    brightCyan: "#93a1a1",
    brightWhite: "#fdf6e3",
  },
};

export interface ScrollState {
  atBottom: boolean;
  linesAbove: number;
}

/**
 * Renderer policy.
 *
 * Default: DOM renderer. This reverses the earlier WebGL-everywhere
 * default, which was chosen when scrolling repainted the whole grid per
 * step through tmux copy-mode (449 mutations / 8 steps DOM vs 55 WebGL).
 * Scrolling no longer works that way — local-first scrolling is native
 * compositor scrollTop (zero row rebuilds either way) and server-mode
 * reports are clock-paced — while *streaming* (agy executing at ~20
 * redraws/s) makes WebGL the jitter source: every redraw re-uploads
 * dirty glyph rows to the texture atlas, measured at 167 longtasks /
 * 12.3s of main-thread time in 15s where DOM had zero (same workload,
 * ?gl=0 vs default). DOM degrades gracefully because the browser's own
 * text layout is heavily cached. WebGL remains available via ?gl=1.
 *
 * Override with ?gl=1 / ?gl=0 (the query string wins and is not persisted).
 */
export function wantsWebgl(): boolean {
  try {
    const q = new URLSearchParams(location.search).get("gl");
    if (q === "1") return true;
    if (q === "0") return false;
  } catch {
    // ignore malformed query strings
  }
  try {
    if (localStorage.getItem(GL_DISABLED_KEY) === "1") return false;
  } catch {
    // private mode / storage disabled: DOM default stands
  }
  return false;
}

const GL_DISABLED_KEY = "oterm_gl_disabled";
/**
 * Smallest font a followed pane grid may be reduced to so that the WHOLE grid
 * stays on screen. Nothing resizes the session for it — the alternative would be
 * clipping (losing the right-hand columns) or blank space (following a narrower
 * grid than the window), and text that is too small is still better than either.
 * Only a grid that cannot be shown even at this size is reported to the human.
 */
const ADOPT_MIN_FONT = 8;
/** Same ceiling as the font-size control (`setFontSize` clamps at 24). */
const FONT_SIZE_MAX = 24;

export interface TerminalCallbacks {
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onAck: (endSeq: bigint, byteCount: number) => void;
  onOpenSearch: () => void;
  onScrollStateChange: (state: ScrollState) => void;
  transformStickyModifiers: (data: string) => string;
  onKeyDown?: (ev: KeyboardEvent) => boolean;
  onRendered?: () => void;
  /** Output overlapped our resume offset (or was replayed twice): ask the server
   *  for an authoritative screen instead of appending contradictory bytes. */
  onResyncNeeded?: () => void;
  onLayoutChanged?: () => void;
  onCopyFeedback?: (ok: boolean, label?: string) => void;
  onSelectionChange?: (hasSelection: boolean) => void;
  onMobileKeyboardChange?: (open: boolean) => void;
  /**
   * While following another viewer's grid, the font hit its floor and the grid
   * still does not fit: the client should switch to per-client rendering.
   */
  onGridUnfit?: () => void;
}

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export class OtermView {
  public readonly term: Terminal;
  private readonly fitAddon = new FitAddon();
  private readonly searchAddon = new SearchAddon();
  private readonly serializeAddon = new SerializeAddon();
  private webglAddon: WebglAddon | null = null;
  private webglLosses = 0;
  private webglRecoveryTimer: number | null = null;
  private readonly container: HTMLElement;
  private readonly callbacks: TerminalCallbacks;
  /// Session isolation: every session owns its own xterm instance. Only the
  /// visible one may hold the GPU renderer (browsers cap WebGL contexts), so
  /// the hidden views fall back to the DOM renderer until they are shown.
  private rendererActive: boolean;
  private readonly webglDesired: boolean;
  private resizeTimer: number | null = null;
  private resizeObserver: ResizeObserver;
  private lastAtBottom: boolean | null = null;
  private lastLinesAbove = -1;
  private scrollRaf: number | null = null;
  private viewportEl: HTMLElement | null = null;
  private lastCols = 0;
  private lastRows = 0;
  private readonly coarsePointer = window.matchMedia("(pointer: coarse)").matches;
  private writeQueue: Array<{ data: Uint8Array; endSeq: bigint; totalBytes: number; isLast: boolean }> = [];
  private adoptingGrid = false;
  /// Keyboard-closed container box for the current width (touch devices only).
  /// The soft keyboard and the mobile URL bar shrink only the VISIBLE area;
  /// the session grid is the window's stable geometry, so neither the PTY nor
  /// a mirror renderer is renegotiated on every keyboard/URL-bar toggle.
  private stableBox = { width: 0, height: 0 };
  /// Last container height seen (cached so the render path never forces layout).
  private windowHeight = 0;
  /// How far the painted grid is shifted up to keep the live prompt visible
  /// while the container is shorter than the session grid (soft keyboard open).
  private windowShift = 0;
  private inFlightWrites = 0;
  /// Monotonic epoch bumped on every session switch so callbacks from an
  /// outgoing session's in-flight `term.write()` never fire for the new tab.
  private sessionEpoch = 0;
  /// Highest byte offset already applied to the buffer. A chunk that ends at or
  /// before it is a duplicate (dropped); one that *overlaps* it means our resume
  /// offset disagreed with the server, so the screen is resynced instead.
  private appliedSeq = 0n;
  /// A full-screen replacement waiting for the parser to drain. Applying it while
  /// earlier bytes are still queued would let those bytes land *after* the reset
  /// and append a duplicate copy of the old screen.
  /// True once the buffer holds an authoritative replica of the *current*
  /// session (snapshot/cache paint completed). Gates scroll-preservation
  /// across fullReset snapshots: a fresh session switch starts at the
  /// bottom, a same-session resync (reconnect, geometry adopt) keeps the
  /// reading position the user had.
  private scrollPreserveOk = false;
  /// Reading position stashed before a geometry change: xterm's own
  /// reflow during adoptGrid changes scrollBackLines() before the resync
  /// snapshot arrives, so the fullReset must restore this pre-reflow value.
  private stashedScrollBack = -1;
  private pendingReset: { data: Uint8Array; endSeq: bigint } | null = null;
  /// The font size the user chose; adopting a pane grid may shrink below it but
  /// never grows past it (see fitGridToViewport).
  private preferredFontSize: number;
  private readonly defaultFontSize: number;
  private readonly fontStorageKey: string;
  /// While true the grid belongs to the pane (another device / the smallest
  /// attached viewer): fit only the font, never re-negotiate cols/rows.
  private followingGrid = false;
  /// Font size the visible grid had to shrink to (0 = preferred size is in use).
  private adoptedFontSize = 0;
  private pumpScheduled = false;
  /// Bumped on every byte xterm.js hands to the PTY. Together with the text of
  /// the last emission this lets the helper-textarea fallback decide, per input
  /// event, whether xterm already delivered that text (see
  /// hardenHelperTextarea). Content is compared, not just the counter: xterm
  /// may legitimately emit once from keydown/keypress and again while handling
  /// the same keystroke's `input` event, and the fallback must not add a third.
  private dataSeq = 0;
  /// `dataSeq` at the end of the previous keystroke/insertion — the baseline an
  /// emission of the CURRENT keystroke is measured against.
  private emitSeqSeen = 0;
  private lastEmitText = "";
  private mobileKeyboardOpen = false;
  private suppressBlurSync = false;
  private lastOsc52Text = "";
  private lastOsc52AtMs = 0;
  private helperTextarea: HTMLTextAreaElement | null = null;

  constructor(container: HTMLElement, callbacks: TerminalCallbacks, opts?: { webgl?: boolean }) {
    this.container = container;
    this.callbacks = callbacks;
    this.webglDesired = opts?.webgl !== false;
    this.rendererActive = true;

    this.defaultFontSize = this.coarsePointer ? 16 : 14;
    this.fontStorageKey = this.coarsePointer ? "oterm_font_size_mobile" : "oterm_font_size";
    const rawSavedFont = Number(localStorage.getItem(this.fontStorageKey) || String(this.defaultFontSize));
    // Recover cleanly if an earlier build corrupted the stored font size to < 12px
    const savedFont = Number.isFinite(rawSavedFont) && rawSavedFont >= 12 ? rawSavedFont : this.defaultFontSize;
    if (rawSavedFont < 12) {
      try {
        localStorage.setItem(this.fontStorageKey, String(this.defaultFontSize));
      } catch {
        // ignore
      }
    }
    this.preferredFontSize = Math.min(24, Math.max(10, savedFont));
    document.documentElement.style.setProperty("--warp-font-size", `${this.preferredFontSize}px`);
    const savedTheme = localStorage.getItem("oterm_theme") || "tokyo";

    this.term = new Terminal({
      allowProposedApi: true,
      cursorBlink: !this.coarsePointer,
      cursorStyle: "bar",
      // Every glyph must advance exactly the cells the terminal reserves for it
      // (Latin 1, CJK 2): see web/fonts/build-font.py. A font that disagrees
      // paints gaps, or ink over the neighbouring cell and off the right edge.
      fontFamily: defaultFontFamily,
      fontSize: Math.min(24, Math.max(10, savedFont)),
      lineHeight: 1.22,
      // Mobile: a long scrollback is the main memory/GC pressure source on a
      // phone, and 50k lines of DOM rows is pure jank. Desktop keeps depth.
      scrollback: this.coarsePointer ? 8000 : 50000,
      // Smooth-scroll animation on a touch device fights the finger; disable it.
      smoothScrollDuration: this.coarsePointer ? 0 : 90,
      // Most modern terminals (and pi's palette) expect bold text to keep its
      // hue instead of being remapped to the bright ANSI variant.
      drawBoldTextInBrightColors: false,
      macOptionIsMeta: true,
      rightClickSelectsWord: true,
      theme: THEMES[savedTheme] ?? THEMES.tokyo,
    });

    this.term.loadAddon(this.fitAddon);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";
    this.term.loadAddon(new WebLinksAddon());
    this.term.loadAddon(this.searchAddon);
    this.term.loadAddon(this.serializeAddon);
    this.installOsc52Handler();

    this.term.open(container);
    if (this.webglDesired && wantsWebgl()) {
      this.enableWebGL();
    }
    this.hardenHelperTextarea();
    this.installKeyHandlers();

    this.term.onData((data) => {
      this.dataSeq++;
      this.lastEmitText = data;
      const transformed = this.callbacks.transformStickyModifiers(data);
      this.callbacks.onInput(transformed);
    });

    this.term.onSelectionChange(() => {
      this.callbacks.onSelectionChange?.(this.term.hasSelection());
    });

    this.term.onBinary((data) => {
      this.dataSeq++;
      this.lastEmitText = data;
      this.callbacks.onInput(data);
    });

    this.term.onScroll(() => {
      this.emitScrollState();
    });

    // The render path re-anchors the visible window whenever the cursor or the
    // reading position moves (see syncWindowAnchor); it is pure arithmetic off
    // cached metrics, and it only touches the DOM when the shift changes.
    this.term.onRender(() => this.syncWindowAnchor());

    this.resizeObserver = new ResizeObserver(() => {
      // The soft keyboard shrinks the container now, while the debounced fit
      // waits ~320 ms for the animation to settle. Anchor immediately: for that
      // window the prompt would otherwise sit outside the visible area.
      this.windowHeight = this.container.getBoundingClientRect().height;
      this.syncWindowAnchor();
      this.scheduleFit();
    });
    this.resizeObserver.observe(container);
    this.fitNow();
  }

  private enableWebGL(): void {
    if (this.webglAddon || !this.webglDesired || !this.rendererActive) return;
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        webgl.dispose();
        this.webglAddon = null;
        this.webglLosses += 1;
        // Repaint immediately with the DOM renderer: never leave a blank canvas.
        try {
          this.term.refresh(0, Math.max(0, this.term.rows - 1));
        } catch {
          // ignore
        }
        if (this.webglLosses >= 4) {
          // Repeated rapid losses in this session: stay on DOM renderer for
          // now without permanently poisoning localStorage across reloads.
          return;
        }
        this.scheduleWebglRecovery(1500);
      });
      this.term.loadAddon(webgl);
      this.webglAddon = webgl;
    } catch {
      // Canvas/GPU unavailable (blocklist, OOM): the DOM renderer stays in charge.
      this.webglAddon = null;
    }
  }

  /** Retries the GPU renderer once, but only while the page is visible. */
  private scheduleWebglRecovery(delayMs: number): void {
    if (this.webglRecoveryTimer !== null) return;
    this.webglRecoveryTimer = window.setTimeout(() => {
      this.webglRecoveryTimer = null;
      if (document.visibilityState === "visible" && !this.webglAddon && wantsWebgl()) {
        this.enableWebGL();
      }
    }, delayMs);
  }

  /** Re-acquire the GPU renderer when coming back from backgrounding. */
  public handleVisibility(visible: boolean): void {
    if (!visible) return;
    if (!this.webglAddon && this.webglLosses < 2 && this.rendererActive && this.webglDesired && wantsWebgl()) {
      this.enableWebGL();
    }
  }

  /**
   * Session switching hook: only the visible session owns the GPU renderer.
   * A hidden view keeps its buffer, scroll position and terminal modes; it
   * merely drops the WebGL context so N sessions cannot exhaust the browser's
   * context limit. Showing it again re-attaches the renderer and repaints.
   */
  public setRendererActive(active: boolean): void {
    if (this.rendererActive === active) return;
    this.rendererActive = active;
    if (!active) {
      if (this.webglRecoveryTimer !== null) {
        window.clearTimeout(this.webglRecoveryTimer);
        this.webglRecoveryTimer = null;
      }
      try {
        this.webglAddon?.dispose();
      } catch {
        // ignore
      }
      this.webglAddon = null;
      return;
    }
    if (this.webglDesired && wantsWebgl()) this.enableWebGL();
    this.refreshScreen();
  }

  /**
   * Switches the terminal font stack (Maple / JetBrains / system), re-measures
   * the cell and re-fits. All shipped families share the 0.6 em cell, so this
   * changes glyph shapes without changing the grid.
   */
  public setFontFamily(stack: string): void {
    if (this.term.options.fontFamily === stack) return;
    this.term.options.fontFamily = stack;
    this.lastCols = 0;
    this.lastRows = 0;
    if (this.followingGrid) this.fitFontToGrid(this.term.cols);
    this.fitNow();
    this.refreshScreen();
    this.callbacks.onLayoutChanged?.();
  }

  /**
   * The webfont arrived (or changed): xterm measured its cell against the
   * fallback font, so re-measure and re-fit. Only real metric changes trigger a
   * resize, so calling this when nothing changed is free.
   */
  public handleFontsChanged(): void {
    const before = this.cellCssSize()?.width ?? 0;
    // Re-assigning the family makes xterm's char-size service measure again.
    const fam = this.term.options.fontFamily;
    this.term.options.fontFamily = `${fam} `;
    this.term.options.fontFamily = fam;
    const after = this.cellCssSize()?.width ?? 0;
    if (Math.abs(after - before) < 0.01) return;
    this.lastCols = 0;
    this.lastRows = 0;
    if (this.followingGrid) this.fitFontToGrid(this.term.cols);
    this.fitNow();
    this.refreshScreen();
  }

  /** Repaint the whole viewport (after being display:none or un-hidden). */
  public refreshScreen(): void {
    try {
      this.term.refresh(0, Math.max(0, this.term.rows - 1));
    } catch {
      // ignore
    }
    this.emitScrollState();
  }

  /** The `.xterm-screen` element of THIS session (never another one's). */
  public screenElement(): HTMLElement | null {
    return this.container.querySelector<HTMLElement>(".xterm-screen");
  }

  /**
   * Restores a stored reading position (lines above the bottom) after the view
   * is shown. Deferred two frames because un-hiding re-lays the viewport, and
   * recomputed at paint time so output that arrived in between is accounted for.
   * Also stashed for the next fullReset snapshot: an evicted session is rebuilt
   * from scratch, so the position must survive the repaint that paints it.
   */
  public restoreScrollBack(lines: number): void {
    if (lines <= 0) return;
    // Consumed by the next fullReset snapshot (evicted session rebuild).
    this.stashedScrollBack = lines;
    const epoch = this.sessionEpoch;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (epoch !== this.sessionEpoch) return;
        const buf = this.term.buffer.active;
        if (buf.baseY <= 0) return;
        try {
          this.term.scrollToLine(Math.max(0, buf.baseY - lines));
        } catch {
          // ignore
        }
      })
    );
  }

  private hardenHelperTextarea(): void {
    const ta = this.container.querySelector("textarea.xterm-helper-textarea");
    if (ta instanceof HTMLTextAreaElement) {
      this.helperTextarea = ta;
      ta.setAttribute("autocorrect", "off");
      ta.setAttribute("autocapitalize", "off");
      ta.setAttribute("autocomplete", "off");
      ta.setAttribute("spellcheck", "false");
      // 16px prevents iOS Safari from auto-zooming the viewport on focus.
      ta.style.fontSize = "16px";

      // Mobile-only read/write separation: keep the hidden xterm textarea
      // readOnly + inputMode="none" unless explicitly unlocked via the bottom
      // ⌨ button. This prevents xterm.js's own synthetic mousedown->focus()
      // from ever popping up the soft keyboard during swipes or scroll-stops.
      if (this.coarsePointer) {
        ta.readOnly = true;
        ta.inputMode = "none";
        ta.addEventListener("blur", () => {
          if (this.suppressBlurSync) return;
          if (this.mobileKeyboardOpen) {
            this.mobileKeyboardOpen = false;
            ta.readOnly = true;
            ta.inputMode = "none";
            this.callbacks.onMobileKeyboardChange?.(false);
          }
        });
      }

      // ---- Soft-keyboard commit fallback (digits, letters, punctuation) ----
      // xterm.js 5.5.0 only accepts a text commit in `_inputEvent` when
      // `(!e.composed || !this._keyDownSeen)`. Any keyup that never fires (keys
      // the IME owns, an abortive focus change, a tap the keyboard handles
      // natively) leaves `_keyDownSeen` true for the rest of the session, and
      // from then on every soft-keyboard commit
      // — input(inputType="insertText", composed=true) with no keydown/keyup
      // for that keystroke — is silently dropped. Measured on a phone-style
      // event stream: digits, `#`, `，` all vanished; the same hole is what
      // xterm's own CompositionHelper comment calls “a non-composition
      // character (eg. numbers and punctuation) was pressed when the IME was
      // active”. Until xterm fixes it, deliver the text ourselves whenever
      // xterm did NOT deliver it for this insertion.
      //
      // Accounting: `dataSeq` counts xterm emissions and the keydown-capture
      // baseline (`emitSeqSeen`) marks the start of the current keystroke, so
      // “this keystroke was already delivered” means “xterm emitted this exact
      // text since that baseline”. A plain counter comparison is not enough:
      // xterm emits from keydown/keypress for desktop keys AND while handling
      // the same keystroke's `input` event, and an unrelated emission (focus
      // reports) must never suppress a soft-keyboard commit.
      //
      // The textarea is rewound to its value at keystroke start instead of
      // being cleared (the old non-ASCII-only workaround cleared it): xterm's
      // deferred CompositionHelper textarea-diff treats a shrinking value as
      // Backspace and fired a DEL after every rescued character, so CJK
      // punctuation arrived followed by a backspace.
      let composing = false;
      let taValueAtKeydown = "";
      ta.addEventListener("compositionstart", () => {
        composing = true;
      });
      ta.addEventListener("compositionend", () => {
        composing = false;
      });
      // Capture phase on the container: this runs BEFORE xterm's listener on
      // the textarea, and the textarea value still holds the pre-insertion
      // text (browsers insert it as part of the input event).
      this.container.addEventListener(
        "keydown",
        () => {
          taValueAtKeydown = ta.value;
          this.emitSeqSeen = this.dataSeq;
        },
        true
      );
      ta.addEventListener("input", (ev: Event) => {
        if (composing) return;
        const ie = ev as InputEvent;
        if (ie.isComposing) return;
        const insert = ie.inputType === "insertText" || ie.inputType === "insertFromComposition";
        const erase = ie.inputType === "deleteContentBackward";
        if (!insert && !erase) return;
        const data = erase ? "\x7f" : ie.data;
        if (!data) return;
        // xterm delivered exactly this for the current keystroke (from keydown,
        // keypress or its own input handler): it owns the keystroke, never
        // double-send.
        if (this.dataSeq !== this.emitSeqSeen && this.lastEmitText === data) {
          this.emitSeqSeen = this.dataSeq;
          return;
        }
        this.emitSeqSeen = this.dataSeq;
        ta.value = taValueAtKeydown;
        const transformed = this.callbacks.transformStickyModifiers(data);
        this.callbacks.onInput(transformed);
      });
    }
  }

  private installKeyHandlers(): void {
    this.term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.type !== "keydown") return true;
      // Never intercept IME composition keys (Chinese/Japanese/Korean input methods)
      if (ev.isComposing || ev.keyCode === 229) return true;

      // Ctrl+Shift+F -> Open scrollback search
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "f") {
        ev.preventDefault();
        this.callbacks.onOpenSearch();
        return false;
      }

      // Ctrl+Shift+C -> Copy selection (or recent OSC 52 tmux copy)
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "c") {
        const sel = this.term.getSelection() || this.getRecentOsc52();
        if (sel) {
          void copyTextToClipboard(sel).then((ok) => {
            this.callbacks.onCopyFeedback?.(ok, "Copied selection");
          });
        }
        ev.preventDefault();
        return false;
      }

      // Smart Ctrl+C / Cmd+C: copy if xterm selection exists, or Cmd+C copies recent
      // tmux OSC 52 selection inside a user gesture; Ctrl+C without xterm selection sends SIGINT.
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "c") {
        if (this.term.hasSelection()) {
          const sel = this.term.getSelection();
          if (sel) {
            void copyTextToClipboard(sel).then((ok) => {
              this.callbacks.onCopyFeedback?.(ok, "Copied selection");
            });
            this.term.clearSelection();
          }
          ev.preventDefault();
          return false;
        }
        if (ev.metaKey) {
          const osc = this.getRecentOsc52();
          if (osc) {
            void copyTextToClipboard(osc).then((ok) => {
              this.callbacks.onCopyFeedback?.(ok, "Copied");
            });
            ev.preventDefault();
            return false;
          }
        }
      }

      // Ctrl+Shift+V -> Bracketed paste
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "v") {
        ev.preventDefault();
        this.pasteFromClipboard();
        return false;
      }

      // Ctrl+= / Ctrl+- / Ctrl+0 -> Font zoom
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
        if (ev.key === "=" || ev.key === "+") {
          ev.preventDefault();
          this.adjustFontSize(1);
          return false;
        }
        if (ev.key === "-") {
          ev.preventDefault();
          this.adjustFontSize(-1);
          return false;
        }
        if (ev.key === "0") {
          ev.preventDefault();
          this.setFontSize(this.defaultFontSize);
          return false;
        }
      }

      if (this.callbacks.onKeyDown) {
        return this.callbacks.onKeyDown(ev);
      }

      return true;
    });
  }

  public async pasteFromClipboard(): Promise<void> {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      // Use xterm's native paste() so bracketed paste (\x1b[200~...\x1b[201~),
      // CRLF normalization, and escape sanitization are handled identically to Ctrl+V/Cmd+V.
      this.term.paste(text);
    } catch {
      // Clipboard permission denied
    }
  }

  /**
   * Resets all session-scoped parser/queue state before switching to another
   * tab so queued slices, callbacks, or higher `appliedSeq` from the outgoing
   * session can never bleed into or suppress output for the incoming session.
   */
  public resetForSession(initialSeq = 0n): void {
    this.sessionEpoch += 1;
    this.scrollPreserveOk = false;
    this.stashedScrollBack = -1;
    this.writeQueue.length = 0;
    this.pendingReset = null;
    this.inFlightWrites = 0;
    this.appliedSeq = initialSeq;
    this.lastAtBottom = null;
    this.lastLinesAbove = -1;
    try {
      this.term.reset();
    } catch {
      // ignore
    }
    this.emitScrollState();
  }

  /**
   * Scrolls to a buffer line after the post-write viewport sync settles.
   * A scrollToLine issued inside a term.write callback is overwritten by
   * xterm's next-frame DOM<->buffer viewport sync (measured: viewport
   * snaps back to line 0 after a fullReset snapshot). Deferring two
   * frames lets that sync land first; the scroll then sticks (animated).
   */
  private scrollToLineAfterPaint(line: number): void {
    const epoch = this.sessionEpoch;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (epoch !== this.sessionEpoch) return;
        try {
          this.term.scrollToLine(line);
        } catch {
          // ignore
        }
      })
    );
  }

  /**
   * Paints a cached **server snapshot** (the exact bytes the server sends for a
   * full reset) and restores the reading position. Because it is server-authored
   * and stored with its own `end_seq`, resuming with a delta from that offset is
   * exact by construction.
   */
  public restoreSnapshot(data: Uint8Array, scrollBack = 0, seq = 0n): void {
    this.resetForSession(seq);
    if (!data || data.length === 0) return;
    const epoch = this.sessionEpoch;
    try {
      this.term.write(data, () => {
        if (epoch !== this.sessionEpoch) return;
        this.scrollPreserveOk = true;
        if (scrollBack <= 0) return;
        const buf = this.term.buffer.active;
        this.scrollToLineAfterPaint(Math.max(0, buf.baseY - scrollBack));
      });
    } catch {
      // A corrupt cache must never break the session: the next snapshot wins.
    }
  }

  /**
   * True when nothing is queued or being parsed. Serializing only in this state
   * guarantees the snapshot describes exactly the bytes already acknowledged —
   * otherwise a cached screen can contain more than its recorded offset and the
   * delta replayed after it duplicates those lines.
   */
  public get isIdle(): boolean {
    return this.writeQueue.length === 0 && this.inFlightWrites === 0;
  }

  /** Byte offset of the newest output applied to the buffer. */
  public get lastAppliedSeq(): bigint {
    return this.appliedSeq;
  }

  /** Lines currently scrolled up from the bottom (0 = live view). */
  public scrollBackLines(): number {
    const buf = this.term.buffer.active;
    return Math.max(0, buf.baseY - buf.viewportY);
  }

  /** Remember the reading position across an impending geometry change. */
  public stashScrollPosition(): void {
    this.stashedScrollBack = this.scrollBackLines();
  }

  public writeChunk(data: Uint8Array, endSeq: bigint, fullReset = false): void {
    const SLICE_SIZE = 32 * 1024;
    if (fullReset && !this.isIdle) {
      // Order matters: a replacement may only be applied on a quiet parser.
      this.pendingReset = { data, endSeq };
      window.requestAnimationFrame(() => this.applyPendingReset());
      return;
    }
    if (fullReset) this.pendingReset = null;
    const startSeq = endSeq - BigInt(data.length);
    if (!fullReset) {
      if (endSeq <= this.appliedSeq) {
        // Exactly what we already have: never draw it twice.
        return;
      }
      if (startSeq < this.appliedSeq) {
        // Partial overlap: we cannot splice bytes we already drew, and appending
        // would duplicate the overlapping tail. Converge from a snapshot instead.
        this.callbacks.onResyncNeeded?.();
        return;
      }
    }
    let preserveSb = 0;
    if (fullReset) {
      // Preserve bracketed paste mode across fullReset so multi-line paste never breaks
      const hadBracketedPaste = this.term.modes.bracketedPasteMode;
      // Same-session resync (reconnect / geometry adopt by the other
      // device): remember the reading position before the reset so the
      // fresh snapshot lands where the user was scrolled, not at the
      // bottom. Fresh session switches have scrollPreserveOk=false and
      // correctly start at the live bottom.
      if (this.stashedScrollBack >= 0) {
        preserveSb = this.stashedScrollBack;
        this.stashedScrollBack = -1;
      } else if (this.scrollPreserveOk) preserveSb = this.scrollBackLines();
      // Drop any stale queued slices when converging to a fresh collapsed snapshot
      this.writeQueue.length = 0;
      this.term.reset();
      if (hadBracketedPaste) {
        this.term.write("\x1b[?2004h");
      }
    }

    this.appliedSeq = endSeq;
    // Fast path for interactive typing, small chunks, AND fullReset snapshots:
    // write atomically in one shot so a reconnect/snapshot never flashes blank
    // or tears across multiple animation frames.
    if (fullReset || (this.writeQueue.length === 0 && data.length <= SLICE_SIZE)) {
      const len = data.length;
      const epoch = this.sessionEpoch;
      this.inFlightWrites += 1;
      this.term.write(data, () => {
        if (epoch !== this.sessionEpoch) return;
        this.inFlightWrites = Math.max(0, this.inFlightWrites - 1);
        if (fullReset) {
          this.scrollPreserveOk = true;
          if (preserveSb > 0) {
            const buf = this.term.buffer.active;
            this.scrollToLineAfterPaint(Math.max(0, buf.baseY - preserveSb));
          }
        }
        this.callbacks.onAck(endSeq, len);
        this.emitScrollState();
        this.callbacks.onRendered?.();
      });
      return;
    }

    // Adaptive frame-budgeted chunked rendering for large bursts/snapshots:
    // prevents main-thread jank and keeps input responsive at 60fps.
    const totalBytes = data.length;
    for (let offset = 0; offset < totalBytes; offset += SLICE_SIZE) {
      const end = Math.min(offset + SLICE_SIZE, totalBytes);
      const isLast = end >= totalBytes;
      this.writeQueue.push({
        data: data.subarray(offset, end),
        endSeq,
        totalBytes: isLast ? totalBytes : 0,
        isLast,
      });
    }
    this.schedulePump();
  }

  private applyPendingReset(): void {
    const pending = this.pendingReset;
    if (!pending) return;
    if (!this.isIdle) {
      window.requestAnimationFrame(() => this.applyPendingReset());
      return;
    }
    this.pendingReset = null;
    if (this.pendingReset) return;
    this.writeChunk(pending.data, pending.endSeq, true);
  }

  private schedulePump(): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    window.requestAnimationFrame(() => {
      this.pumpScheduled = false;
      this.pumpWriteQueue();
    });
  }

  private pumpWriteQueue(): void {
    if (this.writeQueue.length === 0) return;
    const epoch = this.sessionEpoch;
    // Pump ONE slice (up to 32 KiB) per animation frame and wait for xterm's
    // async parser callback before scheduling the next frame. Previously a
    // synchronous while-loop drained the entire queue into xterm in <1ms,
    // causing multi-frame stalls on large snapshots/bursts.
    const item = this.writeQueue.shift()!;
    const hasMore = this.writeQueue.length > 0;
    this.inFlightWrites += 1;
    this.term.write(item.data, () => {
      if (epoch !== this.sessionEpoch) return;
      this.inFlightWrites = Math.max(0, this.inFlightWrites - 1);
      if (item.isLast) {
        this.callbacks.onAck(item.endSeq, item.totalBytes);
        this.emitScrollState();
        this.callbacks.onRendered?.();
      }
      if (hasMore || this.writeQueue.length > 0) {
        this.schedulePump();
      }
    });
  }

  /** CSS cell size as xterm actually lays the grid out (null while unmeasured). */
  private cellCssSize(): { width: number; height: number } | null {
    const core = (this.term as unknown as {
      _core?: {
        _renderService?: {
          dimensions?: { css?: { cell?: { width: number; height: number } } };
        };
      };
    })._core;
    const cell = core?._renderService?.dimensions?.css?.cell;
    if (cell && cell.width > 0 && cell.height > 0) return cell;
    // Fallback: derive from the rendered screen (one cell = screen / cols).
    const screen = this.screenElement();
    if (screen && this.term.cols > 0 && this.term.rows > 0) {
      const r = screen.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return { width: r.width / this.term.cols, height: r.height / this.term.rows };
      }
    }
    return null;
  }

  /**
   * Cell width per font-size pixel, from a measurement taken while the current
   * font size is in effect. Cell width tracks the font size linearly for the
   * same stack, so one measurement predicts every candidate size — and unlike
   * reading xterm's cell after `options.fontSize = n`, it never mixes a new
   * size with a stale measurement.
   */
  private cellWidthPerPx(): number | null {
    const cell = this.cellCssSize();
    if (!cell) return null;
    const current = this.term.options.fontSize || this.preferredFontSize;
    return cell.width / Math.max(1, current);
  }

  /** True when the grid currently drawn is entirely inside the container. */
  public gridFitsContainer(): boolean {
    const cell = this.cellCssSize();
    const rect = this.container.getBoundingClientRect();
    if (!cell || rect.width <= 0) return true;
    return this.term.cols * cell.width <= rect.width + 0.5;
  }

  /** Columns this container can show at the given font size (analytically). */
  private colsAtFontSize(fontSize: number): number {
    const rect = this.container.getBoundingClientRect();
    const perPx = this.cellWidthPerPx();
    if (!perPx || rect.width <= 0) return this.term.cols;
    return Math.floor(rect.width / (perPx * fontSize));
  }

  /**
   * Can this device actually display `cols` columns without hiding the right
   * edge behind `overflow:hidden`?
   *
   * A clipped grid is not a cosmetic issue: the terminal then paints only its
   * left part, so every line silently loses its tail ("the right side swallows
   * characters"). The font may shrink to keep a wide pane grid visible, but
   * only down to the same floor the font slider allows — below that the glyphs
   * are not text anymore, so shrinking cannot be the answer.
   */
  public canDisplayGrid(cols: number): boolean {
    return this.colsAtFontSize(this.adoptFloorFont()) >= cols;
  }

  /**
   * Smallest font a wide adopted grid is allowed to cost: never below the
   * legibility floor, and never above what the human actually chose (a 10 px
   * preference stays 10 px). Shrinking past this is worse UX than simply fitting
   * the session to the narrowest screen, so `canDisplayGrid` fails there.
   */
  private adoptFloorFont(): number {
    return Math.min(ADOPT_MIN_FONT, this.preferredFontSize);
  }

  /**
   * Adopts another active viewer's grid (`cols` x `rows`).
   *
   * First-principles rule: font size belongs to the human + device, NEVER to
   * another device's column count. A wide pane grid is shown at the preferred
   * font when it fits; when it does not, the font is reduced only as far as the
   * font slider's floor, so the whole grid stays visible instead of the right
   * columns being clipped. When even the floor cannot show the grid, the caller
   * must claim the grid instead (`canDisplayGrid` is false) — see the caller in
   * `onSessionInfo`.
   */
  public adoptGrid(cols: number, rows: number): void {
    if (cols < 2 || rows < 1) return;
    this.adoptingGrid = true;
    try {
      if (this.term.options.fontSize !== this.preferredFontSize) {
        this.term.options.fontSize = this.preferredFontSize;
      }
      if (this.term.cols !== cols || this.term.rows !== rows) {
        this.term.resize(cols, rows);
      }
      this.fitFontToGrid(cols);
    } finally {
      this.adoptingGrid = false;
    }
    this.lastCols = this.term.cols;
    this.lastRows = this.term.rows;
    this.callbacks.onLayoutChanged?.();
    this.syncWindowAnchor();
  }

  /**
   * Zooms the font so `cols` x `rows` exactly fills this container.
   *
   * While the grid belongs to another viewer it can be narrower than this window
   * (blank space on the right) or wider (clipped columns). Clipping loses text;
   * blank space wastes the screen. The one operation that fixes both without
   * touching the session — and therefore without reflowing anyone else's tmux
   * pane — is changing this device's font: shrink until the whole grid fits,
   * grow until it fills. Nothing outside [floor, 24 px] is allowed, so a grid
   * that would need unreadable text is reported instead of silently mangled.
   */
  public fitFontToGrid(cols: number): void {
    const rect = this.container.getBoundingClientRect();
    const box = this.stableBoxOf(rect);
    const cell = this.cellCssSize();
    if (!cell || rect.width <= 0 || box.height <= 0) return;
    const rows = Math.max(1, this.term.rows);
    const current = this.term.options.fontSize || this.preferredFontSize;
    // Cell size tracks the font size linearly for one stack; measure once.
    const widthPerPx = cell.width / Math.max(1, current);
    const heightPerPx = cell.height / Math.max(1, current);
    const byWidth = box.width / (widthPerPx * Math.max(2, cols));
    const byHeight = box.height / (heightPerPx * rows);
    const floor = this.adoptFloorFont();
    const size = Math.max(floor, Math.min(FONT_SIZE_MAX, Math.floor(Math.min(byWidth, byHeight))));
    if (size !== this.term.options.fontSize) this.term.options.fontSize = size;
    this.adoptedFontSize = size !== this.preferredFontSize ? size : 0;

    // Exact check once xterm has re-measured: the analytic fit is linear, the
    // real cell can round up. Only ever shrinks, and never past the floor.
    const epoch = this.sessionEpoch;
    requestAnimationFrame(() => {
      if (epoch !== this.sessionEpoch) return;
      const box = this.container.getBoundingClientRect();
      if (box.width <= 0) return;
      let s2 = this.term.options.fontSize || this.preferredFontSize;
      let guard = 0;
      while (s2 > floor && guard < 40) {
        const c = this.cellCssSize();
        if (!c) break;
        if (this.term.cols * c.width <= box.width + 0.5) break;
        s2 -= 1;
        this.term.options.fontSize = s2;
        guard += 1;
      }
      if (guard > 0) this.adoptedFontSize = s2 !== this.preferredFontSize ? s2 : 0;
    });
  }

  /** True when the visible grid had to be font-shrunk to stay fully visible. */
  public get isFontShrunkForGrid(): boolean {
    return this.adoptedFontSize > 0;
  }

  /** Called when this client starts/stops following another active viewer's grid. */
  public setFollowingPane(following: boolean): void {
    this.followingGrid = following;
  }

  public gridSize(): { cols: number; rows: number } {
    return { cols: this.term.cols, rows: this.term.rows };
  }

  /**
   * The window's stable (keyboard-closed) box for the current width.
   *
   * On touch devices the visual viewport shrinks when the soft keyboard opens
   * and when the browser's URL bar expands. Treating those transient heights as
   * a geometry change is what made the phone terminal flip rows (and re-render
   * the whole mirror frame, or resize the pane) on every keyboard toggle. The
   * grid therefore locks to the largest height seen at this width and only
   * recalibrates when the width changes (rotation) or the window grows.
   * Desktop pointers keep the exact box: a dragged window is a real resize.
   */
  private stableBoxOf(rect: DOMRect): { width: number; height: number } {
    if (!this.coarsePointer) return { width: rect.width, height: rect.height };
    const s = this.stableBox;
    if (s.width === 0 || Math.abs(rect.width - s.width) > 24) {
      this.stableBox = { width: rect.width, height: rect.height };
    } else if (rect.height > s.height) {
      s.height = rect.height;
    }
    return this.stableBox;
  }

  /**
   * Keyboard shrink keeps the grid; make sure the live bottom stays on screen
   * when the human was already reading the bottom.
   */
  private keepCursorVisible(box: { height: number }, rect: DOMRect): void {
    if (box.height <= rect.height + 1) return;
    const b = this.term.buffer.active;
    if (b.viewportY >= b.baseY) this.term.scrollToBottom();
  }

  /**
   * Keeps the live prompt inside the visible area when the grid is TALLER than
   * the container (soft keyboard open, or the URL bar taking a bite).
   *
   * The session grid is this window's stable geometry: opening the keyboard
   * never renegotiates the PTY (tmux reflow on every keyboard toggle is what
   * mangles TUI panes), so the painted grid overflows the shrunken container.
   * xterm anchors the rows to the container's TOP, so the overflow is clipped at
   * the bottom — exactly the rows the human is typing on. The focused helper
   * textarea (`cursorY` row) then lives hundreds of pixels below the visual
   * viewport: Android can reveal nothing (no scrollable ancestor) so the typing
   * line is simply invisible, and iOS pans the whole fixed layout up to bring
   * the caret into view, dragging the prompt under the topbar while the header
   * leaves the screen.
   *
   * So shift the painted grid up by its overflow instead, and clip the TOP: the
   * visible window then ends with the live prompt just above the keyboard.
   * Bounded to the live prompt row, so a short buffer keeps its rows at the top
   * (no blank gap under the prompt). Flicking into history holds the current
   * shift, because then the window's first rows are what the reader is looking
   * at and the caret is not on screen to anchor to.
   */
  private syncWindowAnchor(containerHeight = this.windowHeight): void {
    const screenEl = this.screenElement();
    if (!screenEl) return;
    const cell = this.cellCssSize();
    const b = this.term.buffer.active;
    let shift = 0;
    if (cell && containerHeight > 0 && this.term.rows > 0) {
      const overflow = this.term.rows * cell.height - containerHeight;
      if (overflow > 0 && b.viewportY >= b.baseY) {
        shift = Math.min(
          Math.max(0, (b.cursorY + 1) * cell.height - containerHeight),
          overflow
        );
      } else if (overflow > 0) {
        // Reading history with the IME up: hold the last shift. Re-deriving it
        // from the (now off-screen) caret would teleport the buffer by the whole
        // grid overflow on the first line of a flick.
        shift = Math.min(this.windowShift, overflow);
      }
    }
    const rounded = Math.round(shift);
    if (rounded === this.windowShift) return;
    this.windowShift = rounded;
    const transform = rounded > 0 ? `translateY(${-rounded}px)` : "";
    screenEl.style.transform = transform;
    // Overlays xterm positions in the same coordinate space must move with it.
    const root = screenEl.parentElement;
    for (const sel of [".xterm-selection", ".xterm-decoration-container"]) {
      const overlay = root?.querySelector<HTMLElement>(sel);
      if (overlay) overlay.style.transform = transform;
    }
    // The ghost text / completion popup / local echo are positioned from the
    // screen's top-left: they cache it, so tell them the origin moved.
    this.callbacks.onLayoutChanged?.();
  }

  public scheduleFit(): void {
    if (this.resizeTimer !== null) {
      window.clearTimeout(this.resizeTimer);
    }
    // Mobile soft-keyboard animations fire visualViewport/ResizeObserver
    // 10-20 times over ~280ms. Wait for the animation to settle before running
    // fitAddon.fit() + OP_RESIZE so the PTY/tmux only reflows ONCE cleanly.
    const delayMs = this.coarsePointer ? 320 : 60;
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = null;
      this.fitNow();
    }, delayMs);
  }

  public fitNow(): { cols: number; rows: number } {
    // A hidden/zero-sized container (backgrounded tab, sheet transition, iOS
    // keyboard animation) must never negotiate a degenerate PTY grid.
    const rect = this.container.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 24) {
      return { cols: this.term.cols, rows: this.term.rows };
    }
    this.windowHeight = rect.height;
    const box = this.stableBoxOf(rect);
    if (this.adoptingGrid) {
      return { cols: this.term.cols, rows: this.term.rows };
    }
    if (this.followingGrid) {
      // The grid belongs to the active window: never negotiate it locally, but
      // the font must keep ALL of it visible whenever this window changes size.
      // Returning early here (the old behaviour) left a window that was made
      // narrower showing its left part only — every line silently lost its tail.
      this.fitFontToGrid(this.term.cols);
      if (!this.gridFitsContainer()) this.callbacks.onGridUnfit?.();
      this.keepCursorVisible(box, rect);
      this.syncWindowAnchor(rect.height);
      return { cols: this.term.cols, rows: this.term.rows };
    }
    if (this.term.options.fontSize !== this.preferredFontSize) {
      this.term.options.fontSize = this.preferredFontSize;
    }
    // We are the size owner again: the grid is ours, so the font goes back to
    // the human's choice (any shrink made while following no longer applies).
    this.adoptedFontSize = 0;
    try {
      // FitAddon subtracts a phantom ~14px desktop scrollbar width even on
      // mobile (where scrollbars are 0px overlay), leaving an ugly blank strip
      // on the right edge. Compute exact cols/rows from container width/height
      // when cell metrics are available, falling back to fitAddon.fit().
      const core = (this.term as unknown as {
        _core?: {
          _renderService?: {
            dimensions?: { css?: { cell?: { width: number; height: number } } };
          };
        };
      })._core;
      const cell = core?._renderService?.dimensions?.css?.cell;
      if (cell && cell.width > 0 && cell.height > 0) {
        const targetCols = Math.max(2, Math.floor(box.width / cell.width));
        const targetRows = Math.max(1, Math.floor(box.height / cell.height));
        if (this.term.cols !== targetCols || this.term.rows !== targetRows) {
          this.term.resize(targetCols, targetRows);
        }
      } else {
        this.fitAddon.fit();
      }
    } catch {
      // Container might be hidden during layout transition
    }
    const cols = this.term.cols;
    const rows = this.term.rows;
    // Only propagate a real size change: every RESIZE tears down/reflows the
    // PTY (tmux re-layout, full repaint). Re-fitting to the same grid on each
    // visualViewport event is pure churn and reads as "frequent re-render".
    if (cols !== this.lastCols || rows !== this.lastRows) {
      this.lastCols = cols;
      this.lastRows = rows;
      this.callbacks.onResize(cols, rows);
      this.callbacks.onLayoutChanged?.();
    }
    this.keepCursorVisible(box, rect);
    this.syncWindowAnchor(rect.height);
    return { cols, rows };
  }

  public setTheme(name: string): void {
    const theme = THEMES[name];
    if (!theme) return;
    this.term.options.theme = theme;
    // The WebGL renderer caches glyphs tinted with the old palette.
    this.webglAddon?.clearTextureAtlas();
    localStorage.setItem("oterm_theme", name);
    const root = document.documentElement.style;
    const isLight = name === "light";
    document.documentElement.dataset.theme = name;
    document.documentElement.classList.toggle("theme-light", isLight);
    root.setProperty("--term-bg", theme.background || "#131620");
    root.setProperty("--term-fg", theme.foreground || "#c0caf5");
    root.setProperty("--block-bg", isLight ? "#f5eedc" : "color-mix(in srgb, var(--term-bg) 86%, var(--term-fg) 14%)");
    root.setProperty("--block-head-bg", isLight ? "#eee8d5" : "color-mix(in srgb, var(--term-bg) 80%, var(--term-fg) 20%)");
    root.setProperty("--block-elevated", isLight ? "#fdf6e3" : "color-mix(in srgb, var(--term-bg) 92%, var(--term-fg) 8%)");
    root.setProperty("--block-border", isLight ? "rgba(88, 110, 117, 0.22)" : "color-mix(in srgb, var(--term-fg) 14%, transparent)");
    root.setProperty("--block-border-strong", isLight ? "rgba(88, 110, 117, 0.36)" : "color-mix(in srgb, var(--term-fg) 24%, transparent)");
    root.setProperty("--block-muted", isLight ? "#657b83" : "color-mix(in srgb, var(--term-fg) 56%, var(--term-bg) 44%)");
    root.setProperty("--block-accent", theme.blue || "#7aa2f7");
    root.setProperty("--block-green", theme.green || "#9ece6a");
    root.setProperty("--block-amber", theme.yellow || "#e0af68");
    root.setProperty("--block-red", theme.red || "#f7768e");
    const palette = [
      theme.black, theme.red, theme.green, theme.yellow,
      theme.blue, theme.magenta, theme.cyan, theme.white,
      theme.brightBlack, theme.brightRed, theme.brightGreen, theme.brightYellow,
      theme.brightBlue, theme.brightMagenta, theme.brightCyan, theme.brightWhite,
    ];
    palette.forEach((c, idx) => {
      if (c) root.setProperty(`--ansi-${idx}`, c);
    });
    try {
      this.term.refresh(0, Math.max(0, this.term.rows - 1));
    } catch {
      // ignore
    }
    this.callbacks.onLayoutChanged?.();
  }

  public adjustFontSize(delta: number): number {
    const current = this.term.options.fontSize ?? this.defaultFontSize;
    return this.setFontSize(current + delta);
  }

  public setFontSize(size: number): number {
    const clamped = Math.min(24, Math.max(10, size));
    this.preferredFontSize = clamped;
    this.term.options.fontSize = clamped;
    // While following someone else's grid, a larger font must not push the
    // right-hand columns out of view again: re-fit down to what still fits.
    if (this.followingGrid) this.fitFontToGrid(this.term.cols);
    document.documentElement.style.setProperty("--warp-font-size", `${clamped}px`);
    try {
      localStorage.setItem(this.fontStorageKey, String(clamped));
    } catch {
      // ignore
    }
    this.fitNow();
    return clamped;
  }

  public searchNext(query: string, opts: { regex: boolean; caseSensitive: boolean }): void {
    if (!query) {
      this.searchAddon.clearDecorations();
      return;
    }
    this.searchAddon.findNext(query, {
      regex: opts.regex,
      caseSensitive: opts.caseSensitive,
      incremental: false,
    });
  }

  public searchPrev(query: string, opts: { regex: boolean; caseSensitive: boolean }): void {
    if (!query) return;
    this.searchAddon.findPrevious(query, {
      regex: opts.regex,
      caseSensitive: opts.caseSensitive,
    });
  }

  public clearSearch(): void {
    this.searchAddon.clearDecorations();
  }

  /** The `.xterm-viewport` scroll container (cached; xterm creates it once in open()). */
  private getViewportElement(): HTMLElement | null {
    if (!this.viewportEl) {
      this.viewportEl = this.container.querySelector<HTMLElement>(".xterm-viewport");
    }
    return this.viewportEl;
  }

  /**
   * True when finger scrolling can be served entirely from the local xterm
   * buffer: the normal (non-alternate) buffer has scrollback to move through.
   * Alt-screen TUIs have no local scrollback, so touch there must fall back
   * to SGR wheel reports for the application/tmux.
   */
  public localScrollAvailable(): boolean {
    return this.term.buffer.active === this.term.buffer.normal;
  }

  /**
   * Scrolls the local viewport by `px` (positive = toward newer lines/live).
   * This is exactly what xterm's own touch handler does when the terminal is
   * not in mouse-tracking mode (`viewport.scrollTop <+= delta>`) — the same
   * DOM scroll a desktop wheel performs — so the compositor moves through
   * lines already in the buffer with zero network round-trips.
   * Returns the pixels actually applied (0 at either boundary).
   */
  public scrollLocalByPx(px: number): number {
    const vp = this.getViewportElement();
    if (!vp || px === 0) return 0;
    const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const before = vp.scrollTop;
    const next = Math.min(max, Math.max(0, before + px));
    if (next !== before) {
      vp.scrollTop = next;
      // Setting scrollTop from script does not reliably reach xterm's onScroll,
      // and the history pill is driven by that state: a finger scroll used to
      // leave the pill hidden (so "jump to latest" had nothing to tap).
      this.emitScrollState();
    }
    return next - before;
  }

  /** One screenful up (-1) or down (+1), animated. */
  public scrollPage(direction: -1 | 1): void {
    const cell = this.cellCssSize();
    const vp = this.getViewportElement();
    if (!cell || !vp) return;
    const page = Math.max(1, this.term.rows - 2) * cell.height;
    this.scrollLocalSmoothBy(direction * page, 200);
  }

  /** Smooth (rAF) version used by the pill's page buttons. */
  public scrollLocalSmoothBy(px: number, durationMs = 180): void {
    const vp = this.getViewportElement();
    if (!vp || px === 0) return;
    const start = vp.scrollTop;
    const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const target = Math.min(max, Math.max(0, start + px));
    if (target === start) return;
    const t0 = performance.now();
    const step = () => {
      const t = Math.min(1, (performance.now() - t0) / durationMs);
      // ease-out: fast start, gentle landing, like a native list fling
      const ease = 1 - (1 - t) * (1 - t);
      const next = start + (target - start) * ease;
      if (Math.abs(next - vp.scrollTop) > 0.5) {
        vp.scrollTop = next;
        this.emitScrollState();
      }
      if (t < 1) window.requestAnimationFrame(step);
      else this.emitScrollState();
    };
    window.requestAnimationFrame(step);
  }

  public localAtTop(): boolean {
    const vp = this.getViewportElement();
    return !!vp && vp.scrollTop <= 0;
  }

  public localAtBottom(): boolean {
    const vp = this.getViewportElement();
    return !!vp && vp.scrollTop >= vp.scrollHeight - vp.clientHeight - 1;
  }

  public scrollToBottom(): void {
    // Cancel active mobile momentum scroll on .xterm-viewport so it cannot
    // bounce back up on the next frame after jumping to bottom.
    const vp = this.container.querySelector<HTMLElement>(".xterm-viewport");
    if (vp) {
      const prev = vp.style.overflowY;
      vp.style.overflowY = "hidden";
      void vp.offsetHeight;
      vp.style.overflowY = prev;
    }
    const snap = () => {
      this.term.scrollToBottom();
      if (vp) {
        vp.scrollTop = vp.scrollHeight;
      }
      this.emitScrollState();
    };
    snap();
    window.requestAnimationFrame(() => snap());
  }

  private emitScrollState(): void {
    if (this.scrollRaf !== null) return;
    this.scrollRaf = window.requestAnimationFrame(() => {
      this.scrollRaf = null;
      const buf = this.term.buffer.active;
      const linesAbove = Math.max(0, buf.baseY - buf.viewportY);
      const atBottom = linesAbove <= 1;
      if (atBottom === this.lastAtBottom && linesAbove === this.lastLinesAbove) {
        return;
      }
      this.lastAtBottom = atBottom;
      this.lastLinesAbove = linesAbove;
      this.callbacks.onScrollStateChange({
        atBottom,
        linesAbove,
      });
    });
  }

  private findPromptRows(): number[] {
    const buf = this.term.buffer.active;
    const rows: number[] = [];
    const promptRe = /^[^#$%❯➜\n]{1,80}[#$%❯➜]\s/;
    const total = buf.length;
    for (let i = 0; i < total; i++) {
      const line = buf.getLine(i);
      if (!line || line.isWrapped) continue;
      const text = line.translateToString(true);
      if (promptRe.test(text)) {
        rows.push(i);
      }
    }
    return rows;
  }

  public jumpPrevCommand(): void {
    const buf = this.term.buffer.active;
    const prompts = this.findPromptRows();
    const curTop = buf.viewportY;
    for (let i = prompts.length - 1; i >= 0; i--) {
      if (prompts[i] < curTop - 1) {
        this.term.scrollToLine(Math.max(0, prompts[i] - 1));
        this.emitScrollState();
        return;
      }
    }
    if (prompts.length > 0) {
      this.term.scrollToLine(Math.max(0, prompts[0] - 1));
      this.emitScrollState();
    }
  }

  public jumpNextCommand(): void {
    const buf = this.term.buffer.active;
    const prompts = this.findPromptRows();
    const curTop = buf.viewportY;
    for (let i = 0; i < prompts.length; i++) {
      if (prompts[i] > curTop + 2) {
        this.term.scrollToLine(Math.max(0, prompts[i] - 1));
        this.emitScrollState();
        return;
      }
    }
    this.scrollToBottom();
  }

  public async copyLastBlock(): Promise<boolean> {
    const buf = this.term.buffer.active;
    const prompts = this.findPromptRows();
    const endRow = buf.baseY + buf.cursorY;
    let startRow = Math.max(0, endRow - 200);
    let stopRow = endRow;

    if (prompts.length >= 2) {
      startRow = prompts[prompts.length - 2];
      stopRow = prompts[prompts.length - 1] - 1;
    } else if (prompts.length === 1) {
      startRow = prompts[0];
    }

    const lines: string[] = [];
    for (let r = startRow; r <= stopRow; r++) {
      const line = buf.getLine(r);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }

    const block = lines.join("\n").trim();
    if (!block) return false;
    return copyTextToClipboard(block);
  }

  /**
   * OSC 52 clipboard handling, registered directly on the parser (used by
   * tmux `set-clipboard on` on mouse drag): writes via copyTextToClipboard
   * (async clipboard API + execCommand fallback), shows toast feedback, and
   * caches the latest payload so Cmd+C / tap "Copy" can re-copy it inside a
   * fresh user gesture if the browser blocked the async WS-triggered write.
   *
   * Deliberately NOT @xterm/addon-clipboard: in 0.1.0 the .d.ts advertises
   * `constructor(provider?)` while the runtime is
   * `constructor(base64, provider)`, so a provider passed per the typings is
   * used as the Base64 codec — every payload decoded to "" and the default
   * provider silently erased the clipboard (regression from f73af83).
   */
  private installOsc52Handler(): void {
    this.term.parser.registerOscHandler(52, (data) => {
      const sep = data.indexOf(";");
      if (sep < 0) return true;
      const selection = data.slice(0, sep);
      const payload = data.slice(sep + 1);
      if (payload === "?") {
        // Pane app asking for the clipboard contents: answer asynchronously.
        void (async () => {
          let text = "";
          try {
            text = (await navigator.clipboard?.readText()) ?? "";
          } catch {
            text = "";
          }
          this.term.input(`\x1b]52;${selection};${encodeBase64Utf8(text)}\x07`, false);
        })();
        return true;
      }
      let text = "";
      try {
        text = decodeBase64Utf8(payload);
      } catch {
        return true;
      }
      if (!text) return true; // never erase the user's clipboard on an empty payload
      this.lastOsc52Text = text;
      this.lastOsc52AtMs = Date.now();
      void copyTextToClipboard(text).then((ok) => {
        this.callbacks.onCopyFeedback?.(ok, ok ? "Copied" : "Selected — tap Copy or press Cmd+C");
      });
      return true;
    });
  }

  private getRecentOsc52(): string {
    if (this.lastOsc52Text && Date.now() - this.lastOsc52AtMs < 15000) {
      return this.lastOsc52Text;
    }
    return "";
  }

  public async copySelection(): Promise<boolean> {
    const sel = this.term.getSelection() || this.getRecentOsc52();
    if (!sel) return false;
    const ok = await copyTextToClipboard(sel);
    if (ok) this.term.clearSelection();
    return ok;
  }

  /**
   * Extracts clean unwrapped plain text from the active xterm buffer (recent
   * scrollback + visible screen) so mobile & desktop users can natively select
   * and copy any text even when tmux `mouse on` + WebGL canvas are active.
   */
  public extractPlainText(maxLines = 400): string {
    const buf = this.term.buffer.active;
    const total = buf.length;
    const start = Math.max(0, total - maxLines);
    const lines: string[] = [];
    for (let r = start; r < total; r++) {
      const line = buf.getLine(r);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }
    // Trim trailing empty rows at the bottom of the screen
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
      lines.pop();
    }
    return lines.join("\n");
  }

  public focus(): void {
    if (this.coarsePointer && !this.mobileKeyboardOpen) {
      return;
    }
    this.term.focus();
  }

  /** Explicitly opens the mobile soft keyboard on the hidden xterm textarea. */
  public openMobileKeyboard(): void {
    const ta = this.helperTextarea;
    if (!ta) return;
    // If Android Back / iOS Hide dismissed the keyboard without firing blur,
    // `document.activeElement` stays on `ta`, making a bare `ta.focus()` a
    // no-op. Reset focus synchronously inside the user gesture so the OS
    // keyboard always summons on the very first tap.
    this.suppressBlurSync = true;
    try {
      if (document.activeElement === ta) {
        ta.blur();
      }
      this.mobileKeyboardOpen = true;
      ta.readOnly = false;
      ta.inputMode = "text";
      ta.focus({ preventScroll: true });
    } finally {
      this.suppressBlurSync = false;
    }
    this.callbacks.onMobileKeyboardChange?.(true);
  }

  /** Explicitly closes and re-locks the mobile soft keyboard. */
  public closeMobileKeyboard(): void {
    const ta = this.helperTextarea;
    this.mobileKeyboardOpen = false;
    if (ta) {
      ta.readOnly = true;
      ta.inputMode = "none";
      if (document.activeElement === ta) {
        this.suppressBlurSync = true;
        try {
          ta.blur();
        } finally {
          this.suppressBlurSync = false;
        }
      }
    }
    this.callbacks.onMobileKeyboardChange?.(false);
  }

  /** Explicitly toggles the mobile soft keyboard via the topbar ⌨ button. */
  public toggleMobileKeyboard(): boolean {
    if (this.mobileKeyboardOpen) {
      this.closeMobileKeyboard();
      return false;
    }
    this.openMobileKeyboard();
    return true;
  }

  public isMobileKeyboardOpen(): boolean {
    return this.mobileKeyboardOpen;
  }

  public getHelperTextarea(): HTMLTextAreaElement | null {
    return this.helperTextarea;
  }

  public dispose(): void {
    this.resizeObserver.disconnect();
    this.webglAddon?.dispose();
    this.term.dispose();
  }
}
