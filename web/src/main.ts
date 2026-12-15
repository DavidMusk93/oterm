import {
  decodeServerFrame,
  encodeAck,
  encodeActivate,
  encodeActivity,
  encodeAttach,
  encodeCmdRecord,
  encodeCompleteReq,
  encodeInput,
  encodePing,
  encodeResize,
  type SessionInfo,
  type BlockSyncPayload,
} from "./protocol";
import { OtermView, setDefaultFontFamily, type TerminalCallbacks } from "./terminal";
import { FAMILIES, applyFontId, fontById, loadFontFamily, storedFontId } from "./fonts";
import { WarpBlocksView } from "./blocks_view";
import { WarpInputBar } from "./input_bar";
import {
  analyzeContent,
  renderReshapedContent,
  reshapeKindLabel,
  type ReshapeKind,
} from "./reshape";
import { copyTextToClipboard } from "./clipboard";
import { initMobileSupport, initTouchScroll, type MobileController, type TouchScrollController } from "./mobile";
import { AutocompleteController } from "./autocomplete";
import { LocalCompleter } from "./local_complete";
import { LocalEchoOverlay, isInteractiveShell } from "./local_echo";
import {
  MAX_CACHE_BYTES,
  dropSessionCache,
  loadSessionCache,
  saveSessionCache,
} from "./persist";

const WS_CLOSE_AUTH_EXPIRED = 4401;
const PING_INTERVAL_MS = 10_000;
const PONG_TIMEOUT_MS = 5_000;
const ACTIVITY_THROTTLE_MS = 2_000;
/// Minimum spacing between active-window claims (a gesture burst or a focus storm
/// must not turn into a stream of OP_ACTIVATE frames).
const ACTIVATE_MIN_INTERVAL_MS = 300;
const ACK_COALESCE_MS = 80;
const ACK_IMMEDIATE_BYTES = 32 * 1024;
const PENDING_INPUT_MAX_BYTES = 2048;
const PENDING_INPUT_MAX_AGE_MS = 10_000;
/// Printable keystrokes are coalesced for at most one animation frame before
/// going out as a single INPUT frame; control keys flush immediately.
const INPUT_BATCH_MS = 12;
const INPUT_CONTROL_RE = /[\x00-\x1f\x7f]/;
const ACTIVE_SESSION_STORAGE_KEY = "oterm_active_session";
const RENDER_MODE_STORAGE_KEY = "oterm_render_mode";
const AUTO_RESHAPE_STORAGE_KEY = "oterm_auto_reshape";
/// Mirrors `MAX_SESSION_NAME_CHARS` on the server; the server still truncates and
/// the canonical name from its response wins.
const RENAME_MAX_CHARS = 48;
/// Backoff for transient rename failures (network blip / 5xx), i.e. 3 attempts.
const RENAME_RETRY_DELAYS_MS = [250, 750];
/// A verify attempt must never leave the OTP screen unusable: on a WAN/tunnel a
/// request can hang, and the same TOTP code cannot be retried (replay guard).
const OTP_VERIFY_TIMEOUT_MS = 15_000;
/// Debounce for writing the rendered screen to the device cache. Serializing is
/// cheap but not free, and a busy session would otherwise serialize constantly.
const CACHE_SAVE_DEBOUNCE_MS = 800;
/// In-memory copies so switching between recent sessions needs no disk read.
const CACHE_MEMORY_ENTRIES = 3;

/**
 * A rename that has been applied optimistically and is being committed.
 *
 * ```text
 *  user submits a name
 *      -> renames.set(id, {target, confirmed})   optimistic UI, list overlay
 *      -> PATCH /api/sessions/:id  (retry transient, no retry on 4xx)
 *           ok        -> adopt canonical SessionInfo (name_rev), clear pending
 *           401       -> lock + roll back
 *           4xx       -> roll back + toast
 *           net/5xx   -> retry, then roll back + toast
 * ```
 * While an entry exists, server pushes and list refreshes must not overwrite the
 * optimistic name, otherwise a stale `session` frame silently reverts the rename.
 */
interface PendingRename {
  id: string;
  target: string;
  /** Name the server last confirmed — the rollback target. */
  confirmed: string;
  attempt: number;
  timer: number | null;
  /** Last server-side explanation (5xx body), used for the final toast. */
  lastError?: string;
}

/**
 * Per-session UI state that lives outside the xterm buffer.
 *
 * The terminal itself (screen, scrollback, cursor, DEC modes, selection) is
 * preserved by giving every session its own `OtermView`; this bundle carries
 * the *view-model* that used to be global: who owns the grid, which render
 * surface the session needs, where the user was reading, which shell context
 * the server reported, and the session's own Block-Mode list.
 */
interface SessionUiState {
  followingPane: boolean;
  claimedGridSize: string;
  lastSentSize: string;
  bufferTrusted: boolean;
  lastGridCols: number;
  lastCtx: { cwd: string; branch: string; proc: string };
  /** Raw absolute cwd for the tooltip (the bar shows the short form). */
  ctxCwdTitle: string;
  osc133Active: boolean;
  ctxAltScreen: boolean;
  ctxEchoEnabled: boolean;
  ctxMouseActive: boolean;
  ctxInCopyMode: boolean;
  effectiveRenderMode: "blocks" | "raw";
  serverScrollEngaged: boolean;
  /** Lines above the bottom this session was left at. */
  scrollBack: number;
  /** Last Block-Mode snapshot, so switching repaints it without a blank frame. */
  blockSync: BlockSyncPayload | null;
}

function defaultSessionUiState(): SessionUiState {
  return {
    followingPane: false,
    claimedGridSize: "",
    lastSentSize: "",
    bufferTrusted: false,
    lastGridCols: 0,
    lastCtx: { cwd: "", branch: "", proc: "" },
    ctxCwdTitle: "",
    osc133Active: false,
    ctxAltScreen: false,
    ctxEchoEnabled: true,
    ctxMouseActive: false,
    ctxInCopyMode: false,
    effectiveRenderMode: "raw",
    serverScrollEngaged: false,
    scrollBack: 0,
    blockSync: null,
  };
}

/** Mirrors the server normalization: no control chars, single spaces, 48 chars. */
function normalizeSessionName(raw: string): string {
  const collapsed = raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(collapsed).slice(0, RENAME_MAX_CHARS).join("").trim();
}

/**
 * One session's terminal. `sid` is a mutable box: the boot view is created before
 * the session list names the real id and is adopted by the first session, so the
 * callbacks must read the id at call time instead of capturing it — a captured
 * "" silently disabled every callback of that view (scroll state, input, resize).
 */
interface SessionViewEntry {
  host: HTMLDivElement;
  view: OtermView;
  sid: { id: string };
}

class OtermApp {
  /**
   * Session isolation model
   * -----------------------
   * Every session owns its own `OtermView` (one xterm each) mounted in its own
   * `.term-host` inside `#terminal-mount`. Switching a tab only toggles which
   * host is displayed — the hidden session keeps its buffer, scroll position,
   * cursor, selection and DEC modes. Before this, one xterm was shared by all
   * sessions, so every switch reset the parser and replayed a snapshot into it
   * (lost reading position, lost TUI modes, reflow, flash).
   *
   * ```text
   *  #terminal-mount
   *    ├─ .term-host[data-session=A]      <- display:none while B is active
   *    │    └─ .xterm (own buffer/modes/scroll)
   *    └─ .term-host[data-session=B]  *   <- visible; owns the GPU renderer
   * ```
   *
   * Per-session UI state that is *not* the xterm buffer (grid ownership,
   * following-pane mode, derived render mode, cwd/fg process, copy-mode, block
   * list, reading position) lives in `uiStates`, captured/restored on switch.
   * The WebSocket still attaches one session at a time, so a switch sends
   * ATTACH with the incoming view's own `lastAppliedSeq`: an up-to-date or short
   * delta is appended to its existing buffer (no reset), and only a stale ring
   * collapses to a full snapshot.
   */
  private views = new Map<string, SessionViewEntry>();
  private viewOrder: string[] = [];
  private activeView: OtermView | null = null;
  private uiStates = new Map<string, SessionUiState>();
  private warpBlocks!: WarpBlocksView;
  private warpInput!: WarpInputBar;
  private touchScroll: TouchScrollController | null = null;
  /// True while touch scrolling has handed off into tmux copy-mode (past the
  /// top of the local buffer). Locally the viewport then sits at the bottom,
  /// so the history pill / ↓ Latest FAB must key off this, not scroll state.
  private serverScrollEngaged = false;
  private mobile!: MobileController;
  private autocomplete!: AutocompleteController;
  private localCompleter = new LocalCompleter();
  private localEcho!: LocalEchoOverlay;
  private userRenderMode: "blocks" | "raw" =
    localStorage.getItem(RENDER_MODE_STORAGE_KEY) === "blocks" ? "blocks" : "raw";
  private effectiveRenderMode: "blocks" | "raw" = "raw";
  private osc133Active = false;
  private ctxAltScreen = false;
  private ctxEchoEnabled = true;
  private ctxMouseActive = false;
  private ctxInCopyMode = false;
  private ws: WebSocket | null = null;
  private sessions: SessionInfo[] = [];
  private activeSessionId: string | null = localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
  // Monotonic sequence numbers preserved across reconnects AND idle OTP lock/unlock!
  private lastSeqBySession = new Map<string, bigint>();
  private pendingAckSeq: bigint | null = null;
  private pendingAckBytes = 0;
  private ackFlushTimer: number | null = null;
  private pendingInputs: Array<{ data: string; ts: number }> = [];
  private pendingInputBytes = 0;
  private outBuf = "";
  private outBufTimer: number | null = null;
  private wsEverOpenedThisAttempt = false;

  private authenticated = false;
  private hasEverUnlocked = false;

  private lastTouchSentAtMs = 0;
  private activityFlushTimer: number | null = null;

  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private pongWatchdog: number | null = null;
  private pongMisses = 0;

  private searchRegex = false;
  private searchCase = false;

  private tabsSignature = "";
  private backendLabel = "";
  private backendHost = "";
  private lastSentSize = "";
  /// Geometry WE last authored via RESIZE (distinct from lastSentSize,
  /// which onSessionInfo also writes — ownership checks must use this).
  private claimedGridSize = "";
  private lastCtx = { cwd: "", branch: "", proc: "" };
  private warpDraftBySession = new Map<string, string>();
  private sheetOpen = false;
  /// True while this connection is the session's ACTIVE WINDOW: the device the
  /// human is operating (focus / recent input). Only the active window owns the
  /// grid (its stable, keyboard-closed geometry); peers follow passively (font
  /// fit) or mirror-render. Assigned by the server's personalized `session` frame.
  private activeClient = false;
  /// Throttle for repeated activation claims (gesture bursts, focus churn).
  private lastActivateSentAt = 0;
  /// True once this connection has declared itself active for the current
  /// session; internal re-attaches (mirror toggle, grid resync) are not a new
  /// "human opened this window" event and must not steal the role back.
  private activeDeclaredOnConnection = false;
  /// True while the server renders this session for THIS screen's grid (mirror
  /// mode): the local grid is authoritative, the pane's grid is irrelevant, and
  /// this client never negotiates it. Set by the server's `render` frame.
  private mirrorMode = false;
  /// Set when the human taps the size badge while mirroring: leave mirror mode
  /// and take the pane's grid on the next session frame.
  private claimAfterMirror = false;
  /// Set when the server declines to render for this grid (non-tmux session), so
  /// the client does not keep re-attaching in a loop.
  private mirrorRefused = false;
  /// True when the attach that is in flight asked for mirror mode.
  private mirrorAsked = false;
  /// Monotonic attach counter echoed in `render` frames, so a late answer from a
  /// superseded attach can never flip the current render mode.
  private attachNonce = 0;
  /// Last pane grid the server reported (kept even when the session list has
  /// not loaded yet, which is the case right after a reload).
  private paneCols = 0;
  private unfitTimer: number | null = null;
  /// Grid key already warned about, so a clipped very wide grid tells the human
  /// once per geometry instead of on every session frame.
  private gridWarnKey = "";
  /// Terminal webfont family id (persisted). See web/src/fonts.ts.
  private fontId = storedFontId();

  /// Device-local screen cache: id -> serialized screen + the byte offset it
  /// corresponds to. Purely a head start; a server snapshot always wins.
  /// True while we render another client's grid (we are not the size owner).
  private followingPane = false;
  /// Session id whose pane we are actually attached to; input before this is
  /// buffered instead of being written into the void.
  private attachedSessionId: string | null = null;
  /// The client buffer is only authoritative between a full snapshot and the next
  /// grid change: xterm's own reflow on resize is NOT tmux's reflow, so anything
  /// captured after a column change but before the resync would persist corrupt
  /// layout (duplicated wrapped lines).
  private bufferTrusted = false;
  private lastGridCols = 0;
  private resyncTimer: number | null = null;
  private sessionCache = new Map<
    string,
    { data: Uint8Array; seq: bigint; scrollBack: number; cols: number; rows: number }
  >();
  private cacheSaveTimer: number | null = null;
  private renames = new Map<string, PendingRename>();
  private toastTimer: number | null = null;
  private lastKbdOpenAtMs = 0;

  // DOM elements
  private connDot = document.getElementById("conn-dot")!;
  private rttBadge = document.getElementById("rtt-badge")!;
  private sizeBadge = document.getElementById("size-badge")!;
  private tabsBar = document.getElementById("tabs-bar")!;
  private sessionPill = document.getElementById("btn-sessions")!;
  private sessionPillName = document.getElementById("session-pill-name")!;
  private sessionPillCount = document.getElementById("session-pill-count")!;
  private sessionPillDot = document.getElementById("session-pill-dot")!;
  private sessionSheet = document.getElementById("session-sheet")!;
  private sheetList = document.getElementById("sheet-list")!;
  private sheetCount = document.getElementById("sheet-count")!;
  private renameOverlay = document.getElementById("rename-overlay")!;
  private renameForm = document.getElementById("rename-form") as HTMLFormElement;
  private renameInput = document.getElementById("rename-input") as HTMLInputElement;
  private renameTargetEl = document.getElementById("rename-target")!;
  private renameHint = document.getElementById("rename-hint")!;
  private renameCancel = document.getElementById("rename-cancel")!;
  private toastEl = document.getElementById("toast")!;
  private btnLock = document.getElementById("btn-lock")!;
  private btnRenderMode = document.getElementById("btn-render-mode")!;
  private warpViewEl = document.getElementById("warp-view")!;
  private terminalMountEl = document.getElementById("terminal-mount")!;
  private contextBarEl = document.getElementById("context-bar")!;
  private btnAcToggle = document.getElementById("btn-ac-toggle")!;
  private stickyPill = document.getElementById("sticky-history-pill")!;
  private stickyLinesText = document.getElementById("sticky-lines-text")!;
  private scrollFab = document.getElementById("btn-scroll-bottom")!;
  private ctxCwd = document.getElementById("ctx-cwd")!;
  private ctxBranch = document.getElementById("ctx-branch")!;
  private ctxProc = document.getElementById("ctx-proc")!;
  private btnCopyBlock = document.getElementById("btn-copy-block")!;
  private btnReshapeLast = document.getElementById("btn-reshape-last")!;
  private btnWarpReshapeToggle = document.getElementById("btn-warp-reshape-toggle")!;
  private btnSelectCopy = document.getElementById("btn-select-copy")!;
  private btnCopySelection = document.getElementById("btn-copy-selection")!;
  private copyFabTimer: number | null = null;
  private copyOverlay = document.getElementById("copy-overlay")!;
  private copySheetPre = document.getElementById("copy-sheet-pre")!;
  private copyBtnSelected = document.getElementById("copy-btn-selected")!;
  private copyBtnAll = document.getElementById("copy-btn-all")!;
  private copyBtnClose = document.getElementById("copy-btn-close")!;
  private reshapeOverlay = document.getElementById("reshape-overlay")!;
  private reshapeSheetCmd = document.getElementById("reshape-sheet-cmd")!;
  private reshapeSheetBadge = document.getElementById("reshape-sheet-badge")!;
  private reshapeSheetTabs = document.getElementById("reshape-sheet-tabs")!;
  private reshapeSheetBody = document.getElementById("reshape-sheet-body")!;
  private reshapeBtnCopy = document.getElementById("reshape-btn-copy")!;
  private reshapeBtnClose = document.getElementById("reshape-btn-close")!;
  private reshapeCurrentPlain = "";

  private authOverlay = document.getElementById("auth-overlay")!;
  private authTitle = document.getElementById("auth-title")!;
  private authSubtitle = document.getElementById("auth-subtitle")!;
  private authError = document.getElementById("auth-error")!;
  private otpBoxes = document.getElementById("otp-boxes")!;
  private otpSlots = Array.from(document.querySelectorAll<HTMLElement>("#otp-boxes .otp-slot"));
  private otpStatus = document.getElementById("otp-status")!;
  private otpInput = document.getElementById("otp-input") as HTMLInputElement;
  private authForm = document.getElementById("auth-form") as HTMLFormElement;
  private otpSubmitting = false;
  /** True once a real keystroke/paste touched the OTP field (autofill must not auto-submit). */
  private otpUserTyped = false;

  private fontSelect = document.getElementById("font-select") as HTMLSelectElement | null;
  private searchBar = document.getElementById("search-bar")!;
  private searchInput = document.getElementById("search-input") as HTMLInputElement;

  /**
   * The visible session's terminal.
   *
   * Kept as a synchronous accessor so every existing call site reads "the
   * terminal of the tab I am looking at" without knowing about the registry.
   */
  private get view(): OtermView {
    if (this.activeView) return this.activeView;
    return this.ensureView(this.activeSessionId ?? "");
  }

  /**
   * Switches the terminal font at runtime: load the face, apply the stack to
   * every session view (and the UI chrome), re-measure and re-fit.
   */
  private async setFontFamily(id: string): Promise<void> {
    const fam = fontById(id);
    this.fontId = fam.id;
    applyFontId(fam.id);
    setDefaultFontFamily(fam.stack);
    await loadFontFamily(fam);
    this.forEachView((v) => v.setFontFamily(fam.stack));
    this.toast(`Font: ${fam.label}`);
  }

  /**
   * Waits for the terminal webfont (Regular + Bold) and re-fits every live view
   * once it is loaded. `font-display: swap` means the UI is usable before the
   * font arrives, but the terminal grid would be measured against the fallback,
   * so the load must be awaited rather than raced.
   */
  private async loadTerminalFont(): Promise<void> {
    const fam = fontById(this.fontId);
    // No persistence here: loading the default must not look like a choice
    // (that is what pinned the previous default in `oterm_font`).
    document.documentElement.dataset.font = fam.id;
    // The stack must be in place before the first xterm measures its cell.
    setDefaultFontFamily(fam.stack);
    await loadFontFamily(fam);
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    if (!fonts) return;
    // A late face (cache miss) must not leave the grid drawn with the wrong cell
    // width: once the font set settles, re-measure and re-fit every session view.
    void fonts.ready.then(() => {
      this.forEachView((v) => v.handleFontsChanged());
    });
  }

  private viewById(id: string | null | undefined): OtermView | undefined {
    if (!id) return undefined;
    return this.views.get(id)?.view;
  }

  /** Lazily creates the session's own xterm + DOM host. */
  private ensureView(id: string): OtermView {
    this.adoptProvisionalView(id);
    const existing = this.views.get(id);
    if (existing) {
      this.activeView = existing.view;
      this.touchViewOrder(id);
      return existing.view;
    }
    const host = document.createElement("div");
    host.className = "term-host";
    host.dataset.session = id;
    host.classList.toggle("hidden", id !== (this.activeSessionId ?? ""));
    this.terminalMountEl.appendChild(host);
    const sid = { id };
    const view = new OtermView(host, this.createViewCallbacks(sid));
    this.views.set(id, { host, view, sid });
    this.activeView = view;
    this.touchViewOrder(id);
    this.trimViews();
    return view;
  }

  /**
   * The boot view is created before the session list names the real id. Adopt
   * it instead of building (and painting) a second xterm for the first attach.
   */
  private adoptProvisionalView(id: string): void {
    if (!id || this.views.has(id)) return;
    const prov = this.views.get("");
    if (!prov || prov.view.lastAppliedSeq !== 0n) return;
    this.views.delete("");
    this.viewOrder = this.viewOrder.map((k) => (k === "" ? id : k));
    prov.host.dataset.session = id;
    prov.sid.id = id; // callbacks follow the view to its real session
    this.views.set(id, prov);
  }

  private touchViewOrder(id: string): void {
    this.viewOrder = this.viewOrder.filter((k) => k !== id);
    this.viewOrder.push(id);
  }

  /**
   * Bounds how many screens stay resident. Tab flipping inside the window never
   * rebuilds an xterm; an evicted session is rebuilt from the server's snapshot
   * (or this device's cache on a reload) the next time it is shown, exactly
   * like the boot path.
   */
  private trimViews(): void {
    const maxLive = window.matchMedia("(pointer: coarse)").matches ? 4 : 8;
    while (this.views.size > maxLive) {
      const victim = this.viewOrder.find((k) => k !== this.activeSessionId && k !== "");
      if (!victim) break;
      const entry = this.views.get(victim);
      if (entry) {
        if (this.activeView === entry.view) this.activeView = null;
        entry.view.dispose();
        entry.host.remove();
      }
      this.views.delete(victim);
      this.viewOrder = this.viewOrder.filter((k) => k !== victim);
    }
  }

  /**
   * Callbacks are bound to ONE session's view, so a callback that outlives a
   * switch (an in-flight write, a resize observation firing while hidden, a
   * late scroll event) can never touch the session that is now on screen.
   */
  private createViewCallbacks(sid: { id: string }): TerminalCallbacks {
    const isActive = () => sid.id === this.activeSessionId;
    return {
      onInput: (data) => {
        if (!isActive()) return;
        this.sendInput(data);
      },
      onResize: (cols, rows) => {
        if (!isActive()) return;
        this.sizeBadge.textContent = `${cols}×${rows}`;
        // Only the active, visible foreground tab may resize the session
        // (prevents backgrounded tabs from fighting the active device).
        if (
          !this.activeSessionId ||
          this.attachedSessionId !== this.activeSessionId ||
          document.visibilityState !== "visible"
        ) {
          return;
        }
        // The grid belongs to the active window: a passive follower's local dims
        // are not the pane's geometry, so its fit must never be sent as RESIZE.
        // (Mirror clients DO send RESIZE — it is their own render grid.)
        if (this.followingPane && !this.mirrorMode) return;
        const size = `${cols}x${rows}`;
        if (size === this.lastSentSize) return;
        this.lastSentSize = size;
        if (!this.mirrorMode) this.claimedGridSize = size;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(encodeResize(cols, rows));
        }
      },
      onAck: (endSeq, byteCount) => {
        this.lastSeqBySession.set(sid.id, endSeq);
        // One attachment per socket: only the attached session may ACK.
        if (this.attachedSessionId === sid.id) this.queueAck(endSeq, byteCount);
      },
      onOpenSearch: () => {
        if (isActive()) this.openSearch();
      },
      onScrollStateChange: (state) => {
        if (!isActive()) return;
        this.syncStickyPill(state.atBottom, state.linesAbove);
      },
      transformStickyModifiers: (data) => this.mobile.transformInput(data),
      onKeyDown: (ev) => (this.autocomplete ? this.autocomplete.handleKeyDown(ev) : true),
      onRendered: () => {
        if (!isActive()) return;
        this.localEcho?.onTerminalRendered();
        this.autocomplete?.onTerminalRendered();
      },
      onResyncNeeded: () => {
        if (isActive()) this.scheduleGridResync();
      },
      onLayoutChanged: () => {
        if (!isActive()) return;
        this.localEcho?.invalidateMetrics();
        this.autocomplete?.invalidateMetrics();
      },
      onCopyFeedback: (ok, label) => {
        this.toast(ok ? label || "Copied" : "Copy failed");
        if (!ok && this.effectiveRenderMode !== "blocks") {
          // The async clipboard write was blocked (no transient activation,
          // typical on mobile after a tmux OSC 52 drag-copy). Surface the
          // Copy FAB so one tap re-copies the cached OSC 52 payload inside
          // a real gesture; auto-hide when the 15s OSC 52 cache expires.
          this.btnCopySelection.classList.remove("hidden");
          if (this.copyFabTimer !== null) window.clearTimeout(this.copyFabTimer);
          this.copyFabTimer = window.setTimeout(() => {
            this.copyFabTimer = null;
            const v = this.viewById(sid.id);
            if (!v || !v.term.hasSelection()) this.btnCopySelection.classList.add("hidden");
          }, 16000);
        }
      },
      onSelectionChange: (hasSelection) => {
        if (!isActive()) return;
        this.btnCopySelection.classList.toggle(
          "hidden",
          !hasSelection || this.effectiveRenderMode === "blocks"
        );
      },
      onGridUnfit: () => this.scheduleUnfitAudit(),
      onMobileKeyboardChange: (open) => {
        // The OS keyboard is a single global resource. Only the visible session
        // may summon it, but hiding a session that owned it must always release
        // the keyboard state (the textarea is gone with its host).
        if (!open || isActive()) this.mobile.setKeyboardActive(open);
      },
    };
  }

  /**
   * Saves the outgoing session's view-model so the incoming one can be
   * restored byte-for-byte instead of re-derived from an empty terminal.
   */
  private captureSessionState(id: string): void {
    if (!id) return;
    let st = this.uiStates.get(id);
    if (!st) {
      st = defaultSessionUiState();
      this.uiStates.set(id, st);
    }
    st.followingPane = this.followingPane;
    st.claimedGridSize = this.claimedGridSize;
    st.lastSentSize = this.lastSentSize;
    st.bufferTrusted = this.bufferTrusted;
    st.lastGridCols = this.lastGridCols;
    st.lastCtx = { ...this.lastCtx };
    st.ctxCwdTitle = this.ctxCwd.title;
    st.osc133Active = this.osc133Active;
    st.ctxAltScreen = this.ctxAltScreen;
    st.ctxEchoEnabled = this.ctxEchoEnabled;
    st.ctxMouseActive = this.ctxMouseActive;
    st.ctxInCopyMode = this.ctxInCopyMode;
    st.effectiveRenderMode = this.effectiveRenderMode;
    st.serverScrollEngaged = this.serverScrollEngaged;
    const v = this.viewById(id);
    if (v) st.scrollBack = v.scrollBackLines();
  }

  /** Restores a session's view-model and the chrome that renders it. */
  private applySessionState(id: string): void {
    let st = this.uiStates.get(id);
    if (!st) {
      st = defaultSessionUiState();
      this.uiStates.set(id, st);
    }
    this.followingPane = st.followingPane;
    this.claimedGridSize = st.claimedGridSize;
    this.lastSentSize = st.lastSentSize;
    this.bufferTrusted = st.bufferTrusted;
    this.lastGridCols = st.lastGridCols;
    this.lastCtx = { ...st.lastCtx };
    this.osc133Active = st.osc133Active;
    this.ctxAltScreen = st.ctxAltScreen;
    this.ctxEchoEnabled = st.ctxEchoEnabled;
    this.ctxMouseActive = st.ctxMouseActive;
    this.ctxInCopyMode = st.ctxInCopyMode;
    this.effectiveRenderMode = st.effectiveRenderMode;
    this.serverScrollEngaged = st.serverScrollEngaged;
    this.view.setFollowingPane(st.followingPane);
    this.sizeBadge.classList.toggle("claimable", st.followingPane);

    // Chrome that mirrors the session's own shell context / mode.
    this.ctxCwd.textContent = st.lastCtx.cwd || "~";
    this.ctxCwd.title = st.ctxCwdTitle;
    this.ctxBranch.textContent = st.lastCtx.branch ? `⎇ ${st.lastCtx.branch}` : "";
    this.ctxBranch.classList.toggle("hidden", !st.lastCtx.branch);
    this.ctxProc.textContent = `● ${st.lastCtx.proc || "shell"}`;
    this.warpInput?.setContext(st.lastCtx.cwd, st.lastCtx.branch || undefined);
    this.localEcho?.updateContext(st.ctxAltScreen, st.ctxEchoEnabled, st.lastCtx.proc);
    this.autocomplete?.updateContext(
      !st.ctxAltScreen && st.ctxEchoEnabled && isInteractiveShell(st.lastCtx.proc)
    );
    const g = this.view.gridSize();
    this.sizeBadge.textContent = `${g.cols}×${g.rows}`;
    const sb = this.view.scrollBackLines();
    this.syncStickyPill(sb <= 1, sb);
  }

  /** Applies a theme to every live session screen (theme is device-global). */
  private forEachView(fn: (v: OtermView) => void): void {
    for (const entry of this.views.values()) fn(entry.view);
  }

  public async start(): Promise<void> {
    this.mobile = initMobileSupport({
      onSendInput: (data) => {
        // Route mobile accessory bar Tab / Right / Esc to active Autocomplete first
        if (this.effectiveRenderMode === "blocks") {
          if (data === "\t" && this.warpInput?.tryAcceptSelected()) return;
          if (data === "\x1b" && this.warpInput?.tryDismissCompletions()) return;
          // Accessory-bar Enter submits the warp draft; sending a raw \r to
          // the PTY would run whatever is at the shell prompt instead.
          if (data === "\r") {
            this.warpInput?.submitCurrent();
            return;
          }
        } else {
          if (data === "\t" && this.autocomplete?.tryAcceptSelected()) return;
          if (data === "\x1b[C" && this.autocomplete?.tryAcceptGhost()) return;
          if (data === "\x1b" && this.autocomplete?.tryDismiss()) return;
        }
        this.sendInput(data);
      },
      onPaste: () => {
        if (this.effectiveRenderMode === "blocks") {
          navigator.clipboard?.readText().then((text) => {
            if (text) this.warpInput.insertText(text);
          }).catch(() => {});
        } else {
          this.view.pasteFromClipboard();
        }
      },
      onViewportResize: () => this.view?.scheduleFit(),
      onFontAdjust: (delta) => {
        const size = this.view.adjustFontSize(delta);
        this.forEachView((v) => v.setFontSize(size));
        this.toast(`Font: ${size}px`);
      },
      onInsertText: (text) => {
        if (this.effectiveRenderMode === "blocks") {
          this.warpInput.insertText(text);
          return true;
        }
        return false;
      },
      onHistoryNav: (dir) => {
        if (this.effectiveRenderMode === "blocks") {
          this.warpInput.navigateHistory(dir);
          return true;
        }
        return false;
      },
      onSoftKeyboardChange: (visible) => {
        if (!window.matchMedia("(pointer: coarse)").matches) return;
        const warpEl = document.getElementById("warp-input") as HTMLTextAreaElement | null;
        const helperEl = this.view?.getHelperTextarea() ?? null;
        if (!visible) {
          // OS dismissed the soft keyboard (e.g. Android Back / iOS Hide/Done),
          // often WITHOUT firing blur on the focused textarea. Re-lock and clear
          // focus so the topbar button reflects reality and the next tap opens
          // the keyboard on the very first press.
          if (this.view?.isMobileKeyboardOpen()) {
            this.view.closeMobileKeyboard();
          }
          if (warpEl && document.activeElement === warpEl) {
            warpEl.blur();
          }
          this.mobile.setKeyboardActive(false);
        } else {
          const active = document.activeElement;
          if (active === warpEl || active === helperEl || this.view?.isMobileKeyboardOpen()) {
            this.mobile.setKeyboardActive(true);
          }
        }
      },
    });

    // The terminal font must be in place BEFORE the first xterm measures its
    // cell: a font swap after `term.open()` leaves the grid drawn with the
    // fallback's cell width (glyphs then overflow their cells and the right-hand
    // column is clipped).
    await this.loadTerminalFont();
    // One xterm per session (see the isolation model on `views`). The boot
    // view is provisional until the session list names the real id; it is
    // adopted by that session instead of being thrown away.
    this.ensureView(this.activeSessionId ?? "");

    const terminalWrap = document.getElementById("terminal-wrap")!;
    this.warpBlocks = new WarpBlocksView(
      document.getElementById("warp-blocks-scroll")!,
      document.getElementById("warp-blocks-list")!,
      document.getElementById("warp-blocks-empty")!,
      document.getElementById("btn-warp-latest")!,
      {
        onRerunCommand: (cmd) => {
          this.submitWarpCommand(cmd);
        },
        onEditCommand: (cmd) => {
          this.warpInput.setDraft(cmd, true);
        },
        onInterrupt: () => {
          this.sendInput("\x03");
        },
        onSwitchToLineMode: () => {
          this.setUserRenderMode("raw", true);
        },
        onCopySuccess: (label) => this.toast(label),
        onRunningChange: (running) => this.warpInput?.setRunning(running),
      }
    );
    const savedAutoReshape = localStorage.getItem(AUTO_RESHAPE_STORAGE_KEY) !== "0";
    this.warpBlocks.setAutoReshape(savedAutoReshape);
    this.btnWarpReshapeToggle.classList.toggle("active", savedAutoReshape);
    this.btnWarpReshapeToggle.addEventListener("click", () => {
      const next = !this.warpBlocks.isAutoReshape();
      this.warpBlocks.setAutoReshape(next);
      this.btnWarpReshapeToggle.classList.toggle("active", next);
      localStorage.setItem(AUTO_RESHAPE_STORAGE_KEY, next ? "1" : "0");
      this.toast(next ? "Auto Content Reshape ON" : "Auto Content Reshape OFF");
    });

    this.warpInput = new WarpInputBar(
      document.getElementById("warp-input-bar")!,
      document.getElementById("warp-input") as HTMLTextAreaElement,
      document.getElementById("btn-warp-send") as HTMLButtonElement,
      document.getElementById("btn-warp-stop") as HTMLButtonElement,
      document.getElementById("warp-input-cwd")!,
      document.getElementById("warp-input-branch")!,
      {
        onSubmitCommand: (cmd) => this.submitWarpCommand(cmd),
        onSendRaw: (data) => this.sendInput(data),
        onRequestComplete: (seq, line) => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN && this.activeSessionId) {
            this.ws.send(encodeCompleteReq(seq, line));
          }
        },
        onClearView: () => {
          this.warpBlocks.clearVisible();
          this.toast("Cleared block view");
        },
      }
    );
    this.localEcho = new LocalEchoOverlay(
      this.view.term,
      terminalWrap,
      document.getElementById("local-echo")!
    );

    this.autocomplete = new AutocompleteController(
      this.view.term,
      terminalWrap,
      document.getElementById("ac-ghost")!,
      document.getElementById("ac-popup")!,
      {
        onRequest: (seq, line) => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN && this.activeSessionId) {
            this.ws.send(encodeCompleteReq(seq, line));
          }
        },
        onAccept: (inputToSend) => {
          this.sendInput(inputToSend);
        },
        onRecordCommand: (cmd) => {
          this.localCompleter.recordCommand(cmd);
          if (this.ws && this.ws.readyState === WebSocket.OPEN && this.activeSessionId) {
            this.ws.send(encodeCmdRecord(cmd));
          }
        },
      }
    );
    this.autocomplete.setLocalCompleter(this.localCompleter);
    this.warpInput.setLocalCompleter(this.localCompleter);

    // Finger drags scroll the LOCAL xterm buffer first (1:1 px, zero network
    // — the buffer already holds the 8000-line attach snapshot plus everything
    // streamed since). Only past the top of that buffer, or in alt-screen TUIs
    // with no local scrollback, does the touch layer hand off to SGR wheel
    // reports for tmux copy-mode (see initTouchScroll in mobile.ts).
    this.touchScroll = initTouchScroll({
      element: document.getElementById("terminal-wrap")!,
      mouseMode: () =>
        this.effectiveRenderMode === "raw" && this.view.term.modes.mouseTrackingMode !== "none",
      cellSize: () => {
        // The ACTIVE session's grid: hidden views keep their own xterm (and
        // their own .xterm-screen), so a bare document.querySelector would
        // measure whichever host happened to be first in the DOM.
        const screen = this.view.screenElement();
        const term = this.view.term;
        if (!screen || !term.cols || !term.rows) return { width: 0, height: 0 };
        const r = screen.getBoundingClientRect();
        return { width: r.width / term.cols, height: r.height / term.rows };
      },
      localScroll: () => {
        if (this.effectiveRenderMode !== "raw") return null;
        if (!this.view.localScrollAvailable()) return null;
        // Local-buffer scrolling is only correct at an interactive shell
        // prompt. In a non-shell TUI (agy/pi/vim/…) the lines above the
        // live screen in the normal buffer are whatever the shell printed
        // BEFORE the app started — reproduced with agy: a swipe scrolled
        // through ancient shell output instead of the app's own content
        // (agy renders inline, so buffer-mode alone was not enough to
        // detect it). TUIs get server wheel reports (tmux copy-mode for
        // inline apps, forwarded mouse events for alt-screen ones),
        // which scroll the pane/app's actual content.
        const proc = this.lastCtx.proc;
        const isTui =
          this.ctxAltScreen ||
          !this.ctxEchoEnabled ||
          (proc !== "" && !isInteractiveShell(proc));
        if (isTui) return null;
        const view = this.view;
        return {
          scrollByPx: (px) => view.scrollLocalByPx(px),
          atTop: () => view.localAtTop(),
          atBottom: () => view.localAtBottom(),
          snapToBottom: () => view.scrollToBottom(),
        };
      },
      // Wheel reports forwarded to the app itself scroll ~1 line/report
      // with a rate accelerator (pi) — server-mode step calibration must
      // adapt to finger velocity there instead of assuming tmux
      // copy-mode's fixed 5 lines/report. Forwarding requires the pane
      // app to have requested mouse reporting (tmux `#{mouse}`) AND to
      // own the screen: alt-screen apps (pi fullscreen) always qualify,
      // as does pi's regular inline mode. Agy inline reports `mouse=1`
      // yet tmux still copy-modes its wheel (measured: 16 reports → 75
      // copy-mode lines), so mouse alone is not sufficient — an
      // alt-buffer or pi is also required. See serverStepPx in mobile.ts.
      appWheelMode: () =>
        this.ctxMouseActive &&
        (this.view.term.buffer.active === this.view.term.buffer.alternate ||
          this.lastCtx.proc === "pi"),
      // pi honours the SGR Alt bit on wheel reports (5x lines): at swipe
      // speeds mobile.ts sends paced alt-bit reports so pi repaints a
      // handful of times instead of on every 1-line step.
      piWheelMode: () => this.ctxMouseActive && this.lastCtx.proc === "pi",
      inCopyMode: () => this.ctxInCopyMode,
      onServerScrollEngaged: (engaged) => {
        this.serverScrollEngaged = engaged;
        const linesAbove = this.view?.scrollBackLines() ?? 0;
        this.syncStickyPill(linesAbove <= 1, linesAbove);
      },
      onWheel: (up, col, row, count = 1, altBit = false) => {
        // SGR mouse wheel reports (button 64 = up, 65 = down, +8 = Alt bit
        // for pi's 5x fast-wheel path); batch multiple lines from a single
        // touchmove frame into one WebSocket frame.
        const rep = `\x1b[<${(up ? 64 : 65) + (altBit ? 8 : 0)};${col};${row}M`;
        this.sendInput(count > 1 ? rep.repeat(count) : rep);
      },
    });

    // Paint this device's cached screen before the network is even touched, so a
    // reload/return does not start from a blank terminal + full snapshot.
    await this.restoreCachedSession();

    this.bindUI();
    this.bindActivityListeners();

    // Instant reconnect on network recovery, tab wake, or window focus
    const ensureConnected = () => {
      if (!this.authenticated) return;
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
        this.reconnectAttempt = 0;
        if (this.reconnectTimer !== null) {
          window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.connectWs();
      } else if (this.ws.readyState === WebSocket.OPEN) {
        this.sendPing();
      }
    };
    window.addEventListener("online", ensureConnected);
    window.addEventListener("focus", () => {
      ensureConnected();
      // Focusing a window means the human is now operating THIS device: claim
      // the grid baseline (the other device drops to a passive follower).
      if (this.isFocusedVisible()) this.declareActive(true);
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        ensureConnected();
        if (this.isFocusedVisible()) this.declareActive(true);
        // WebGL contexts can be dropped while backgrounded: re-acquire and
        // repaint instead of leaving a blank or DOM-rendered grid behind.
        this.view?.handleVisibility(true);
        if (
          window.matchMedia("(pointer: coarse)").matches &&
          !this.mobile.isSoftKeyboardVisible()
        ) {
          if (this.view?.isMobileKeyboardOpen()) {
            this.view.closeMobileKeyboard();
          }
          this.mobile.setKeyboardActive(false);
        }
        // No grid reclaim on visibility regain either (see onSessionInfo):
        // opening this tab must not reflow another device's screen.
      } else {
        // Never leave the last keystroke sitting in the batch buffer, and take a
        // cache snapshot while the page is still allowed to do work.
        this.flushInput();
        this.flushSessionCache();
      }
    });
    window.addEventListener("pagehide", () => {
      this.flushInput();
      this.flushSessionCache();
    });

    await this.checkAuthStatus();
  }

  private bindUI(): void {
    // Theme selector
    const themeSel = document.getElementById("theme-select") as HTMLSelectElement;
    const savedTheme = localStorage.getItem("oterm_theme") || "tokyo";
    themeSel.value = savedTheme;
    this.forEachView((v) => v.setTheme(savedTheme));
    themeSel.addEventListener("change", () => {
      this.forEachView((v) => v.setTheme(themeSel.value));
      this.view.focus();
    });

    // Terminal font family (Maples Mono / JetBrains Mono / system). Both
    // webfonts share the 0.6 em cell, so a switch keeps the grid geometry and
    // only re-measures glyphs.
    if (this.fontSelect) {
      this.fontSelect.value = this.fontId;
      this.fontSelect.addEventListener("change", () => {
        void this.setFontFamily(this.fontSelect!.value);
      });
    }

    // Font buttons. On touch devices the tap must not steal focus from the
    // xterm helper textarea (a plain button mousedown would blur it, which
    // closes the soft keyboard mid-typing) — preventDefault on pointerdown,
    // same technique as the mobile accessory bar. Font size is the one
    // control phone users reach for while merely reading (agy output), so
    // these stay visible in the topbar at every width.
    for (const [id, delta] of [["btn-font-dec", -1], ["btn-font-inc", 1]] as const) {
      const btn = document.getElementById(id)!;
      btn.addEventListener("pointerdown", (e) => {
        if (window.matchMedia("(pointer: coarse)").matches) e.preventDefault();
      });
      btn.addEventListener("click", () => {
        const size = this.view.adjustFontSize(delta);
        // Font size is a device preference: every resident session screen
        // must follow, or switching tabs silently changes the text size.
        this.forEachView((v) => v.setFontSize(size));
        if (window.matchMedia("(pointer: coarse)").matches) {
          this.toast(`Font: ${size}px`);
        } else {
          this.view.focus();
        }
      });
    }

    // Autocomplete toggle
    this.btnAcToggle.classList.toggle("active", this.autocomplete.isEnabled());
    this.btnAcToggle.addEventListener("click", () => {
      const enabled = this.autocomplete.toggle();
      this.warpInput?.setAutocompleteEnabled(enabled);
      this.btnAcToggle.classList.toggle("active", enabled);
      if (this.effectiveRenderMode === "raw") {
        this.view.focus();
      }
    });

    // Render mode toggle (Line Mode <-> Block Mode)
    this.btnRenderMode.addEventListener("click", () => {
      this.toggleUserRenderMode();
    });

    // Topbar keyboard button:
    // - Mobile/touch: directly summons/dismisses the soft keyboard (read/write separation),
    //   using real OS soft-keyboard visibility (visualViewport / VirtualKeyboard) so
    //   Android Back / iOS Hide never leaves the button out of sync.
    // - Desktop: toggles the touch shortcut bar.
    const topKbdBtn = document.getElementById("btn-mobile-bar")!;
    const warpInputEl = document.getElementById("warp-input") as HTMLTextAreaElement | null;
    if (warpInputEl) {
      warpInputEl.addEventListener("focus", () => {
        if (window.matchMedia("(pointer: coarse)").matches) {
          this.mobile.setKeyboardActive(true);
        }
      });
      warpInputEl.addEventListener("blur", () => {
        if (window.matchMedia("(pointer: coarse)").matches && !this.view?.isMobileKeyboardOpen()) {
          this.mobile.setKeyboardActive(false);
        }
      });
      // Direct-tap recovery: if OS dismissed the keyboard without firing blur,
      // activeElement stays on warpInputEl and a bare tap won't re-summon the OS
      // keyboard. Reset focus synchronously on touch so 1 tap always opens it.
      warpInputEl.addEventListener("pointerdown", (e) => {
        if (
          e.pointerType === "touch" &&
          document.activeElement === warpInputEl &&
          !this.mobile.isSoftKeyboardVisible()
        ) {
          warpInputEl.blur();
          warpInputEl.focus({ preventScroll: true });
        }
      });
    }

    const isMobileKeyboardOpenNow = (): boolean => {
      // 1. Authoritative physical signal: viewport shrank or VirtualKeyboard is visible.
      if (this.mobile.isSoftKeyboardVisible()) return true;
      // 2. Grace window right after an explicit open tap while the OS keyboard animates in.
      const withinOpenAnim = Date.now() - this.lastKbdOpenAtMs < 450;
      const isFocused =
        this.effectiveRenderMode === "blocks"
          ? !!warpInputEl && document.activeElement === warpInputEl
          : this.view.isMobileKeyboardOpen() &&
            document.activeElement === this.view.getHelperTextarea();
      if (withinOpenAnim) return isFocused;
      // 3. Flag+focus is authoritative. The previous rule ("full-height
      //    viewport on a phone means CLOSED") made the toggle unusable
      //    whenever physical shrink detection lags or never fires — e.g. a
      //    TU/agy session where the user taps ⌨ and it only ever opens,
      //    never closes (reproduced: 3 taps, state never changed). OS-side
      //    dismissals are already reconciled by the textarea blur handler
      //    and onSoftKeyboardChange(false), both of which clear the flag,
      //    so trusting the flag here cannot strand the button: worst case
      //    a silently-dismissed keyboard takes one extra tap (close, then
      //    the blur+refocus in openMobileKeyboard re-summons it).
      return isFocused;
    };

    // Snapshot true keyboard state on pointerdown BEFORE mobile browsers can fire blur
    // between pointerdown/touchstart and click (prevents close-tap from immediately re-opening).
    let kbdOpenAtPress = false;
    let kbdPressAtMs = 0;
    topKbdBtn.addEventListener("pointerdown", (e) => {
      if (window.matchMedia("(pointer: coarse)").matches) {
        kbdOpenAtPress = isMobileKeyboardOpenNow();
        kbdPressAtMs = Date.now();
        e.preventDefault();
      }
    });
    topKbdBtn.addEventListener("click", () => {
      if (window.matchMedia("(pointer: coarse)").matches) {
        const wasOpen =
          Date.now() - kbdPressAtMs < 600 ? kbdOpenAtPress : isMobileKeyboardOpenNow();
        kbdPressAtMs = 0;

        if (this.effectiveRenderMode === "blocks") {
          if (!warpInputEl) return;
          if (wasOpen) {
            warpInputEl.blur();
            this.mobile.setKeyboardActive(false);
          } else {
            this.lastKbdOpenAtMs = Date.now();
            if (document.activeElement === warpInputEl) {
              warpInputEl.blur();
            }
            warpInputEl.focus({ preventScroll: true });
            this.mobile.setKeyboardActive(true);
          }
          return;
        }

        if (wasOpen) {
          this.view.closeMobileKeyboard();
          this.mobile.setKeyboardActive(false);
        } else {
          this.lastKbdOpenAtMs = Date.now();
          // Open synchronously first while user-gesture activation is fresh (critical on iOS Safari).
          this.view.openMobileKeyboard();
          this.mobile.setKeyboardActive(true);
        }
        return;
      }
      this.mobile.toggleBar();
      this.view.focus();
    });

    // Scroll to bottom & Warp-style command block navigation
    this.stickyPill.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.stickyPill.addEventListener("touchstart", (e) => e.stopPropagation(), { passive: true });
    this.scrollFab.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      // ↓ Latest means live: stop any touch momentum and unwind tmux
      // copy-mode if a past-the-buffer hand-off entered it.
      this.touchScroll?.cancelScroll();
      this.touchScroll?.returnToLive();
      this.view.scrollToBottom();
      if (!window.matchMedia("(pointer: coarse)").matches) {
        this.view.focus();
      }
    });
    document.getElementById("btn-sticky-page-up")!.addEventListener("click", (e) => {
      e.preventDefault();
      this.touchScroll?.cancelScroll();
      this.view.scrollPage(-1);
    });
    document.getElementById("btn-sticky-page-down")!.addEventListener("click", (e) => {
      e.preventDefault();
      this.touchScroll?.cancelScroll();
      this.view.scrollPage(1);
    });
    document.getElementById("btn-sticky-prev")!.addEventListener("click", () => {
      this.view.jumpPrevCommand();
      this.view.focus();
    });
    document.getElementById("btn-sticky-next")!.addEventListener("click", () => {
      this.view.jumpNextCommand();
      this.view.focus();
    });
    document.getElementById("btn-prev-cmd")!.addEventListener("click", () => {
      this.view.jumpPrevCommand();
      this.view.focus();
    });
    document.getElementById("btn-next-cmd")!.addEventListener("click", () => {
      this.view.jumpNextCommand();
      this.view.focus();
    });
    this.btnReshapeLast.addEventListener("click", () => {
      this.openReshapeSheet();
    });
    this.btnCopyBlock.addEventListener("click", async () => {
      const ok = await this.view.copyLastBlock();
      if (ok) {
        this.btnCopyBlock.textContent = "✓ Copied";
        window.setTimeout(() => {
          this.btnCopyBlock.textContent = "⧉ Copy Output";
        }, 1400);
      }
      this.view.focus();
    });

    // New session tab
    document.getElementById("btn-new-tab")!.addEventListener("click", () => {
      this.createSession();
    });

    // The size badge is the explicit "fit this session to my screen" action.
    this.sizeBadge.title = "Session grid (click to fit this session to this screen)";
    this.sizeBadge.style.cursor = "pointer";
    // The ONLY path that resizes a session from the browser: an explicit choice.
    this.sizeBadge.addEventListener("click", () => {
      // An explicit tap is operating this device: claim the grid baseline first,
      // so the server accepts the RESIZE that follows.
      this.declareActive(true);
      if (this.mirrorMode) {
        // Stop being a mirror and take the pane's grid instead.
        this.claimAfterMirror = true;
        this.mirrorMode = false;
        this.attachActiveSession(false);
        return;
      }
      this.fitSessionToScreen();
    });

    // Mobile session switcher (bottom sheet)
    this.sessionPill.addEventListener("click", () => this.openSessionSheet());
    document.getElementById("sheet-close")!.addEventListener("click", () => this.closeSessionSheet());
    document.getElementById("sheet-new")!.addEventListener("click", () => {
      this.closeSessionSheet();
      this.createSession();
    });
    this.sessionSheet.querySelectorAll("[data-sheet-close]").forEach((el) => {
      el.addEventListener("click", () => this.closeSessionSheet());
    });
    document.addEventListener(
      "keydown",
      (ev) => {
        if (ev.key === "Escape" && !this.reshapeOverlay.classList.contains("hidden")) {
          ev.preventDefault();
          ev.stopPropagation();
          this.closeReshapeSheet();
          return;
        }
        if (ev.key === "Escape" && this.sheetOpen) {
          ev.preventDefault();
          ev.stopPropagation();
          this.closeSessionSheet();
          return;
        }
        if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.key.toLowerCase() === "b") {
          ev.preventDefault();
          this.toggleUserRenderMode();
        }
      },
      true
    );

    // Read/write separation:
    // - Desktop mouse: clicking the terminal focuses immediately.
    // - Mobile touch: terminal canvas is a pure read/scroll surface; NEVER
    //   auto-pop the soft keyboard on touch. Users summon/dismiss the keyboard
    //   explicitly via the sticky ⌨ button on the bottom shortcut bar.
    const termWrapEl = document.getElementById("terminal-wrap")!;
    const isInteractiveTarget = (target: HTMLElement | null) =>
      !!target?.closest(
        ".sticky-pill, .copy-sel-fab, .warp-latest-btn, .warp-input-bar, .ac-popup, .ac-item, .warp-ac-popup, button, textarea, input"
      );

    termWrapEl.addEventListener(
      "pointerdown",
      (ev) => {
        if (this.sheetOpen) return;
        if (this.effectiveRenderMode === "blocks") return;
        const target = ev.target as HTMLElement | null;
        if (isInteractiveTarget(target)) return;
        // Tapping the terminal deliberately does not reclaim the grid:
        // the other device's layout/scroll state survives this device
        // merely being opened and used. Explicit size-badge tap claims.
        if (ev.pointerType === "touch") return;
        this.view.focus();
      },
      { passive: true }
    );

    // Manual lock button
    this.btnLock.addEventListener("click", async () => {
      await fetch("./api/auth/logout", { method: "POST" }).catch(() => {});
      this.lockSession("Locked manually. Your terminal sessions continue running in the background.");
    });

    // Select & Copy overlay (bypasses tmux mouse tracking & WebGL canvas on mobile/desktop)
    let cachedSheetSelection = "";
    document.addEventListener("selectionchange", () => {
      if (this.copyOverlay.classList.contains("hidden")) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) return;
      const anchor = sel.anchorNode;
      if (anchor && this.copySheetPre.contains(anchor)) {
        const text = sel.toString();
        if (text) cachedSheetSelection = text;
      }
    });
    const openCopySheet = () => {
      cachedSheetSelection = "";
      const text = this.view.extractPlainText(400);
      this.copySheetPre.textContent = text || "(terminal buffer is empty)";
      this.copyOverlay.classList.remove("hidden");
      this.copyOverlay.setAttribute("aria-hidden", "false");
      window.requestAnimationFrame(() => {
        this.copySheetPre.scrollTop = this.copySheetPre.scrollHeight;
      });
    };
    const closeCopySheet = () => {
      cachedSheetSelection = "";
      this.copyOverlay.classList.add("hidden");
      this.copyOverlay.setAttribute("aria-hidden", "true");
    };
    this.btnSelectCopy.addEventListener("click", () => {
      if (this.view.term.hasSelection()) {
        void this.view.copySelection().then((ok) => {
          this.toast(ok ? "Copied selection" : "Copy failed");
        });
        return;
      }
      openCopySheet();
    });
    this.btnCopySelection.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    this.btnCopySelection.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.view.copySelection().then((ok) => {
        this.toast(ok ? "Copied selection" : "Copy failed");
      });
    });
    this.copyBtnClose.addEventListener("click", closeCopySheet);
    this.copyOverlay.addEventListener("click", (e) => {
      if (e.target === this.copyOverlay) closeCopySheet();
    });
    // Preserve native text selection when tapping Copy Selected on mobile Safari/Chrome
    this.copyBtnSelected.addEventListener("pointerdown", (e) => {
      const live = window.getSelection()?.toString() || "";
      if (live) cachedSheetSelection = live;
      e.preventDefault();
    });
    this.copyBtnSelected.addEventListener("click", async () => {
      const sel = window.getSelection()?.toString() || cachedSheetSelection;
      if (!sel) {
        this.toast("Long-press or drag to select text first");
        return;
      }
      const ok = await copyTextToClipboard(sel);
      this.toast(ok ? "Copied selected text" : "Copy failed");
      if (ok) closeCopySheet();
    });
    this.copyBtnAll.addEventListener("click", async () => {
      const text = this.copySheetPre.textContent || "";
      const ok = await copyTextToClipboard(text);
      this.toast(ok ? "Copied terminal text" : "Copy failed");
      if (ok) closeCopySheet();
    });

    // On-demand Content Reshape Sheet (usable directly from Line Mode)
    this.reshapeBtnClose.addEventListener("click", () => this.closeReshapeSheet());
    this.reshapeOverlay.addEventListener("click", (e) => {
      if (e.target === this.reshapeOverlay) this.closeReshapeSheet();
    });
    this.reshapeBtnCopy.addEventListener("click", async () => {
      if (!this.reshapeCurrentPlain) return;
      const ok = await copyTextToClipboard(this.reshapeCurrentPlain);
      this.toast(ok ? "Copied output" : "Copy failed");
    });

    // Search bar (works in both Line Mode and Block Mode)
    document.getElementById("btn-search")!.addEventListener("click", () => this.openSearch());
    const btnRegex = document.getElementById("search-regex")!;
    const btnCase = document.getElementById("search-case")!;
    const runSearch = (dir: 1 | -1) => {
      const q = this.searchInput.value;
      const opts = { regex: this.searchRegex, caseSensitive: this.searchCase };
      if (this.effectiveRenderMode === "blocks") {
        const res = this.warpBlocks.search(q, opts, dir);
        if (q.trim() && res.total === 0) {
          this.toast("No matching blocks");
        }
      } else if (dir === 1) {
        this.view.searchNext(q, opts);
      } else {
        this.view.searchPrev(q, opts);
      }
    };
    btnRegex.addEventListener("click", () => {
      this.searchRegex = !this.searchRegex;
      btnRegex.classList.toggle("active", this.searchRegex);
      runSearch(1);
    });
    btnCase.addEventListener("click", () => {
      this.searchCase = !this.searchCase;
      btnCase.classList.toggle("active", this.searchCase);
      runSearch(1);
    });
    document.getElementById("search-next")!.addEventListener("click", () => runSearch(1));
    document.getElementById("search-prev")!.addEventListener("click", () => runSearch(-1));
    document.getElementById("search-close")!.addEventListener("click", () => this.closeSearch());
    this.searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        this.closeSearch();
      } else if (e.key === "Enter") {
        e.preventDefault();
        runSearch(e.shiftKey ? -1 : 1);
      }
    });

    // Apple-style 6-box OTP input with instant auto-login on 6th digit
    this.otpBoxes.addEventListener("click", () => {
      this.otpInput.focus();
    });
    this.otpInput.addEventListener("focus", () => {
      // A stale or autofilled value must never block typing: the field is
      // maxlength=6, so a "full" value swallows every further keystroke.
      if (this.otpInput.value.length >= 6) this.otpInput.select();
      this.renderOtpSlots();
    });
    this.otpInput.addEventListener("keydown", (ev) => {
      // Only genuine keystrokes may trigger the instant auto-login below.
      // Browser/OS/password-manager autofill dispatches `input` with no
      // keydown; auto-submitting those burned attempts with codes the user
      // never typed and then left the field full (looks like a dead input).
      if (ev.isTrusted) this.otpUserTyped = true;
    });
    this.otpInput.addEventListener("blur", () => this.renderOtpSlots());
    this.otpInput.addEventListener("input", () => {
      const digits = this.otpInput.value.replace(/\D/g, "").slice(0, 6);
      if (this.otpInput.value !== digits) {
        this.otpInput.value = digits;
      }
      this.otpBoxes.classList.remove("error", "shake");
      this.authError.classList.add("hidden");
      this.renderOtpSlots();
      if (digits.length === 6 && !this.otpSubmitting && this.otpUserTyped) {
        this.submitOtp();
      }
    });
    this.otpInput.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text") ?? "";
      const digits = text.replace(/\D/g, "").slice(0, 6);
      if (digits.length > 0) {
        e.preventDefault();
        this.otpUserTyped = true;
        this.otpInput.value = digits;
        this.otpBoxes.classList.remove("error", "shake");
        this.authError.classList.add("hidden");
        this.renderOtpSlots();
        if (digits.length === 6 && !this.otpSubmitting) {
          this.submitOtp();
        }
      }
    });
    this.authForm.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!this.otpSubmitting) {
        this.submitOtp();
      }
    });
  }

  private bindActivityListeners(): void {
    const onUserEvent = (ev: Event) => {
      if (!this.authenticated) return;
      // Fast-path throttle check BEFORE any DOM traversal (.closest) on 120Hz pointermove/wheel
      if (this.activityFlushTimer !== null && Date.now() - this.lastTouchSentAtMs < ACTIVITY_THROTTLE_MS) {
        return;
      }
      const target = ev.target instanceof Element ? ev.target : null;
      if (target?.closest("#btn-lock, #auth-overlay")) return;
      this.recordUserActivity(false);
    };

    window.addEventListener("keydown", onUserEvent, { capture: true });
    window.addEventListener("pointerdown", onUserEvent, { capture: true, passive: true });
    window.addEventListener("pointermove", onUserEvent, { capture: true, passive: true });
    window.addEventListener("wheel", onUserEvent, { capture: true, passive: true });
    window.addEventListener("touchstart", onUserEvent, { capture: true, passive: true });
    window.addEventListener("paste", onUserEvent, { capture: true });
    document.addEventListener("selectionchange", onUserEvent);

    // Real interaction events also declare this device the ACTIVE WINDOW (grid
    // baseline). pointermove/wheel only keep the auth lock alive: merely hovering
    // an idle window is not operating it.
    const onOperate = () => {
      if (!this.authenticated) return;
      this.declareActive(true);
    };
    window.addEventListener("keydown", onOperate, { capture: true });
    window.addEventListener("pointerdown", onOperate, { capture: true, passive: true });
    window.addEventListener("touchstart", onOperate, { capture: true, passive: true });
  }

  private recordUserActivity(sentViaInput: boolean): void {
    if (!this.authenticated) return;
    const now = Date.now();

    if (sentViaInput) {
      this.lastTouchSentAtMs = now;
      if (this.activityFlushTimer !== null) {
        window.clearTimeout(this.activityFlushTimer);
        this.activityFlushTimer = null;
      }
      return;
    }

    const elapsed = now - this.lastTouchSentAtMs;
    if (elapsed >= ACTIVITY_THROTTLE_MS) {
      this.flushActivityTouch();
    } else if (this.activityFlushTimer === null) {
      this.activityFlushTimer = window.setTimeout(() => {
        this.activityFlushTimer = null;
        this.flushActivityTouch();
      }, ACTIVITY_THROTTLE_MS - elapsed);
    }
  }

  private flushActivityTouch(): void {
    if (!this.authenticated) return;
    this.lastTouchSentAtMs = Date.now();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(encodeActivity());
    } else {
      fetch("./api/auth/touch", { method: "POST" }).catch(() => {});
    }
  }

  private openSearch(): void {
    this.searchBar.classList.remove("hidden");
    this.searchInput.focus();
    this.searchInput.select();
  }

  private closeSearch(): void {
    this.searchBar.classList.add("hidden");
    this.view.clearSearch();
    this.warpBlocks?.clearSearch();
    if (this.effectiveRenderMode === "blocks") {
      if (!window.matchMedia("(pointer: coarse)").matches) {
        this.warpInput?.focus();
      }
    } else {
      this.view.focus();
    }
  }

  private openReshapeSheet(): void {
    const lastBlk = this.warpBlocks?.getLastBlock();
    const useBlock = lastBlk && lastBlk.output.trim().length > 0;
    const raw = useBlock ? lastBlk.output : this.view.extractPlainText(250);
    const cmd = useBlock ? lastBlk.command : "";

    if (!raw || !raw.trim()) {
      this.toast("No terminal output to reshape yet");
      return;
    }

    const analysis = analyzeContent(raw, cmd);
    this.reshapeCurrentPlain = analysis.plain;
    this.reshapeSheetCmd.textContent = cmd ? `$ ${cmd}` : "Current terminal output";
    if (analysis.badge) {
      this.reshapeSheetBadge.textContent = `✦ ${analysis.badge}`;
      this.reshapeSheetBadge.classList.remove("hidden");
    } else {
      this.reshapeSheetBadge.classList.add("hidden");
    }

    let currentKind: ReshapeKind = analysis.detectedKind;
    const renderSheet = () => {
      this.reshapeSheetTabs.replaceChildren();
      for (const kind of analysis.availableKinds) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `rs-tab-btn${kind === currentKind ? " active" : ""}`;
        btn.textContent = reshapeKindLabel(kind);
        btn.addEventListener("click", () => {
          currentKind = kind;
          renderSheet();
        });
        this.reshapeSheetTabs.appendChild(btn);
      }
      const rendered = renderReshapedContent(raw, analysis, currentKind, {
        wrap: true,
        onCopyFeedback: (label) => this.toast(label),
      });
      this.reshapeSheetBody.replaceChildren(rendered);
    };

    renderSheet();
    this.reshapeOverlay.classList.remove("hidden");
    this.reshapeOverlay.setAttribute("aria-hidden", "false");
  }

  private closeReshapeSheet(): void {
    this.reshapeOverlay.classList.add("hidden");
    this.reshapeOverlay.setAttribute("aria-hidden", "true");
    if (this.effectiveRenderMode === "raw") {
      this.view.focus();
    }
  }

  private async checkAuthStatus(): Promise<void> {
    try {
      const resp = await fetch("./api/auth/status", { cache: "no-store" });
      const data = (await resp.json()) as {
        authenticated: boolean;
        ttl_secs: number;
        auth_ttl_max?: number;
      };
      if (data.auth_ttl_max && data.auth_ttl_max > 0) {
        const mins = Math.max(1, Math.round(data.auth_ttl_max / 60));
        this.btnLock.title = `Lock terminal now (auto-locks after ${mins} min idle; sessions stay alive)`;
      }
      if (data.authenticated) {
        this.onAuthenticated(data.auth_ttl_max);
      } else {
        this.showAuthOverlay(
          "OTP Verification",
          "Enter the 6-digit code from your authenticator app."
        );
      }
    } catch {
      this.showAuthOverlay("Connection Error", "Cannot reach oterm server. Retrying...");
      window.setTimeout(() => this.checkAuthStatus(), 2000);
    }
  }

  private renderOtpSlots(): void {
    const val = this.otpInput.value;
    const focused = document.activeElement === this.otpInput && !this.otpInput.disabled;
    const activeIdx = focused && val.length < 6 ? val.length : -1;

    for (let i = 0; i < this.otpSlots.length; i++) {
      const slot = this.otpSlots[i];
      const ch = val[i] ?? "";
      slot.textContent = ch;
      slot.classList.toggle("filled", ch.length > 0);
      slot.classList.toggle("active", i === activeIdx);
    }
  }

  private triggerOtpError(message: string): void {
    this.authError.textContent = message;
    this.authError.classList.remove("hidden");
    this.otpBoxes.classList.remove("verifying", "shake");
    this.otpBoxes.classList.add("error");
    // Restart shake animation cleanly
    void this.otpBoxes.offsetWidth;
    this.otpBoxes.classList.add("shake");
    this.otpInput.value = "";
    this.otpInput.disabled = false;
    this.otpSubmitting = false;
    this.otpUserTyped = false;
    this.otpStatus.classList.add("hidden");
    this.renderOtpSlots();
    this.otpInput.focus();
  }

  private async submitOtp(): Promise<void> {
    const code = this.otpInput.value.trim();
    if (code.length !== 6 || this.otpSubmitting) return;

    this.otpSubmitting = true;
    this.authError.classList.add("hidden");
    this.otpBoxes.classList.remove("error", "shake");
    this.otpBoxes.classList.add("verifying");
    this.otpStatus.classList.remove("hidden");
    // Never disable the field: on a slow link the old code disabled it for the
    // duration of a request that could hang indefinitely, and a disabled (hidden)
    // input cannot be focused by tapping the boxes either — the screen became dead
    // and the only escape was a reload. `otpSubmitting` already prevents double
    // submissions.
    this.renderOtpSlots();

    const ctrl = new AbortController();
    const timeout = window.setTimeout(() => ctrl.abort(), OTP_VERIFY_TIMEOUT_MS);
    try {
      const resp = await fetch("./api/auth/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
        signal: ctrl.signal,
      });
      const data = (await resp.json().catch(() => ({}))) as {
        message?: string;
        auth_ttl_max?: number;
        retry_after_secs?: number;
      };
      if (!resp.ok) {
        if (resp.status === 429 && data.retry_after_secs) {
          this.triggerOtpError(
            `Too many attempts. Try again in ${Math.ceil(data.retry_after_secs)}s.`
          );
        } else {
          this.triggerOtpError(data.message || "Invalid OTP code");
        }
        return;
      }

      this.otpInput.value = "";
      this.otpSubmitting = false;
      this.otpUserTyped = false;
      this.otpBoxes.classList.remove("verifying", "error", "shake");
      this.otpStatus.classList.add("hidden");
      this.renderOtpSlots();
      void this.onAuthenticated(data.auth_ttl_max);
    } catch {
      // Timeout or network error. The server may have accepted the code while the
      // response was lost (Cloudflare/tunnel), and a TOTP code is single-use: asking
      // the user to "try again" with the same digits is rejected by the replay
      // guard and looks like "OTP never works". Re-check the cookie first.
      const unlocked = await this.recheckAuthAfterVerifyFailure();
      if (!unlocked) {
        this.triggerOtpError(
          "Verification timed out. Wait for a fresh code and try again."
        );
      }
    } finally {
      window.clearTimeout(timeout);
    }
  }

  /** After a failed verify request: did the cookie actually get issued anyway? */
  private async recheckAuthAfterVerifyFailure(): Promise<boolean> {
    try {
      const r = await fetch("./api/auth/status", { cache: "no-store" });
      if (!r.ok) return false;
      const d = (await r.json()) as { authenticated?: boolean; auth_ttl_max?: number };
      if (d.authenticated) {
        this.otpInput.value = "";
        this.otpSubmitting = false;
        this.otpBoxes.classList.remove("verifying", "error", "shake");
        this.otpStatus.classList.add("hidden");
        this.renderOtpSlots();
        void this.onAuthenticated(d.auth_ttl_max);
        return true;
      }
    } catch {
      // still offline: fall through to the normal error path
    }
    return false;
  }

  private async onAuthenticated(ttlMax?: number): Promise<void> {
    if (ttlMax && ttlMax > 0) {
      const mins = Math.max(1, Math.round(ttlMax / 60));
      this.btnLock.title = `Lock terminal now (auto-locks after ${mins} min idle; sessions stay alive)`;
    }
    this.authenticated = true;
    this.lastTouchSentAtMs = Date.now();
    this.hasEverUnlocked = true;
    this.authOverlay.classList.add("hidden");
    this.reconnectAttempt = 0;
    this.view.focus();
    void this.loadBackendMeta();
    this.mobile.hydrateFromServer();

    // Fast path: if we already know activeSessionId (e.g. unlocking from idle lock),
    // open WS immediately in parallel with refreshing session list to halve resume latency!
    const prevSessionId = this.activeSessionId;
    if (prevSessionId) {
      this.connectWs();
    }

    await this.refreshSessions();
    if (!this.authenticated) return;

    if (!prevSessionId) {
      this.connectWs();
    } else if (this.activeSessionId && this.activeSessionId !== prevSessionId) {
      this.attachActiveSession(true);
    }
  }

  private lockSession(message: string): void {
    this.authenticated = false;
    this.attachedSessionId = null;
    this.updateTitle();
    this.localEcho?.clear();
    this.autocomplete?.clear();
    this.resetPendingAck();
    this.dropQueuedInput();
    this.pendingInputs = [];
    this.pendingInputBytes = 0;
    this.stopHeartbeat();
    if (this.activityFlushTimer !== null) {
      window.clearTimeout(this.activityFlushTimer);
      this.activityFlushTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "locked");
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setConnState("locked");
    // NOTE: We intentionally do NOT clear xterm.js or lastSeqBySession!
    // Terminal content stays intact underneath the overlay.
    this.showAuthOverlay(
      this.hasEverUnlocked ? "Session Locked (Idle Timeout)" : "OTP Verification",
      message
    );
  }

  private showAuthOverlay(title: string, subtitle: string): void {
    this.authTitle.textContent = title;
    this.authSubtitle.textContent = subtitle;
    this.authOverlay.classList.remove("hidden");
    this.authError.classList.add("hidden");
    this.otpStatus.classList.add("hidden");
    this.otpBoxes.classList.remove("verifying", "error", "shake");
    this.otpSubmitting = false;
    this.otpInput.disabled = false;
    this.otpInput.value = "";
    this.otpUserTyped = false;
    this.renderOtpSlots();
    window.setTimeout(() => {
      this.otpInput.focus();
      this.renderOtpSlots();
    }, 40);
  }

  private async refreshSessions(): Promise<void> {
    let data: { sessions?: SessionInfo[] };
    try {
      const resp = await fetch("./api/sessions", { cache: "no-store" });
      if (resp.status === 401) {
        this.lockSession(
          "Session locked after inactivity. Enter OTP to resume without losing terminal state."
        );
        return;
      }
      if (!resp.ok) return;
      data = (await resp.json()) as { sessions?: SessionInfo[] };
    } catch {
      // A failed list refresh must never wipe the names we already know.
      return;
    }
    // Drop in-flight renames whose session vanished (killed elsewhere), then
    // reconcile: a GET issued before a PATCH committed must not resurrect the
    // old name, and optimistic names stay on top.
    const incoming = data.sessions || [];
    for (const [id, pending] of [...this.renames]) {
      if (!incoming.some((s) => s.id === id)) {
        if (pending.timer !== null) window.clearTimeout(pending.timer);
        this.renames.delete(id);
      }
    }
    this.reconcileSessions(incoming);
    if (!this.activeSessionId || !this.sessions.some((s) => s.id === this.activeSessionId)) {
      const next = this.sessions[0]?.id ?? null;
      if (next && next !== this.activeSessionId) {
        // The active tab vanished (killed elsewhere): switch the visible view
        // too, not just the id — otherwise the screen keeps showing a session
        // that no longer exists.
        this.switchSession(next);
      } else if (!next) {
        const prev = this.views.get(this.activeSessionId ?? "");
        if (prev) {
          prev.host.classList.add("hidden");
          prev.view.setRendererActive(false);
        }
        this.activeSessionId = null;
      }
    }
    if (this.activeSessionId) {
      localStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, this.activeSessionId);
    }
    this.renderSessions();
  }

  private async createSession(): Promise<void> {
    const { cols, rows } = this.view.fitNow();
    const resp = await fetch("./api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cols, rows }),
    });
    if (resp.status === 401) {
      this.lockSession("OTP session expired. Re-authenticate to continue.");
      return;
    }
    if (!resp.ok) return;
    const info = (await resp.json()) as SessionInfo;
    this.sessions.push(info);
    this.switchSession(info.id);
  }

  private async deleteSession(id: string): Promise<void> {
    const pending = this.renames.get(id);
    if (pending?.timer != null) window.clearTimeout(pending.timer);
    this.renames.delete(id);
    const resp = await fetch(`./api/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (resp.status === 401) {
      this.lockSession("OTP session expired. Re-authenticate to continue.");
      return;
    }
    this.lastSeqBySession.delete(id);
    this.sessionCache.delete(id);
    this.uiStates.delete(id);
    this.warpDraftBySession.delete(id);
    void dropSessionCache(this.cacheKey(id));
    // Drop the session's own xterm with it — a killed tab must not keep a
    // resident screen (or its WebGL context) alive in the background.
    const entry = this.views.get(id);
    if (entry) {
      if (this.activeView === entry.view) this.activeView = null;
      entry.view.dispose();
      entry.host.remove();
      this.views.delete(id);
      this.viewOrder = this.viewOrder.filter((k) => k !== id);
    }
    if (this.activeSessionId === id) this.activeSessionId = null;
    // refreshSessions() switches to the first remaining session (and attaches
    // it) when the active one vanished; a background kill needs no re-attach.
    await this.refreshSessions();
  }

  /**
   * Switches the visible session.
   *
   * The incoming session already owns an xterm holding exactly the state it was
   * left in (buffer, scrollback, cursor, DEC modes, selection, reading
   * position), so this is a display swap: hide one host, show the other, restore
   * its view-model, then ATTACH with that view's own byte offset. Nothing is
   * reset and nothing is repainted from a snapshot unless the server's ring no
   * longer covers the gap.
   */
  private switchSession(id: string): void {
    if (this.activeSessionId === id) {
      this.closeSessionSheet();
      if (this.effectiveRenderMode === "raw") {
        this.view.focus();
      }
      return;
    }
    this.flushInput();
    // Persist the outgoing session's draft, screen cache and view-model.
    const outgoing = this.activeSessionId;
    if (outgoing) {
      this.warpDraftBySession.set(outgoing, this.warpInput.getDraft());
      this.captureSessionState(outgoing);
      this.persistSessionCache(outgoing);
      const prev = this.views.get(outgoing);
      if (prev) {
        // A hidden view cannot keep the soft keyboard: release it explicitly
        // instead of relying on the browser blurring a display:none textarea.
        if (prev.view.isMobileKeyboardOpen()) prev.view.closeMobileKeyboard();
        prev.host.classList.add("hidden");
        prev.view.setRendererActive(false);
      }
    }

    this.activeSessionId = id;
    localStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, id);
    const view = this.ensureView(id);
    this.views.get(id)!.host.classList.remove("hidden");
    view.setRendererActive(true);

    this.applySessionState(id);
    const st = this.uiStates.get(id);
    // Block Mode content belongs to the session: repaint its own list instead
    // of leaving the previous tab's commands on screen.
    if (st?.blockSync) {
      this.warpBlocks.applySync(st.blockSync);
    } else if (!this.osc133Active) {
      this.warpBlocks.reset();
    }
    this.warpInput.setDraft(this.warpDraftBySession.get(id) ?? "", false);
    // The overlay controllers measure pixels against one xterm: follow it.
    this.localEcho.setTerm(view.term);
    this.autocomplete.setTerm(view.term);
    this.btnCopySelection.classList.toggle(
      "hidden",
      !view.term.hasSelection() || this.effectiveRenderMode === "blocks"
    );

    this.attachedSessionId = null;
    // Switching tabs is an explicit operation on this device: the incoming
    // session may declare itself the active window again (new tab = new arrival).
    this.activeDeclaredOnConnection = false;
    this.resetPendingAck();
    this.pendingInputs = [];
    this.pendingInputBytes = 0;
    this.updateRenderMode(true);
    view.refreshScreen();
    this.renderSessions();
    this.closeSessionSheet();

    // Attach with THIS view's offset: an idle session costs one UpToDate frame,
    // a short gap is appended to the existing buffer without a reset.
    this.attachActiveSession(false);
    view.restoreScrollBack(st?.scrollBack ?? 0);
    if (this.effectiveRenderMode === "raw") {
      view.focus();
    }
  }

  private openSessionSheet(): void {
    this.sheetOpen = true;
    this.renderSessions(true);
    this.sessionSheet.classList.remove("hidden");
    this.sessionSheet.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => {
      this.sessionSheet.querySelector(".sheet-item.active")?.scrollIntoView({ block: "nearest" });
    });
  }

  private closeSessionSheet(): void {
    if (!this.sheetOpen) return;
    this.sheetOpen = false;
    this.sessionSheet.classList.add("hidden");
    this.sessionSheet.setAttribute("aria-hidden", "true");
    this.view?.focus();
  }

  private activeSession(): SessionInfo | undefined {
    return this.sessions.find((s) => s.id === this.activeSessionId);
  }

  /**
   * Renders the desktop tab strip, the mobile session pill and the sheet list.
   * Guarded by a cheap signature: server `session` frames arrive with every
   * context update, and blindly rebuilding innerHTML was a real repaint source.
   */
  private renderSessions(force = false): void {
    const active = this.activeSession();
    this.sessionPillName.textContent = active?.name ?? "Sessions";
    this.sessionPillCount.textContent = String(this.sessions.length);
    this.sessionPillDot.className = `tab-dot ${active?.alive === false ? "exited" : "alive"}`;
    this.sheetCount.textContent = String(this.sessions.length);
    this.updateTitle();

    const sig =
      this.sessions.map((s) => `${s.id}:${s.name}:${s.alive ? 1 : 0}`).join("|") +
      `#${this.activeSessionId ?? ""}`;
    if (!force && sig === this.tabsSignature) return;
    this.tabsSignature = sig;

    // Desktop tab strip
    this.tabsBar.innerHTML = "";
    for (const sess of this.sessions) {
      const tab = document.createElement("div");
      tab.className = "tab" + (sess.id === this.activeSessionId ? " active" : "");

      const dot = document.createElement("span");
      dot.className = "tab-dot " + (sess.alive ? "alive" : "exited");
      tab.appendChild(dot);

      const label = document.createElement("span");
      label.className = "tab-name";
      label.textContent = sess.name;
      tab.appendChild(label);

      tab.addEventListener("click", () => this.switchSession(sess.id));
      tab.addEventListener("dblclick", () => this.renameSession(sess));

      if (this.sessions.length > 1) {
        const close = document.createElement("button");
        close.className = "tab-close";
        close.textContent = "×";
        close.title = "Close & kill session";
        close.addEventListener("click", (e) => {
          e.stopPropagation();
          this.deleteSession(sess.id);
        });
        tab.appendChild(close);
      }

      this.tabsBar.appendChild(tab);
    }

    // Mobile bottom sheet list
    this.sheetList.innerHTML = "";
    for (const sess of this.sessions) {
      const isActive = sess.id === this.activeSessionId;
      const item = document.createElement("li");
      item.className = "sheet-item" + (isActive ? " active" : "");
      item.setAttribute("role", "button");
      item.tabIndex = 0;

      const dot = document.createElement("span");
      dot.className = "tab-dot " + (sess.alive ? "alive" : "exited");
      item.appendChild(dot);

      const main = document.createElement("div");
      main.className = "sheet-item-main";
      const name = document.createElement("span");
      name.className = "sheet-item-name";
      name.textContent = sess.name;
      const meta = document.createElement("span");
      meta.className = "sheet-item-meta";
      meta.textContent = `${sess.alive ? "running" : "exited"} · ${sess.id.slice(0, 6)}${isActive ? " · current" : ""}`;
      main.append(name, meta);
      item.appendChild(main);

      const rename = document.createElement("button");
      rename.className = "sheet-item-btn";
      rename.innerHTML =
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 20h4l10-10a2.5 2.5 0 0 0-3.5-3.5L4.5 16.5 4 20z" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      rename.title = "Rename session";
      rename.addEventListener("click", (e) => {
        e.stopPropagation();
        this.renameSession(sess);
      });
      item.appendChild(rename);

      if (this.sessions.length > 1) {
        const close = document.createElement("button");
        close.className = "sheet-item-btn danger";
        close.innerHTML =
          '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke-linecap="round"/></svg>';
        close.title = "Close & kill session";
        close.addEventListener("click", (e) => {
          e.stopPropagation();
          this.deleteSession(sess.id);
        });
        item.appendChild(close);
      }

      item.addEventListener("click", () => this.switchSession(sess.id));
      item.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          this.switchSession(sess.id);
        }
      });
      this.sheetList.appendChild(item);
    }
  }

  /**
   * Applies the session's authoritative state: geometry AND the active-window
   * role (`info.active`, personalized by the server for this connection).
   *
   * Policy — the ACTIVE WINDOW is the grid baseline: the device the human is
   * operating (focus / recent input) owns the session's grid, using its own
   * stable (keyboard-closed) window geometry. Every other attached device is a
   * passive follower: it adopts the active grid and scales its font, or asks
   * the server to mirror-render for its own screen when the grid cannot be
   * shown at all. A passive device never negotiates the pane's grid — only an
   * explicit claim (focus, input, size-badge tap) moves ownership, and the
   * server fans the new owner out to everyone.
   */
  private onSessionInfo(info: SessionInfo): void {
    if (info.id !== this.activeSessionId) return;
    const firstReply = this.attachedSessionId !== info.id;
    this.attachedSessionId = info.id;
    // Input typed before the attach was acknowledged is only now deliverable.
    this.flushPendingInputs();
    const cur = this.view.gridSize();
    const cols = info.cols ?? cur.cols;
    const rows = info.rows ?? cur.rows;
    // Which device the human is operating — authoritative per connection.
    this.activeClient = info.active === true;
    this.paneCols = info.cols ?? this.paneCols;
    this.lastGridCols = cols;
    this.lastSentSize = `${cols}x${rows}`;
    if (this.claimAfterMirror) {
      // The human tapped the size badge while mirroring: leave mirror mode and
      // take this screen's grid (the one explicit resize path).
      this.claimAfterMirror = false;
      this.fitSessionToScreen();
      return;
    }

    if (this.activeClient) {
      // Active window: its stable window geometry IS the session grid.
      if (this.mirrorMode) {
        // An active device never renders mirrored: claim its own grid instead.
        this.mirrorRefused = false;
        this.claimAfterMirror = true;
        this.mirrorMode = false;
        this.attachActiveSession(false);
        return;
      }
      this.followingPane = false;
      this.view.setFollowingPane(false);
      this.sizeBadge.classList.remove("claimable", "grid-clipped");
      this.gridWarnKey = "";
      const size = `${cols}x${rows}`;
      if (this.claimedGridSize !== size || cur.cols !== cols || cur.rows !== rows) {
        this.fitSessionToScreen();
      } else {
        this.sizeBadge.textContent = size;
      }
      return;
    }

    // Passive: someone else is the active window (or nobody claimed yet). Never
    // renegotiate the grid here — adopt the pane's geometry and scale the font,
    // or mirror-render for this screen when the grid cannot be shown.
    if (this.mirrorMode) {
      // The server is rendering for our grid: the pane's geometry must not be
      // adopted, and typing/resizing must never be turned into a claim.
      if (this.view.canDisplayGrid(cols)) {
        // This screen grew (rotation, resized window): rejoin the shared stream
        // as a passive follower.
        this.mirrorMode = false;
        this.attachActiveSession(false);
        return;
      }
      const own = this.view.gridSize();
      this.sizeBadge.textContent = `${own.cols}×${own.rows}`;
      this.sizeBadge.title = `Rendered for this screen (session is ${cols} columns) · click to use the session grid`;
      this.sizeBadge.classList.remove("grid-clipped");
      this.sizeBadge.classList.add("claimable");
      this.gridWarnKey = "";
      this.declareOnAttachIfFocused(firstReply, info);
      return;
    }

    if (!this.view.canDisplayGrid(cols)) {
      // The active window owns a grid this screen cannot show at any legible
      // font: mirror-render for this screen instead of clipping or reflowing
      // the active window's session.
      if (this.requestMirrorOrWarn(cols)) {
        this.declareOnAttachIfFocused(firstReply, info);
        return;
      }
    } else {
      this.sizeBadge.classList.remove("grid-clipped");
    }

    // Adopt the active window's grid as a passive follower. Matching dimensions
    // do NOT make this device the owner: only an explicit claim does, and the
    // server then names us active. Adopting also re-fits the font.
    const colsChanged = cols !== cur.cols;
    if (colsChanged) this.bufferTrusted = false;
    this.localEcho?.clear();
    this.autocomplete?.clear();
    this.followingPane = true;
    this.view.setFollowingPane(true);
    // Surface the explicit claim affordance (hidden on phones otherwise):
    // tapping the badge makes THIS device the active window and fits the session.
    this.sizeBadge.classList.add("claimable");
    // Stash reading position BEFORE adoptGrid's local reflow rewrites it:
    // the resync snapshot must land where the user was scrolled.
    this.view.stashScrollPosition();
    this.view.adoptGrid(cols, rows);
    if (colsChanged) {
      this.attachGrid(cols, rows, 0n);
    }
    this.sizeBadge.textContent = `${this.view.term.cols}×${this.view.term.rows}`;
    this.declareOnAttachIfFocused(firstReply, info);
  }

  /**
   * A focused, visible page declares itself the active window on its first
   * attach reply, or when nobody owns the grid any more (the owner left).
   * Internal re-attaches on the same connection (mirror toggle, grid resync)
   * are NOT a new user arrival: they only claim if the grid became ownerless,
   * otherwise a passive device would steal the role back on every mirror switch.
   */
  private declareOnAttachIfFocused(firstReply: boolean, info: SessionInfo): void {
    if (!this.isFocusedVisible()) return;
    const nobodyOwns = (info.active_client ?? 0) === 0;
    if (!nobodyOwns && !(firstReply && !this.activeDeclaredOnConnection)) return;
    this.activeDeclaredOnConnection = true;
    this.declareActive(true);
  }

  /**
   * Claims this device's stable window geometry as the session grid (the active
   * window baseline). Reached when the server names this connection active, on
   * an explicit size-badge tap, and on our own local geometry change.
   */
  private fitSessionToScreen(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.activeSessionId) return;
    // Explicit claim: OP_ACTIVATE must reach the server before the RESIZE that
    // follows it on the same socket (a passive follower's RESIZE is refused).
    this.declareActive(true);
    this.followingPane = false;
    this.sizeBadge.classList.remove("claimable");
    this.view.setFollowingPane(false);
    this.view.stashScrollPosition();
    // `fitNow()` emits `onResize` only when the LOCAL term dims change; if
    // the pane grid differs from our fit while local dims already match it
    // (fresh load after another device created the session), no RESIZE
    // would ever be sent and the pane stays mismatched forever. Send
    // explicitly — the server no-ops when the size already matches.
    const { cols, rows } = this.view.fitNow();
    const size = `${cols}x${rows}`;
    this.claimedGridSize = size;
    if (this.lastSentSize !== size) {
      this.lastSentSize = size;
      this.ws.send(encodeResize(cols, rows));
    }
    this.sizeBadge.textContent = size;
  }

  /**
   * Declares this device the ACTIVE WINDOW of the attached session: the grid
   * baseline. The server records the owner and fans the role out to every
   * connection — peers drop to passive followers or mirror-render.
   */
  private declareActive(force = false): void {
    if (!this.authenticated || !this.activeSessionId) return;
    if (this.attachedSessionId !== this.activeSessionId) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.activeClient) return;
    const now = Date.now();
    if (!force && now - this.lastActivateSentAt < ACTIVATE_MIN_INTERVAL_MS) return;
    this.lastActivateSentAt = now;
    this.activeDeclaredOnConnection = true;
    this.ws.send(encodeActivate());
  }

  /** Focused + visible: the human is (or just was) operating this window. */
  private isFocusedVisible(): boolean {
    return document.visibilityState === "visible" && document.hasFocus();
  }
  /**
   * Loads backend identity so several oterm instances are tellable apart in the
   * browser tab strip (e.g. `oterm · sg_d · term-2`).
   */
  private async loadBackendMeta(): Promise<void> {
    try {
      const r = await fetch("./api/meta", { cache: "no-store" });
      if (!r.ok) return;
      const meta = (await r.json()) as {
        label?: string;
        hostname?: string;
        base_path?: string;
        version?: string;
      };
      this.backendLabel = (meta.label || meta.hostname || "").trim();
      this.backendHost = (meta.hostname || "").trim();
      const chip = document.getElementById("backend-chip");
      if (chip) {
        chip.textContent = this.backendLabel;
        chip.title = [this.backendHost, meta.base_path || "/", meta.version ? `v${meta.version}` : ""]
          .filter(Boolean)
          .join(" · ");
        chip.classList.toggle("hidden", this.backendLabel.length === 0);
      }
      const sheetBackend = document.getElementById("sheet-backend");
      if (sheetBackend) {
        sheetBackend.textContent = this.backendLabel
          ? meta.version
            ? `${this.backendLabel} · v${meta.version}`
            : this.backendLabel
          : "";
      }
      this.updateTitle();
    } catch {
      // Keep the generic title when the backend is unreachable.
    }
  }

  /**
   * Tab title, broad -> narrow: product · backend · session.
   * No brackets — the backend is a first-class scope, not a tag — and the
   * backend sits in the middle so a narrow tab truncates the session name
   * (the part you can also see in the UI) instead of hiding which host you
   * are on.
   */
  private updateTitle(): void {
    const parts = ["oterm"];
    if (this.backendLabel) parts.push(this.backendLabel);
    const active = this.activeSession();
    if (active) parts.push(active.name);
    if (!this.authenticated && this.hasEverUnlocked) parts.push("locked");
    document.title = parts.join(" · ");
  }

  private async renameSession(sess: SessionInfo): Promise<void> {
    const typed = await this.openRenameDialog(sess);
    if (typed === null) return;
    const clean = normalizeSessionName(typed);
    if (!clean) {
      this.toast("Session name needs at least one printable character.");
      return;
    }
    if (clean === sess.name) return;
    this.startRename(sess.id, clean);
  }

  /**
   * Applies the name optimistically and starts the commit. The UI never waits on
   * the network (rename must feel instant), but it also never *lies*: every
   * failure mode ends in a rollback plus a visible toast.
   */
  private startRename(id: string, target: string): void {
    const known = this.sessions.find((s) => s.id === id);
    if (!known) return;
    const previous = this.renames.get(id);
    if (previous?.timer != null) window.clearTimeout(previous.timer);
    this.renames.set(id, {
      id,
      target,
      confirmed: previous?.confirmed ?? known.name,
      attempt: 0,
      timer: null,
    });
    this.applyRenameOverlay();
    this.renderSessions(true);
    void this.flushRename(id);
  }

  private async flushRename(id: string): Promise<void> {
    const pending = this.renames.get(id);
    if (!pending) return;

    let resp: Response | null = null;
    try {
      resp = await fetch(`./api/sessions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: pending.target }),
      });
    } catch {
      resp = null;
    }
    // A newer rename for this id owns the transaction now.
    if (this.renames.get(id) !== pending) return;

    if (resp?.ok) {
      const info = (await resp.json().catch(() => null)) as SessionInfo | null;
      this.renames.delete(id);
      if (info) this.mergeSessionInfo(info, true);
      this.renderSessions(true);
      return;
    }

    if (resp && resp.status === 401) {
      this.rollbackRename(id, "Rename failed: terminal locked.");
      this.lockSession(
        "Session locked after inactivity. Your terminal is untouched — enter OTP to resume."
      );
      return;
    }

    if (resp && resp.status < 500) {
      // Permanent (bad name, session gone): retrying cannot help.
      let message = `HTTP ${resp.status}`;
      try {
        const body = (await resp.json()) as { error?: string; message?: string };
        message = body.message || body.error || message;
      } catch {
        // keep the status code
      }
      this.rollbackRename(id, `Rename failed: ${message}`);
      return;
    }

    // Network error or 5xx: transient, retry with backoff before giving up.
    if (resp) {
      try {
        const body = (await resp.json()) as { message?: string; error?: string };
        pending.lastError = body.message || body.error;
      } catch {
        pending.lastError = `HTTP ${resp.status}`;
      }
    }
    if (pending.attempt < RENAME_RETRY_DELAYS_MS.length) {
      const delay = RENAME_RETRY_DELAYS_MS[pending.attempt];
      pending.attempt += 1;
      pending.timer = window.setTimeout(() => {
        pending.timer = null;
        void this.flushRename(id);
      }, delay);
      return;
    }
    this.rollbackRename(
      id,
      pending.lastError
        ? `Rename failed: ${pending.lastError}`
        : "Rename failed: server unreachable. Name restored."
    );
  }

  private rollbackRename(id: string, message: string): void {
    const pending = this.renames.get(id);
    if (!pending) return;
    if (pending.timer !== null) window.clearTimeout(pending.timer);
    this.renames.delete(id);
    const sess = this.sessions.find((s) => s.id === id);
    if (sess) sess.name = pending.confirmed;
    this.renderSessions(true);
    this.toast(message);
    // The failure may have happened AFTER the server committed (lost response),
    // so re-read the authoritative list instead of trusting the rollback alone.
    if (this.authenticated) void this.refreshSessions();
  }

  /** Re-applies optimistic names on top of a server-provided list. */
  private applyRenameOverlay(): void {
    for (const [id, pending] of this.renames) {
      const sess = this.sessions.find((s) => s.id === id);
      if (sess) sess.name = pending.target;
    }
  }

  /**
   * Merges a server list into the local cache without losing newer names.
   * `refreshSessions()` replaces the list wholesale; a GET that was already in
   * flight when a rename committed carries the old name and used to revert it.
   */
  private reconcileSessions(incoming: SessionInfo[]): void {
    const previous = new Map(this.sessions.map((s) => [s.id, s]));
    this.sessions = incoming.map((next) =>
      this.mergeOne(previous.get(next.id), next, this.renames.get(next.id))
    );
  }

  /**
   * Name is versioned by `name_rev` (an in-flight optimistic rename wins until
   * its PATCH resolves); every other field is last-write-wins.
   */
  private mergeOne(
    current: SessionInfo | undefined,
    incoming: SessionInfo,
    pending: PendingRename | undefined
  ): SessionInfo {
    if (!current) return incoming;
    const merged: SessionInfo = { ...current, ...incoming };
    const knownRev = current.name_rev ?? 0;
    if (pending) {
      merged.name = pending.target;
      merged.name_rev = knownRev;
    } else if (knownRev > (incoming.name_rev ?? 0)) {
      // Stale snapshot: keep the newer name, accept whatever else it updated.
      merged.name = current.name;
      merged.name_rev = knownRev;
    }
    return merged;
  }

  /**
   * Merges one authoritative `SessionInfo` into the list (WS `session` frames and
   * rename responses), so neither a push that raced an in-flight PATCH nor an
   * out-of-order frame can visually revert a rename.
   */
  private mergeSessionInfo(info: SessionInfo, fromOwnWrite = false): void {
    const idx = this.sessions.findIndex((s) => s.id === info.id);
    if (idx < 0) return;
    const pending = fromOwnWrite ? undefined : this.renames.get(info.id);
    this.sessions[idx] = this.mergeOne(this.sessions[idx], info, pending);
    this.renderSessions();
  }

  /**
   * Asks for a session name in an in-DOM dialog instead of `window.prompt`.
   * Native prompts can be suppressed by the browser ("prevent this page from
   * creating additional dialogs"), are blocked in some mobile/PWA contexts and
   * return `null` with no signal — which is how a rename used to just not
   * happen. This always resolves exactly once: submit -> string, cancel -> null.
   */
  private openRenameDialog(sess: SessionInfo): Promise<string | null> {
    const overlay = this.renameOverlay;
    const input = this.renameInput;
    this.renameTargetEl.textContent = `${sess.name} · ${sess.id.slice(0, 6)}`;
    input.value = sess.name;
    this.renameHint.classList.add("hidden");
    overlay.classList.remove("hidden");
    overlay.setAttribute("aria-hidden", "false");

    return new Promise<string | null>((resolve) => {
      let settled = false;
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          finish(null);
        }
      };
      const onBackdrop = (ev: MouseEvent) => {
        if (ev.target === overlay) finish(null);
      };
      const onSubmit = (ev: Event) => {
        ev.preventDefault();
        finish(input.value);
      };
      const onCancel = (ev: Event) => {
        ev.preventDefault();
        finish(null);
      };
      const onInput = () => {
        const clean = normalizeSessionName(input.value);
        const over =
          Array.from(input.value.replace(/[\u0000-\u001f\u007f]/g, "").trim()).length >
          RENAME_MAX_CHARS;
        const hint = !clean
          ? "Name cannot be empty."
          : over
            ? `Trimmed to ${RENAME_MAX_CHARS} characters.`
            : "";
        this.renameHint.textContent = hint;
        this.renameHint.classList.toggle("hidden", hint.length === 0);
      };
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        overlay.classList.add("hidden");
        overlay.setAttribute("aria-hidden", "true");
        this.renameForm.removeEventListener("submit", onSubmit);
        this.renameCancel.removeEventListener("click", onCancel);
        overlay.removeEventListener("mousedown", onBackdrop);
        document.removeEventListener("keydown", onKey, true);
        input.removeEventListener("input", onInput);
        this.view?.focus();
        resolve(value);
      };
      this.renameForm.addEventListener("submit", onSubmit);
      this.renameCancel.addEventListener("click", onCancel);
      overlay.addEventListener("mousedown", onBackdrop);
      document.addEventListener("keydown", onKey, true);
      input.addEventListener("input", onInput);
      window.setTimeout(() => {
        input.focus();
        input.select();
      }, 20);
    });
  }

  private toast(message: string): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.remove("hidden");
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add("hidden");
      this.toastTimer = null;
    }, 3000);
  }

  private connectWs(): void {
    if (!this.authenticated) return;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const base = location.pathname.endsWith("/")
      ? location.pathname
      : `${location.pathname}/`;
    const wsUrl = `${proto}//${location.host}${base}ws`;

    this.setConnState("connecting");
    this.wsEverOpenedThisAttempt = false;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      this.wsEverOpenedThisAttempt = true;
      this.reconnectAttempt = 0;
      this.setConnState("online");
      // A new socket is a new server-side connection id: the active-window role
      // must be negotiated again (attach reply), never inherited.
      this.activeDeclaredOnConnection = false;
      this.attachActiveSession(false);
      this.flushPendingInputs();
      this.startHeartbeat();
    };

    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const frame = decodeServerFrame(ev.data);
      if (!frame) return;

      switch (frame.type) {
        case "output":
          // Strict attach gate: drop any in-flight bytes from an outgoing tab
          // that arrived before the server acknowledged OP_ATTACH for this tab.
          if (this.attachedSessionId !== this.activeSessionId) break;
          this.view.writeChunk(frame.data, frame.endSeq, false);
          break;
        case "snapshot":
          if (this.attachedSessionId !== this.activeSessionId) break;
          // A snapshot replaces the screen: any optimistic ink painted over the old
          // one would survive as a duplicate glyph on top of the fresh content.
          if (frame.fullReset) {
            this.localEcho?.clear();
            this.autocomplete?.clear();
            // A full snapshot replaces the locally reflowed buffer: the replica is
            // authoritative again (and only then is it safe to cache).
            this.bufferTrusted = true;
            this.rememberSnapshot(frame.data, frame.endSeq);
          }
          this.view.writeChunk(frame.data, frame.endSeq, frame.fullReset);
          break;
        case "pong": {
          const rtt = Math.max(0, Number(BigInt(Date.now()) - frame.clientTsMs));
          this.rttBadge.textContent = `${rtt}ms`;
          this.localEcho?.updateRtt(rtt);
          this.pongMisses = 0;
          if (this.pongWatchdog !== null) {
            window.clearTimeout(this.pongWatchdog);
            this.pongWatchdog = null;
          }
          break;
        }
        case "complete_res":
          if (this.effectiveRenderMode === "blocks") {
            this.warpInput.onCompleteResponse(frame.seq, frame.items);
          } else {
            this.autocomplete.onResponse(frame.seq, frame.items);
          }
          break;
        case "complete_index":
          if (this.attachedSessionId !== this.activeSessionId) break;
          this.localCompleter.updateIndex(frame.payload);
          break;
        case "context": {
          if (this.attachedSessionId !== this.activeSessionId) break;
          const shortCwd = frame.info.cwd.replace(/^\/root(?=\/|$)/, "~") || "~";
          if (shortCwd !== this.lastCtx.cwd) {
            this.lastCtx.cwd = shortCwd;
            this.ctxCwd.textContent = shortCwd;
            this.ctxCwd.title = frame.info.cwd;
          }
          const branch = frame.info.git_branch ?? "";
          if (branch !== this.lastCtx.branch) {
            this.lastCtx.branch = branch;
            if (branch) {
              this.ctxBranch.textContent = `⎇ ${branch}`;
              this.ctxBranch.classList.remove("hidden");
            } else {
              this.ctxBranch.classList.add("hidden");
            }
          }
          const proc = frame.info.fg_command || "shell";
          if (proc !== this.lastCtx.proc) {
            this.lastCtx.proc = proc;
            this.ctxProc.textContent = `● ${proc}`;
          }
          const echoEnabled = frame.info.echo_enabled !== false;
          const shellSafe =
            !frame.info.alt_screen && echoEnabled && isInteractiveShell(frame.info.fg_command);
          this.ctxAltScreen = frame.info.alt_screen;
          this.ctxEchoEnabled = echoEnabled;
          this.ctxMouseActive = frame.info.mouse_active === true;
          this.ctxInCopyMode = frame.info.in_copy_mode === true;
          this.warpInput?.setContext(frame.info.cwd, frame.info.git_branch);
          this.localEcho?.updateContext(frame.info.alt_screen, echoEnabled, frame.info.fg_command);
          this.autocomplete?.updateContext(shellSafe);
          this.updateRenderMode();
          break;
        }
        case "block_sync": {
          if (frame.payload.session_id !== this.activeSessionId) break;
          this.osc133Active = frame.payload.osc133_active;
          this.warpBlocks?.applySync(frame.payload);
          // Keep the session's own block list so switching back is instant and
          // never shows the other tab's commands.
          if (this.activeSessionId) {
            const st = this.uiStates.get(this.activeSessionId) ?? defaultSessionUiState();
            st.blockSync = frame.payload;
            st.osc133Active = frame.payload.osc133_active;
            st.effectiveRenderMode = this.effectiveRenderMode;
            this.uiStates.set(this.activeSessionId, st);
          }
          this.warpInput?.setContext(frame.payload.cwd, this.lastCtx.branch || undefined);
          this.updateRenderMode();
          break;
        }
        case "block_event": {
          if (this.attachedSessionId !== this.activeSessionId) break;
          const prevOsc = this.osc133Active;
          this.osc133Active = true;
          this.warpBlocks?.applyEvent(frame.event);
          if (frame.event.kind === "prompt_ready") {
            this.warpInput?.setContext(frame.event.cwd, this.lastCtx.branch || undefined);
            if (this.ctxAltScreen) {
              this.ctxAltScreen = false;
              this.updateRenderMode();
            }
          } else if (frame.event.kind === "tui_detected") {
            // Instant 0ms handoff to Line/TUI Mode when an Agent CLI or TUI starts
            if (!this.ctxAltScreen) {
              this.ctxAltScreen = true;
              this.updateRenderMode();
            }
          } else if (frame.event.kind === "block_finish") {
            if (this.ctxAltScreen) {
              this.ctxAltScreen = false;
              this.updateRenderMode();
            }
          } else if (!prevOsc) {
            this.updateRenderMode();
          }
          break;
        }
        case "render": {
          // Ignore an answer to an attach we have already superseded (e.g. the
          // render mode was re-negotiated before the first reply arrived).
          if (frame.payload.nonce !== undefined && frame.payload.nonce !== this.attachNonce) break;
          // The server confirms whether this connection is mirrored.
          this.mirrorMode = frame.payload.enabled;
          // Only a refusal of an actual request counts (the server answers every
          // attach, including the normal non-mirror ones).
          if (!frame.payload.enabled && this.mirrorAsked) this.mirrorRefused = true;
          if (this.mirrorMode) {
            this.followingPane = false;
            this.view.setFollowingPane(false);
            this.sizeBadge.classList.add("claimable");
          }
          break;
        }
        case "session": {
          this.mergeSessionInfo(frame.info);
          this.onSessionInfo(frame.info);
          break;
        }
        case "auth_lock":
          this.lockSession(
            "Session locked after inactivity. Your terminal is untouched — enter OTP to resume."
          );
          break;
        case "error":
          console.warn("[oterm server error]", frame.code, frame.message);
          break;
      }
    };

    ws.onclose = (ev) => {
      this.stopHeartbeat();
      if (this.ws !== ws) return;
      this.ws = null;
      this.resetPendingAck();
      this.localEcho?.clear();

      if (ev.code === WS_CLOSE_AUTH_EXPIRED) {
        this.lockSession(
          "Session locked after inactivity. Your terminal is untouched — enter OTP to resume."
        );
        return;
      }
      if (!this.authenticated) return;

      this.setConnState("offline");
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  }

  /**
   * Restores the last active session's screen from this device's cache.
   * Runs before the socket connects; the subsequent attach replays only the bytes
   * that arrived after the cached offset (or a snapshot, which overwrites this).
   */
  private async restoreCachedSession(): Promise<void> {
    const id = this.activeSessionId;
    if (!id) return;
    const key = this.cacheKey(id);
    const entry = await loadSessionCache(key);
    if (!entry || entry.id !== key) return;
    // A serialization is only a faithful picture of the screen at the grid it was
    // captured at. Replaying it into a different grid re-wraps every line (the
    // "one line becomes several lines" symptom), so the cache is skipped and the
    // server snapshot paints instead.
    const grid = this.view.gridSize();
    if (entry.cols !== grid.cols || entry.rows !== grid.rows) return;
    this.view.restoreSnapshot(entry.data, entry.scrollBack ?? 0);
    const seq = BigInt(entry.seq);
    this.lastSeqBySession.set(id, seq);
    // Remember whether this entry may be resumed with a delta (see `consistent`).
    this.sessionCache.set(id, {
      data: entry.data,
      seq,
      scrollBack: entry.scrollBack ?? 0,
      cols: entry.cols,
      rows: entry.rows,
    });
  }

  /**
   * Stores the server's own snapshot bytes for this session.
   *
   * Only server-authored state is cacheable: it is exactly what the pane showed at
   * `endSeq`, so replaying it and resuming with a delta is exact. A locally
   * serialized screen (the previous design) could disagree with the pane — reflow,
   * prediction, mid-write capture — and replaying it duplicated or re-wrapped
   * lines, which is the bug this replaces.
   */
  private rememberSnapshot(data: Uint8Array, endSeq: bigint): void {
    const id = this.activeSessionId;
    if (!id || !data || data.length === 0 || data.length > MAX_CACHE_BYTES) return;
    // Copy: the frame buffer is backed by the socket's ArrayBuffer.
    const copy = new Uint8Array(data.length);
    copy.set(data);
    this.sessionCache.delete(id);
    this.sessionCache.set(id, {
      data: copy,
      seq: endSeq,
      scrollBack: this.view?.scrollBackLines() ?? 0,
      cols: this.view?.term.cols ?? 0,
      rows: this.view?.term.rows ?? 0,
    });
    while (this.sessionCache.size > CACHE_MEMORY_ENTRIES) {
      const oldest = this.sessionCache.keys().next().value;
      if (oldest === undefined) break;
      this.sessionCache.delete(oldest);
    }
    this.persistSessionCache(id);
  }

  /** Kept for call sites that want to flush the pending cache write. */
  private captureSessionCache(_id: string | null): void {
    // Nothing to do: snapshots are cached as they arrive (see rememberSnapshot).
  }

  private scheduleCacheSave(): void {
    if (this.cacheSaveTimer !== null) return;
    this.cacheSaveTimer = window.setTimeout(() => {
      this.cacheSaveTimer = null;
      this.flushSessionCache();
    }, CACHE_SAVE_DEBOUNCE_MS);
  }

  /** Persists the active session's screen (memory + IndexedDB). */
  private flushSessionCache(): void {
    if (this.cacheSaveTimer !== null) {
      window.clearTimeout(this.cacheSaveTimer);
      this.cacheSaveTimer = null;
    }
    const id = this.activeSessionId;
    if (!id || !this.authenticated) return;
    // Serialize only when the parser is caught up: a snapshot taken mid-write can
    // contain bytes newer than the offset we store with it, and replaying the
    // delta after it would duplicate exactly those lines.
    if (!this.view.isIdle) {
      this.cacheSaveTimer = window.setTimeout(() => {
        this.cacheSaveTimer = null;
        this.flushSessionCache();
      }, 120);
      return;
    }
    this.captureSessionCache(id);
    this.persistSessionCache(id);
  }

  /**
   * Cache key: one origin (e.g. xyz69.top) can serve several backends under
   * different paths (/oterm-sg, /oterm-cn), so scope the entry to the path.
   */
  private cacheKey(id: string): string {
    return `${location.pathname.replace(/\/+$/, "")}#${id}`;
  }

  /** Writes one already-captured screen to IndexedDB (never re-serializes). */
  private persistSessionCache(id: string | null): void {
    if (!id) return;
    const entry = this.sessionCache.get(id);
    if (!entry) return;
    void saveSessionCache({
      id: this.cacheKey(id),
      seq: entry.seq.toString(),
      data: entry.data,
      cols: entry.cols,
      rows: entry.rows,
      scrollBack: entry.scrollBack,
      savedAt: Date.now(),
    });
  }

  /**
   * After our own grid change, re-request the screen from the server.
   * Debounced so a burst (iOS keyboard animation, rotation) costs one snapshot.
   */
  private scheduleGridResync(): void {
    if (this.resyncTimer !== null) return;
    // Pin the session: a resync requested for a session that the user is
    // switching away from must not replace the incoming session's screen.
    const sessionId = this.activeSessionId;
    this.resyncTimer = window.setTimeout(() => {
      this.resyncTimer = null;
      if (!this.authenticated || this.activeSessionId !== sessionId) return;
      if (this.attachedSessionId !== this.activeSessionId) return;
      const g = this.view.gridSize();
      this.attachGrid(g.cols, g.rows, 0n);
    }, 140);
  }

  /** Sends ATTACH with an explicit grid (used for adopting, not claiming). */
  private attachGrid(cols: number, rows: number, lastSeq: bigint): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.activeSessionId) return;
    this.attachNonce = (this.attachNonce + 1) >>> 0;
    this.ws.send(
      encodeAttach(
        this.activeSessionId,
        lastSeq,
        cols,
        rows,
        this.mirrorMode ? true : undefined,
        this.attachNonce
      )
    );
  }

  private attachActiveSession(forceFullSnapshot: boolean): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.activeSessionId) {
      return;
    }
    // Note: a cached offset from a *previous* server process (page cached, then
    // oterm restarted so the byte ring starts at 0 again) is detected server-side:
    // `slice_from` answers a full snapshot for any offset ahead of its own end_seq.
    // No client-side epoch heuristic is needed (and a stale `sessions[].end_seq`
    // made that heuristic false-positive on busy sessions).
    //
    // Session isolation: the incoming view is authoritative about what it has
    // already parsed, so the resume offset comes from the view itself rather
    // than from a bookkeeping map. Per-session context/render state is NOT
    // reset here — it was restored from `uiStates` by the switch and a
    // reconnect must not flip a live TUI session's surface.
    this.attachedSessionId = null;
    // Fresh attach = fresh connection id on the server: the active-window role
    // arrives with the attach reply (`SessionInfo.active`), never carried over
    // from the previous socket.
    this.activeClient = false;
    // Mirror decision: the pane's grid comes from the session list (it is what
    // the PTY is currently laid out for). If this screen cannot show it, ask the
    // server to re-render at our own grid instead of adopting and mutating the
    // session — that is what keeps a phone from constraining a desktop.
    const paneCols = this.activeSession()?.cols || this.paneCols;
    const wantRender = !this.claimAfterMirror && paneCols > 0 && !this.view.canDisplayGrid(paneCols);
    this.mirrorMode = wantRender;
    this.mirrorAsked = wantRender;
    this.mirrorRefused = false;
    if (this.mirrorMode) {
      // Our own grid is authoritative; `fitNow` must be allowed to size it.
      this.followingPane = false;
      this.view.setFollowingPane(false);
    } else {
      this.view.setFollowingPane(this.followingPane);
    }
    const { cols, rows } = this.view.fitNow();
    // A mirror's byte offsets are synthetic and per-connection: always start at 0
    // so the first frame (a full screen) is applied to a clean terminal.
    const lastSeq = this.mirrorMode || forceFullSnapshot ? 0n : this.view.lastAppliedSeq;
    this.attachNonce = (this.attachNonce + 1) >>> 0;
    this.ws.send(
      encodeAttach(
        this.activeSessionId,
        lastSeq,
        cols,
        rows,
        this.mirrorMode ? true : undefined,
        this.attachNonce
      )
    );
  }

  private submitWarpCommand(cmd: string): void {
    const trimmed = cmd.trim();
    if (trimmed.length >= 2 && this.ws && this.ws.readyState === WebSocket.OPEN && this.activeSessionId) {
      this.ws.send(encodeCmdRecord(trimmed));
    }
    if (cmd.includes("\n")) {
      // Multi-line command/text: wrap in bracketed paste so bash/zsh/TUIs
      // receive it atomically instead of executing every line separately.
      const sanitized = cmd.replace(/\x1b\[20[01]~/g, "").replace(/\r?\n/g, "\r");
      this.sendInput(`\x1b[200~${sanitized}\x1b[201~\r`);
      return;
    }
    this.sendInput(cmd + "\r");
  }

  private setUserRenderMode(mode: "blocks" | "raw", announce = false): void {
    this.userRenderMode = mode;
    try {
      localStorage.setItem(RENDER_MODE_STORAGE_KEY, mode);
    } catch {
      // ignore
    }
    if (announce) {
      if (mode === "raw") {
        this.toast("Line Mode");
      } else if (!this.osc133Active) {
        this.toast("Block Mode needs a new session (OSC 133)");
      } else {
        this.toast("Block Mode · Content Reshape");
      }
    }
    this.updateRenderMode();
  }

  private toggleUserRenderMode(): void {
    this.setUserRenderMode(this.userRenderMode === "blocks" ? "raw" : "blocks", true);
  }

  private updateRenderMode(force = false): void {
    const wantBlocks =
      this.userRenderMode === "blocks" &&
      this.osc133Active &&
      !this.ctxAltScreen &&
      this.ctxEchoEnabled;
    const next: "blocks" | "raw" = wantBlocks ? "blocks" : "raw";
    const changed = next !== this.effectiveRenderMode;
    const isCoarse = window.matchMedia("(pointer: coarse)").matches;
    const isMobileTui =
      next === "raw" &&
      window.matchMedia("(max-width: 640px)").matches &&
      (this.ctxAltScreen || !this.ctxEchoEnabled || (this.lastCtx.proc !== "" && !isInteractiveShell(this.lastCtx.proc)));
    const hideCtxBar = next === "blocks" || isMobileTui;
    const nextBtnText =
      next === "blocks"
        ? "Blocks"
        : this.userRenderMode === "blocks" && this.osc133Active && (this.ctxAltScreen || !this.ctxEchoEnabled)
          ? "TUI"
          : "Line";

    const ctxChanged = this.contextBarEl.classList.contains("hidden") !== hideCtxBar;
    const btnChanged = this.btnRenderMode.textContent !== nextBtnText;
    // Short-circuit when nothing changed to avoid redundant DOM mutations.
    // `force` is the session switch: the state was restored, but the DOM still
    // shows the surface of the session that was just hidden.
    if (!force && !changed && !ctxChanged && !btnChanged) {
      return;
    }

    this.effectiveRenderMode = next;

    // Reconcile mobile keyboard state BEFORE hiding the previous surface via display:none,
    // otherwise mobile browsers fail to fire blur on the hidden textarea and leave keyboard
    // state permanently desynced.
    if (changed && isCoarse) {
      const warpEl = document.getElementById("warp-input") as HTMLTextAreaElement | null;
      if (next === "blocks") {
        if (this.view.isMobileKeyboardOpen()) {
          this.view.closeMobileKeyboard();
        }
        this.mobile.setKeyboardActive(false);
      } else {
        if (warpEl && document.activeElement === warpEl) {
          warpEl.blur();
        }
        this.mobile.setKeyboardActive(false);
      }
    }

    this.warpViewEl.classList.toggle("hidden", next !== "blocks");
    this.terminalMountEl.classList.toggle("hidden", next === "blocks");
    this.contextBarEl.classList.toggle("hidden", hideCtxBar);
    if (next === "blocks") {
      this.stickyPill.classList.add("hidden");
    }

    this.btnRenderMode.classList.toggle("active", next === "blocks");
    this.btnRenderMode.textContent = nextBtnText;
    if (nextBtnText === "Blocks") {
      this.btnRenderMode.title = "Block Mode active (click or Alt+B for Line Mode)";
    } else if (nextBtnText === "TUI") {
      this.btnRenderMode.title = "Auto-switched to Line Mode for interactive TUI";
    } else {
      this.btnRenderMode.title = "Line Mode (click or Alt+B for Block Mode)";
    }

    if (changed || ctxChanged) {
      if (next === "raw") {
        window.requestAnimationFrame(() => {
          this.view.fitNow();
          if (changed) this.view.focus();
        });
      } else {
        this.warpBlocks?.scrollToBottom();
        if (changed && !isCoarse) {
          this.warpInput?.focus();
        }
      }
    }
  }

  /**
   * History pill (with the ↓ Latest FAB inside it) visibility. Shown when
   * scrolled up locally OR when touch scrolling handed off into tmux
   * copy-mode — in the latter state the local viewport is snapped to the
   * bottom, so scroll state alone would hide the only affordance that
   * unwinds copy-mode.
   */
  /**
   * Debounced: a follower whose grid no longer fits at the font floor switches to
   * per-client rendering. Resizes arrive in bursts (keyboard animation, window
   * drag), so the decision waits for the layout to settle and is re-verified
   * against the real measurement before re-attaching.
   */
  private scheduleUnfitAudit(): void {
    if (this.unfitTimer !== null) return;
    this.unfitTimer = window.setTimeout(() => {
      this.unfitTimer = null;
      if (!this.authenticated || !this.activeSessionId) return;
      if (this.attachedSessionId !== this.activeSessionId) return;
      if (this.mirrorMode || this.mirrorRefused) return;
      if (this.view.gridFitsContainer()) return;
      this.attachActiveSession(false);
    }, 220);
  }

  /**
   * A follower that cannot show the grid becomes a mirror (the server renders
   * for this screen). Returns true when the caller should stop processing this
   * frame; false only when mirroring is unavailable and the badge warning is the
   * remaining option.
   */
  private requestMirrorOrWarn(cols: number): boolean {
    if (this.mirrorMode) {
      this.warnGridDoesNotFit(cols);
      return false;
    }
    if (this.mirrorRefused) {
      this.warnGridDoesNotFit(cols);
      return false;
    }
    this.attachActiveSession(false);
    return true;
  }

  /**
   * Says (once per geometry) that this screen physically cannot show all of the
   * session's columns, and points at the one-tap fix. Silent clipping is what
   * made this look like "the terminal eats characters".
   */
  private warnGridDoesNotFit(cols: number): void {
    const key = `${cols}x${this.view.gridSize().cols}`;
    if (this.gridWarnKey === key) return;
    this.gridWarnKey = key;
    // Persistent, not a 3 s toast: the condition lasts until the grid changes.
    this.sizeBadge.classList.add("claimable", "grid-clipped");
    this.sizeBadge.title = `Session is ${cols} columns; this screen shows ${this.view.gridSize().cols}. Click to fit this screen.`;
    this.toast(`Session is ${cols} columns wide — this screen shows ${this.view.gridSize().cols}. Tap the size badge to fit.`);
  }

  private syncStickyPill(atBottom: boolean, linesAbove: number): void {
    const show = !atBottom || this.serverScrollEngaged;
    this.stickyPill.classList.toggle("hidden", !show);
    if (this.serverScrollEngaged) {
      this.stickyLinesText.textContent = "↑ tmux history";
    } else if (!atBottom) {
      this.stickyLinesText.textContent = `↑ ${linesAbove} lines above`;
    }
  }

  private sendInput(data: string): void {
    if (!this.authenticated) return;
    // Typing means "live": if touch scrolling handed off into tmux copy-mode
    // (past the top of the local buffer), unwind it first so keystrokes land
    // in the live pane, not in copy-mode. Mouse reports themselves (ours or
    // xterm's own desktop-wheel forwarding) are exempt — they ARE the scroll
    // machinery. The exemption must cover every SGR mouse prefix, including
    // the Alt-bit wheel reports (72;/73;) mobile.ts sends for pi: when it
    // only matched 64;/65;, each alt-bit report first triggered an unwind
    // down that cancelled the previous report (pi fast swipes netted ~0).
    if (
      this.touchScroll &&
      !data.startsWith("\x1b[<")
    ) {
      this.touchScroll.returnToLive();
    }
    // NOTE: typing DOES claim the active-window role (the grid baseline) — the
    // device the human is operating owns the grid; peers follow passively. The
    // claim is sent before the input frame so ordering on this socket is
    // ACTIVATE → INPUT → (if we were passive) RESIZE once the role lands.
    this.declareActive();
    // Optimistic paint first: the glyph must appear now, not after the WAN RTT.
    this.localEcho?.onUserInput(data);
    this.autocomplete?.onUserInput();

    this.outBuf += data;
    // Control keys / escape sequences / pastes are time-sensitive: no batching.
    if (data.length > 1 || INPUT_CONTROL_RE.test(data)) {
      this.flushInput();
      return;
    }
    if (this.outBufTimer === null) {
      this.outBufTimer = window.setTimeout(() => {
        this.outBufTimer = null;
        this.flushInput();
      }, INPUT_BATCH_MS);
    }
  }

  /** Sends every queued keystroke as one INPUT frame (or buffers it offline). */
  private flushInput(): void {
    if (this.outBufTimer !== null) {
      window.clearTimeout(this.outBufTimer);
      this.outBufTimer = null;
    }
    if (this.outBuf.length === 0) return;
    const payload = this.outBuf;
    this.outBuf = "";
    const attached =
      this.ws?.readyState === WebSocket.OPEN && this.attachedSessionId === this.activeSessionId;
    if (attached) {
      this.ws!.send(encodeInput(payload));
      this.recordUserActivity(true);
      return;
    }
    // Buffer across brief network blips / reconnects so typing is never dropped
    if (this.pendingInputBytes + payload.length <= PENDING_INPUT_MAX_BYTES) {
      this.pendingInputs.push({ data: payload, ts: Date.now() });
      this.pendingInputBytes += payload.length;
    }
  }

  private dropQueuedInput(): void {
    if (this.outBufTimer !== null) {
      window.clearTimeout(this.outBufTimer);
      this.outBufTimer = null;
    }
    this.outBuf = "";
  }

  private flushPendingInputs(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.pendingInputs.length === 0) {
      return;
    }
    const now = Date.now();
    const items = this.pendingInputs;
    this.pendingInputs = [];
    this.pendingInputBytes = 0;
    let combined = "";
    for (const item of items) {
      if (now - item.ts <= PENDING_INPUT_MAX_AGE_MS) {
        combined += item.data;
      }
    }
    if (combined.length > 0) {
      this.ws.send(encodeInput(combined));
      this.recordUserActivity(true);
    }
  }

  private queueAck(endSeq: bigint, byteCount: number): void {
    this.pendingAckSeq = endSeq;
    this.pendingAckBytes += byteCount;
    if (this.pendingAckBytes >= ACK_IMMEDIATE_BYTES) {
      this.flushAck();
      return;
    }
    if (this.ackFlushTimer === null) {
      this.ackFlushTimer = window.setTimeout(() => {
        this.ackFlushTimer = null;
        this.flushAck();
      }, ACK_COALESCE_MS);
    }
  }

  private flushAck(): void {
    if (this.ackFlushTimer !== null) {
      window.clearTimeout(this.ackFlushTimer);
      this.ackFlushTimer = null;
    }
    if (this.pendingAckSeq !== null && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(encodeAck(this.pendingAckSeq));
    }
    this.pendingAckSeq = null;
    this.pendingAckBytes = 0;
  }

  private resetPendingAck(): void {
    if (this.ackFlushTimer !== null) {
      window.clearTimeout(this.ackFlushTimer);
      this.ackFlushTimer = null;
    }
    this.pendingAckSeq = null;
    this.pendingAckBytes = 0;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pongMisses = 0;
    this.sendPing();
    this.pingTimer = window.setInterval(() => this.sendPing(), PING_INTERVAL_MS);
  }

  private sendPing(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(encodePing(BigInt(Date.now())));
    // Keep session alive while user is actively viewing the foreground tab
    // (even without typing/clicking, e.g. watching long-running tasks).
    // When tab is hidden/minimized/locked, stop renewing so idle lock triggers normally.
    if (
      this.authenticated &&
      document.visibilityState === "visible" &&
      Date.now() - this.lastTouchSentAtMs >= 20_000
    ) {
      this.flushActivityTouch();
    }
    if (this.pongWatchdog !== null) window.clearTimeout(this.pongWatchdog);
    this.pongWatchdog = window.setTimeout(() => {
      // Require two consecutive misses before declaring the socket half-open:
      // on jittery links a single delayed pong (RTT spikes well above 1s) must
      // not tear down an otherwise healthy connection.
      this.pongMisses += 1;
      if (this.pongMisses >= 2) {
        this.pongMisses = 0;
        // Half-open connection detected; force reconnect
        try {
          this.ws?.close(4000, "pong_timeout");
        } catch {
          // ignore
        }
      }
    }, PONG_TIMEOUT_MS);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongWatchdog !== null) {
      window.clearTimeout(this.pongWatchdog);
      this.pongWatchdog = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || !this.authenticated) return;
    // Fast exponential backoff (200ms -> 400ms -> 800ms -> 1.6s -> 3s cap) for harsh networks
    const baseDelay = Math.min(3000, 200 * Math.pow(2, this.reconnectAttempt));
    const jitter = Math.floor(Math.random() * 150);
    const shouldCheckAuth = !this.wsEverOpenedThisAttempt && this.reconnectAttempt >= 1;
    this.reconnectAttempt++;
    this.reconnectTimer = window.setTimeout(async () => {
      this.reconnectTimer = null;
      if (shouldCheckAuth) {
        try {
          const r = await fetch("./api/auth/status", { cache: "no-store" });
          const d = (await r.json()) as {
            authenticated: boolean;
            ttl_secs: number;
            auth_ttl_max?: number;
          };
          if (!d.authenticated) {
            this.lockSession(
              "Session locked after inactivity. Your terminal is untouched — enter OTP to resume."
            );
            return;
          }
        } catch {
          this.scheduleReconnect();
          return;
        }
      }
      this.connectWs();
    }, baseDelay + jitter);
  }

  private setConnState(state: "online" | "connecting" | "offline" | "locked"): void {
    this.connDot.className = `dot dot-${state}`;
    if (state !== "online") {
      this.rttBadge.textContent = state === "locked" ? "locked" : "--ms";
    }
  }
}

const otermApp = new OtermApp();
void otermApp.start();

// Register relative-scope Service Worker for static asset caching (never intercepts navigation)
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js", { scope: "./", updateViaCache: "none" })
      .catch(() => {});
  });
}

// Opt-in debug handle for end-to-end tests (?debug): read-only inspection of
// terminal/session state without exposing it to normal users.
if (new URLSearchParams(location.search).has("debug")) {
  (window as unknown as { __oterm: OtermApp }).__oterm = otermApp;
}
