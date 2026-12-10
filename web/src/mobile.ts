// Mobile VirtualKeyboard API + visualViewport + sticky Ctrl/Alt accessory bar

export interface MobileController {
  transformInput: (data: string) => string;
  toggleBar: () => void;
  /** Hydrates shortcut metrics from the server after authentication. */
  hydrateFromServer: () => void;
  /** Syncs the visual active state of the topbar ⌨ keyboard toggle button. */
  setKeyboardActive: (open: boolean) => void;
  /** True when the OS soft keyboard is physically visible (via visualViewport / VirtualKeyboard). */
  isSoftKeyboardVisible: () => boolean;
  /** True once this session has observed an OS soft keyboard shrinking the viewport. */
  hasSeenSoftKeyboard: () => boolean;
}

interface KeyStat {
  count: number;
  score: number;
  lastUsedMs: number;
}

interface MobileKeyMetricsStore {
  version: 1;
  totalTaps: number;
  updatedAtMs: number;
  keys: Record<string, KeyStat>;
}

const METRICS_STORAGE_KEY = "oterm_mobile_key_metrics_v1";
const HALF_LIFE_MS = 7 * 24 * 3600 * 1000;
const REORDER_IDLE_MS = 3000;
const METRICS_FLUSH_MS = 4000;

function decayScore(score: number, lastUsedMs: number, now: number): number {
  if (score <= 0 || now <= lastUsedMs) return Math.max(0, score);
  return score * Math.pow(0.5, (now - lastUsedMs) / HALF_LIFE_MS);
}

function loadLocalMetrics(): MobileKeyMetricsStore {
  try {
    const raw = localStorage.getItem(METRICS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<MobileKeyMetricsStore>;
      if (parsed && typeof parsed === "object" && parsed.keys && typeof parsed.keys === "object") {
        return {
          version: 1,
          totalTaps: Number(parsed.totalTaps) || 0,
          updatedAtMs: Number(parsed.updatedAtMs) || 0,
          keys: parsed.keys,
        };
      }
    }
  } catch {
    // ignore corrupt storage
  }
  return { version: 1, totalTaps: 0, updatedAtMs: 0, keys: {} };
}

function saveLocalMetrics(store: MobileKeyMetricsStore): void {
  try {
    localStorage.setItem(METRICS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore quota errors
  }
}

export interface MobileSupportCallbacks {
  onSendInput: (data: string) => void;
  onPaste: () => void;
  onViewportResize: () => void;
  onFontAdjust?: (delta: number) => void;
  onInsertText?: (text: string) => boolean;
  onHistoryNav?: (dir: -1 | 1) => boolean;
  onSoftKeyboardChange?: (visible: boolean) => void;
}

export function initMobileSupport(cbs: MobileSupportCallbacks): MobileController {
  const {
    onSendInput,
    onPaste,
    onViewportResize,
    onFontAdjust,
    onInsertText,
    onHistoryNav,
    onSoftKeyboardChange,
  } = cbs;
  const bar = document.getElementById("mobile-bar")!;
  const topbarRight = document.querySelector<HTMLElement>(".topbar-right");
  const topKbdBtn = document.getElementById("btn-mobile-bar");
  const ctrlBtn = document.getElementById("mod-ctrl")!;
  const altBtn = document.getElementById("mod-alt")!;
  const pasteBtn = document.getElementById("btn-mobile-paste")!;
  const fontDecBtn = document.getElementById("btn-mobile-font-dec");
  const fontIncBtn = document.getElementById("btn-mobile-font-inc");

  let stickyCtrl = false;
  let stickyAlt = false;

  const isMobileLike =
    "ontouchstart" in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia("(pointer: coarse)").matches ||
    window.matchMedia("(max-width: 768px)").matches;
  // Always keep the shortcut bar visible on mobile/touch viewports; hide by
  // default only on desktop (where users can still toggle it via the topbar).
  bar.classList.toggle("hidden", !isMobileLike);

  // Note: do NOT set `navigator.virtualKeyboard.overlaysContent = true` here —
  // index.html uses `interactive-widget=resizes-content` so Chromium Android
  // shrinks the layout viewport cleanly above the soft keyboard.

  // visualViewport resize sync (iOS Safari + Android Chrome)
  // Coalesce to one rAF and ignore sub-pixel churn: the old code re-fit the
  // terminal (and reflowed the PTY) on every scroll event of the visual
  // viewport, which is exactly what made swiping feel like constant re-render.
  let lastW = 0;
  let lastH = 0;
  let baselineW = 0;
  let baselineH = 0;
  let softKeyboardVisible = false;
  let everSawSoftKeyboard = false;
  let syncRaf: number | null = null;
  let focusOutRecalTimer: number | null = null;
  const vk = (navigator as Navigator & {
    virtualKeyboard?: EventTarget & { boundingRect?: DOMRectReadOnly };
  }).virtualKeyboard;

  const isAnyEditableFocused = (): boolean => {
    const ae = document.activeElement as HTMLElement | null;
    if (!ae) return false;
    if (ae.isContentEditable) return true;
    if (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA") {
      const inp = ae as HTMLInputElement | HTMLTextAreaElement;
      if (inp.readOnly || inp.disabled || inp.inputMode === "none") return false;
      return true;
    }
    return false;
  };

  const updateSoftKeyboardState = (w: number, h: number) => {
    const winH = Math.round(window.innerHeight);
    const vkRectH = Math.round(vk?.boundingRect?.height ?? 0);
    const editableFocused = isAnyEditableFocused();

    // Track the un-shrunk baseline height per orientation so we detect soft
    // keyboards accurately on BOTH iOS Safari (visualViewport shrinks while
    // innerHeight stays full) and Android Chrome with
    // interactive-widget=resizes-content (both shrink together).
    if (baselineW === 0 || Math.abs(w - baselineW) > 40) {
      baselineW = w;
      baselineH = Math.max(h, winH);
    } else {
      const candidateMax = Math.max(h, winH);
      if (candidateMax > baselineH) {
        baselineH = candidateMax;
      } else if (
        !editableFocused &&
        vkRectH === 0 &&
        baselineH - candidateMax > 0 &&
        baselineH - candidateMax <= 120 &&
        candidateMax >= Math.round(window.screen.availHeight * 0.72)
      ) {
        // Only recalibrate downward for small browser-chrome shifts (<=120px,
        // e.g. URL bar reappearing) — NEVER for a 250–380px soft keyboard!
        baselineH = candidateMax;
      }
    }

    const vvShrink = Math.max(0, baselineH - h);
    const kbHeight = Math.max(vkRectH, vvShrink);
    const openThreshold = 130;
    const closeThreshold = 80;

    if (!softKeyboardVisible && kbHeight >= openThreshold) {
      softKeyboardVisible = true;
      everSawSoftKeyboard = true;
      onSoftKeyboardChange?.(true);
    } else if (softKeyboardVisible && kbHeight <= closeThreshold) {
      softKeyboardVisible = false;
      onSoftKeyboardChange?.(false);
    }
  };

  // Gentle safety net after focusout settles (800ms, well after keyboard close animation)
  document.addEventListener("focusout", () => {
    if (focusOutRecalTimer !== null) window.clearTimeout(focusOutRecalTimer);
    focusOutRecalTimer = window.setTimeout(() => {
      focusOutRecalTimer = null;
      if (!isAnyEditableFocused()) {
        const vv = window.visualViewport;
        const h = Math.round(vv ? vv.height : window.innerHeight);
        const w = Math.round(vv ? vv.width : window.innerWidth);
        if (h >= 100 && w >= 100) {
          updateSoftKeyboardState(w, h);
        }
      }
    }, 800);
  });

  const applyViewport = () => {
    const vv = window.visualViewport;
    // Snap back any iOS Safari viewport scroll drift when the soft keyboard opens.
    if (vv && (vv.offsetTop !== 0 || vv.offsetLeft !== 0)) {
      window.scrollTo(0, 0);
    }
    const h = Math.round(vv ? vv.height : window.innerHeight);
    const w = Math.round(vv ? vv.width : window.innerWidth);
    if (h < 100 || w < 100) return;
    updateSoftKeyboardState(w, h);
    if (h === lastH && w === lastW) return;
    lastH = h;
    lastW = w;
    // Update CSS viewport height smoothly; ResizeObserver on #terminal-mount
    // handles the debounced terminal fit once the keyboard animation settles,
    // avoiding duplicate mid-animation resize thrashing.
    document.documentElement.style.setProperty("--app-height", `${h}px`);
  };
  const syncViewport = () => {
    if (syncRaf !== null) return;
    syncRaf = window.requestAnimationFrame(() => {
      syncRaf = null;
      applyViewport();
    });
  };
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncViewport);
    window.visualViewport.addEventListener("scroll", syncViewport);
  }
  vk?.addEventListener("geometrychange", syncViewport);
  window.addEventListener("resize", syncViewport);
  window.addEventListener("orientationchange", () => window.setTimeout(syncViewport, 120));
  applyViewport();

  const updateModClasses = () => {
    ctrlBtn.classList.toggle("active", stickyCtrl);
    altBtn.classList.toggle("active", stickyAlt);
  };

  const applyModifiers = (data: string): string => {
    if (!stickyCtrl && !stickyAlt) return data;
    if (data.length === 1) {
      let out = data;
      if (stickyCtrl) {
        const code = data.toUpperCase().charCodeAt(0);
        if (code >= 64 && code <= 95) {
          out = String.fromCharCode(code - 64);
        } else if (data === " ") {
          out = "\x00";
        }
      }
      if (stickyAlt) {
        out = `\x1b${out}`;
      }
      stickyCtrl = false;
      stickyAlt = false;
      updateModClasses();
      return out;
    }
    stickyCtrl = false;
    stickyAlt = false;
    updateModClasses();
    return data;
  };

  // Dynamic usage-based shortcut ordering (bottom bar: frequent on left;
  // top-right bar: frequent on right for thumb reach) + persistent metrics.
  const defaultOrder = new Map<string, number>();
  const allButtons = Array.from(bar.querySelectorAll<HTMLButtonElement>("button[data-key-id]"));
  allButtons.forEach((b, idx) => {
    const id = b.dataset.keyId;
    if (id) defaultOrder.set(id, idx);
  });

  const topbarDefaultOrder = new Map<string, number>();
  if (topbarRight) {
    Array.from(topbarRight.querySelectorAll<HTMLButtonElement>("button[data-topbar-id]")).forEach(
      (b, idx) => {
        const id = b.dataset.topbarId;
        if (id) topbarDefaultOrder.set(id, idx);
      }
    );
  }

  const metrics = loadLocalMetrics();
  const pendingTaps: Record<string, number> = {};
  let reorderTimer: number | null = null;
  let flushTimer: number | null = null;
  let hydrated = false;

  const applyDynamicOrder = () => {
    const now = Date.now();
    // 1. Bottom shortcut bar: highest frecency on the LEFT
    const buttons = Array.from(bar.querySelectorAll<HTMLButtonElement>("button[data-key-id]"));
    buttons.sort((a, b) => {
      const idA = a.dataset.keyId || "";
      const idB = b.dataset.keyId || "";
      // Enter stays pinned last (CSS sticky-right) regardless of frecency:
      // reordering it under the thumb is exactly the agy annoyance this fixes.
      if (idA === "enter") return 1;
      if (idB === "enter") return -1;
      const stA = metrics.keys[idA];
      const stB = metrics.keys[idB];
      const scoreA = stA ? decayScore(stA.score, stA.lastUsedMs, now) : 0;
      const scoreB = stB ? decayScore(stB.score, stB.lastUsedMs, now) : 0;
      if (Math.abs(scoreB - scoreA) > 0.001) return scoreB - scoreA;
      return (defaultOrder.get(idA) ?? 999) - (defaultOrder.get(idB) ?? 999);
    });
    const current = Array.from(bar.children);
    let changed = current.length !== buttons.length;
    if (!changed) {
      for (let i = 0; i < buttons.length; i++) {
        if (current[i] !== buttons[i]) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      const frag = document.createDocumentFragment();
      for (const b of buttons) frag.appendChild(b);
      bar.appendChild(frag);
    }

    // 2. Top-right action bar: highest frecency on the RIGHT (ascending left->right)
    if (topbarRight) {
      const tbButtons = Array.from(
        topbarRight.querySelectorAll<HTMLButtonElement>("button[data-topbar-id]")
      );
      tbButtons.sort((a, b) => {
        const idA = a.dataset.topbarId || "";
        const idB = b.dataset.topbarId || "";
        const stA = metrics.keys[idA];
        const stB = metrics.keys[idB];
        const scoreA = stA ? decayScore(stA.score, stA.lastUsedMs, now) : 0;
        const scoreB = stB ? decayScore(stB.score, stB.lastUsedMs, now) : 0;
        if (Math.abs(scoreA - scoreB) > 0.001) return scoreA - scoreB;
        return (topbarDefaultOrder.get(idA) ?? 999) - (topbarDefaultOrder.get(idB) ?? 999);
      });
      const currentTb = Array.from(
        topbarRight.querySelectorAll<HTMLButtonElement>("button[data-topbar-id]")
      );
      let tbChanged = currentTb.length !== tbButtons.length;
      if (!tbChanged) {
        for (let i = 0; i < tbButtons.length; i++) {
          if (currentTb[i] !== tbButtons[i]) {
            tbChanged = true;
            break;
          }
        }
      }
      if (tbChanged) {
        const frag = document.createDocumentFragment();
        for (const b of tbButtons) frag.appendChild(b);
        topbarRight.appendChild(frag);
      }
    }
  };

  const flushMetricsToServer = (useKeepalive = false) => {
    if (flushTimer !== null) {
      window.clearTimeout(flushTimer);
      flushTimer = null;
    }
    const keys = Object.keys(pendingTaps);
    if (keys.length === 0) return;
    const payload = { taps: { ...pendingTaps } };
    for (const k of keys) delete pendingTaps[k];

    fetch("./api/metrics/mobile-keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: useKeepalive,
    }).catch(() => {
      // Best-effort telemetry; localStorage already holds the authoritative copy
    });
  };

  const recordKeyTap = (keyId: string | undefined) => {
    if (!keyId) return;
    const now = Date.now();
    const prev = metrics.keys[keyId];
    const decayed = prev ? decayScore(prev.score, prev.lastUsedMs, now) : 0;
    metrics.keys[keyId] = {
      count: (prev?.count ?? 0) + 1,
      score: Math.round((decayed + 1) * 1000) / 1000,
      lastUsedMs: now,
    };
    metrics.totalTaps += 1;
    metrics.updatedAtMs = now;
    saveLocalMetrics(metrics);

    pendingTaps[keyId] = (pendingTaps[keyId] ?? 0) + 1;
    if (flushTimer === null) {
      flushTimer = window.setTimeout(() => flushMetricsToServer(false), METRICS_FLUSH_MS);
    }
    // Debounce reorder so buttons NEVER jump under the user's thumb mid-sequence
    if (reorderTimer !== null) window.clearTimeout(reorderTimer);
    reorderTimer = window.setTimeout(() => {
      reorderTimer = null;
      applyDynamicOrder();
    }, REORDER_IDLE_MS);
  };

  const hydrateFromServer = () => {
    if (hydrated) return;
    hydrated = true;
    fetch("./api/metrics/mobile-keys", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { keys?: Record<string, { count: number; score: number; last_used_ms: number }>; total_taps?: number } | null) => {
        if (!data || !data.keys) return;
        let merged = false;
        for (const [k, remote] of Object.entries(data.keys)) {
          const local = metrics.keys[k];
          if (!local || remote.count > local.count) {
            metrics.keys[k] = {
              count: remote.count,
              score: remote.score,
              lastUsedMs: remote.last_used_ms,
            };
            merged = true;
          }
        }
        if (merged) {
          metrics.totalTaps = Math.max(metrics.totalTaps, data.total_taps ?? 0);
          saveLocalMetrics(metrics);
          applyDynamicOrder();
        }
      })
      .catch(() => {});
  };

  applyDynamicOrder();
  if (topbarRight) {
    topbarRight.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-topbar-id]");
      if (btn?.dataset.topbarId) {
        recordKeyTap(btn.dataset.topbarId);
      }
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushMetricsToServer(true);
    } else {
      applyDynamicOrder();
    }
  });
  window.addEventListener("pagehide", () => flushMetricsToServer(true));

  bar.addEventListener("pointerdown", (e) => {
    // Prevent losing focus from terminal textarea on tap
    e.preventDefault();
  });

  bar.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest("button");
    if (!btn) return;
    recordKeyTap(btn.dataset.keyId);

    if (btn === ctrlBtn) {
      stickyCtrl = !stickyCtrl;
      updateModClasses();
      return;
    }
    if (btn === altBtn) {
      stickyAlt = !stickyAlt;
      updateModClasses();
      return;
    }
    if (btn === pasteBtn) {
      onPaste();
      return;
    }
    if (btn === fontDecBtn) {
      onFontAdjust?.(-1);
      return;
    }
    if (btn === fontIncBtn) {
      onFontAdjust?.(1);
      return;
    }

    const key = btn.dataset.key;
    if (key === "Escape") {
      onSendInput("\x1b");
      return;
    }
    if (key === "Tab") {
      onSendInput("\t");
      return;
    }

    const nav = btn.dataset.nav;
    if ((nav === "up" || nav === "down") && !stickyCtrl && !stickyAlt) {
      if (onHistoryNav?.(nav === "up" ? -1 : 1)) {
        return;
      }
    }

    const insertText = btn.dataset.insert;
    if (insertText && !stickyCtrl && !stickyAlt) {
      if (onInsertText?.(insertText)) {
        return;
      }
    }

    const rawSeq = btn.dataset.seq;
    if (rawSeq) {
      const unescaped = rawSeq.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16))
      );
      onSendInput(applyModifiers(unescaped));
    }
  });

  return {
    transformInput: applyModifiers,
    toggleBar: () => {
      bar.classList.toggle("hidden");
      onViewportResize();
    },
    hydrateFromServer,
    setKeyboardActive: (open: boolean) => {
      if (!topKbdBtn) return;
      topKbdBtn.classList.toggle("active", open);
      topKbdBtn.setAttribute("aria-pressed", open ? "true" : "false");
      // Single choke point for every keyboard transition (open/close taps,
      // OS dismiss via blur/visualViewport, session switches, warp focus).
      // CSS uses body.kbd-open on phones to reclaim the shortcut-bar rows
      // for the terminal buffer while the user is only reading (agy/TUI):
      // the bar only earns its height while typing.
      document.body.classList.toggle("kbd-open", open);
    },
    isSoftKeyboardVisible: () => softKeyboardVisible,
    hasSeenSoftKeyboard: () => everSawSoftKeyboard,
  };
}

/**
 * Touch-drag scrolling for the terminal — local-first, like a native app.
 *
 * Why this exists: once tmux owns the mouse (project config `mouse on`, so the
 * client is in mouse-tracking mode after the snapshot preamble), xterm stops
 * treating a finger drag as "scroll my local buffer" — it would have to send
 * mouse events, which it only does for wheel/trackpad input. A real swipe on a
 * phone therefore did nothing at all (measured: `#{pane_in_mode}` stayed 0).
 *
 * The first fix converted every swipe into SGR wheel reports for tmux. That
 * works, but every step is a network round-trip (phone → server → tmux
 * copy-mode repaint → snapshot delta → repaint), quantized to tmux's 5-line
 * wheel unit and capped at a few reports per frame. On a phone browser that
 * reads as laggy, steppy, "really hard" scrolling — even though the lines are
 * already sitting in the local xterm buffer (the attach snapshot carries
 * 8000 lines of history and xterm keeps 8000 lines of scrollback on mobile).
 *
 * The fix is to scroll the local buffer first, exactly like a native app
 * scrolling a list it already has in memory:
 *
 *   finger drag ──► local `.xterm-viewport` scrollTop (1:1 px, no WS at all)
 *        │
 *        ├─ hits top of local buffer, still dragging into history
 *        │     └─► hand off ONCE to tmux wheel reports (snap viewport to the
 *        │         live bottom first so tmux's copy-mode repaint lands right)
 *        ├─ alt-screen TUI (no local scrollback)
 *        │     └─► wheel reports for the whole gesture (previous behaviour)
 *        └─ flick release ──► local momentum animation of scrollTop; only a
 *              flick that runs past the top of the buffer converts its
 *              remaining velocity into (decaying) wheel reports.
 *
 * Returning to the bottom locally unwinds any server-side copy-mode entry:
 * we count the net wheel-up reports handed off and send exactly that many
 * wheel-downs, so tmux exits copy-mode instead of freezing the live screen.
 * `returnToLive()` exposes the same unwind for the ↓ Latest FAB and for
 * typing (typing means "live").
 */
export interface LocalScrollSurface {
  /** Scrolls by px (positive = toward live/newer); returns px actually applied. */
  scrollByPx: (px: number) => number;
  atTop: () => boolean;
  atBottom: () => boolean;
  snapToBottom: () => void;
}

export interface TouchScrollOptions {
  element: HTMLElement;
  /** True when the terminal is in mouse-tracking mode (i.e. tmux owns the mouse). */
  mouseMode: () => boolean;
  /** Cell geometry of the grid inside `element`. */
  cellSize: () => { width: number; height: number };
  /** Sends one wheel report: `up` = earlier lines. `altBit` adds the SGR
   *  Alt modifier bit (button+8) used by pi's 5x fast-wheel path. */
  onWheel: (up: boolean, col: number, row: number, count?: number, altBit?: boolean) => void;
  /**
   * Local-buffer scrolling surface, or null when local scrolling is not
   * available right now (alt-screen buffer, blocks render mode, …).
   */
  localScroll?: () => LocalScrollSurface | null;
  /**
   * True when wheel reports will be *forwarded to the application* (its own
   * mouse handling) rather than consumed by tmux copy-mode. The two
   * consumers scroll very differently per report — tmux copy-mode: fixed
   * 5 lines; pi (alt-screen accelerator): 1 line for an isolated report,
   * scaling with report rate up to 6 — so server-mode step calibration
   * differs (see serverStepPx). Local→server hand-offs always land in
   * copy-mode regardless of this flag.
   */
  appWheelMode?: () => boolean;
  /**
   * True for pi, whose wheel handling honours the SGR Alt bit (button+8):
   * an alt-bit report scrolls 5x an isolated plain report's lines
   * (measured: 4 alt-bit reports = 20 lines vs 10 plain = 10). At swipe
   * speeds that lets us move the same distance with ~5x fewer reports —
   * each pi scroll step repaints the whole viewport (~2.4KB, 50-70ms
   * parse+paint), so report count, not distance, is what janks.
   */
  piWheelMode?: () => boolean;
  /**
   * Fires on transitions of server-side (tmux copy-mode) engagement: true
   * after a past-the-buffer hand-off sends wheel-ups, false once they are
   * unwound. Lets the UI keep its "↓ Latest" affordance visible in exactly
   * that state — locally the viewport sits at the bottom (it was snapped
   * there for the hand-off), so scroll-state alone would hide it.
   */
  onServerScrollEngaged?: (engaged: boolean) => void;
}

export interface TouchScrollController {
  /** Removes all touch listeners and cancels any running momentum. */
  dispose: () => void;
  /** Cancels momentum and unwinds tmux copy-mode if this gesture layer entered it. */
  cancelScroll: () => void;
  /** Unwinds tmux copy-mode (net wheel-downs) if server scrolling was engaged. */
  returnToLive: () => void;
}

type ScrollMode = "undecided" | "local" | "server" | "none";

export function initTouchScroll(opts: TouchScrollOptions): TouchScrollController {
  const { element } = opts;
  const DRAG_START_PX = 10;
  let startY = 0;
  let lastY = 0;
  let lastMoveTs = 0;
  let velocity = 0; // finger velocity, px per ms (+ = finger moving down)
  let dragging = false;
  let mode: ScrollMode = "undecided";
  let local: LocalScrollSurface | null = null;
  let acc = 0; // server-mode accumulator, in desired scrollTop px (negative = history)
  let cachedCell = { width: 0, height: 0 };
  let cachedRect: DOMRect | null = null;
  let lastCol = 1;
  let lastRow = 1;
  let momentumRaf: number | null = null;
  let localMomentumRaf: number | null = null;
  /// Net wheel-up reports sent to tmux by hand-off/server mode. Returning to
  /// the live bottom must send exactly this many wheel-downs back.
  let serverNet = 0;
  /// pi alt-bit / plain report tallies (signed, up positive) so that
  /// returnToLive can unwind pi scrolling in kind (alt-bit downs for
  /// alt-bit ups). serverNet remains their sum for engagement purposes.
  let netAlt = 0;
  let netPlain = 0;
  let lastPiEmitTs = 0;
  /// True once this gesture handed off from local scrolling to tmux
  /// copy-mode (past the top of the local buffer): those reports are always
  /// copy-mode calibrated, never app-wheel calibrated.
  let handedOff = false;
  let serverEngaged = false;
  const notifyEngagement = () => {
    const engaged = serverNet > 0;
    if (engaged !== serverEngaged) {
      serverEngaged = engaged;
      opts.onServerScrollEngaged?.(engaged);
    }
  };

  const cancelMomentum = () => {
    if (momentumRaf !== null) {
      window.cancelAnimationFrame(momentumRaf);
      momentumRaf = null;
    }
  };
  const cancelLocalMomentum = () => {
    if (localMomentumRaf !== null) {
      window.cancelAnimationFrame(localMomentumRaf);
      localMomentumRaf = null;
    }
  };
  const cancelScroll = () => {
    cancelMomentum();
    cancelLocalMomentum();
  };

  const returnToLive = () => {
    if (serverNet <= 0) return;
    const net = serverNet;
    serverNet = 0;
    notifyEngagement();
    cancelMomentum();
    if (!opts.mouseMode()) return;
    if (opts.piWheelMode?.() && (netAlt !== 0 || netPlain !== 0)) {
      // Unwind pi scrolling in kind: alt-bit downs repay alt-bit ups
      // (5 lines each) and plain downs repay plain ups (1+ lines each).
      const alt = netAlt;
      const plain = netPlain;
      netAlt = 0;
      netPlain = 0;
      if (alt > 0) opts.onWheel(false, lastCol, lastRow, alt, true);
      else if (alt < 0) opts.onWheel(true, lastCol, lastRow, -alt, true);
      if (plain > 0) opts.onWheel(false, lastCol, lastRow, plain);
      else if (plain < 0) opts.onWheel(true, lastCol, lastRow, -plain);
      return;
    }
    netAlt = 0;
    netPlain = 0;
    opts.onWheel(false, lastCol, lastRow, net);
  };

  const emitLines = (up: boolean, count: number, col: number, row: number, altBit = false) => {
    if (count <= 0) return;
    opts.onWheel(up, col, row, count, altBit);
    const signed = (up ? count : -count);
    serverNet += signed;
    if (altBit) netAlt += signed;
    else netPlain += signed;
    notifyEngagement();
  };

  /**
   * Converts a desired local scroll delta (px, + = toward live) into tmux
   * wheel reports. Each SGR report scrolls 5 lines in tmux copy-mode, so one
   * report per ~4.5 cells keeps visual distance ~1:1 without skipping blocks
   * of history. Used only past the top of the local buffer (or wholesale in
   * alt-screen, where there is no local buffer to scroll).
   */
  /**
   * Pixels of finger travel per wheel report.
   *
   * Copy-mode (tmux): every report scrolls exactly 5 lines, so ~4.5 cells
   * per report tracks the finger 1:1.
   *
   * App-forwarded (pi): pi's WheelScrollAccelerator turns report *rate*
   * into lines — 1 line at ≥100ms gaps, ~100/gapMs lines when faster
   * (cap 6). With reports-per-second r = v/step and step = s·cellH, lines
   * per report ≈ r/10, so content speed = r·(r/10)·cellH settles at the
   * finger speed v when s = sqrt(v / (10·cellH)) cells. Measured before
   * this calibration: a 400px swipe produced 4 reports / 4 lines of pi
   * travel (21% of finger distance — the "dragging through mud" feel).
   * For fixed-lines-per-report apps the same formula lands within
   * ~50–140% of finger distance instead of a flat 4.5x under-scroll.
   */
  const serverStepPx = (velPxPerMs: number): number => {
    const h = cachedCell.height;
    if (handedOff || !opts.appWheelMode?.()) return Math.max(44, h * 4.5);
    const v = Math.abs(velPxPerMs) * 1000; // px/s
    if (v < 40 || h <= 0) return Math.max(16, h);
    const cells = Math.min(6, Math.max(1, Math.sqrt(v / (10 * h))));
    return Math.max(16, cells * h);
  };

  const emitServerDelta = (deltaPx: number, col: number, row: number) => {
    const { height } = cachedCell;
    if (height <= 0) return;
    acc += deltaPx;
    // pi fast path: at swipe speeds use alt-bit reports (5 lines each,
    // paced ≥100ms so pi's accelerator stays at 1×5 lines/report).
    // Measured motivation: 19 plain reports repainted ~48KB with frame
    // p95 of 67ms; the same distance as alt-bit needs ~4 reports.
    const piAlt =
      !handedOff && !!opts.piWheelMode?.() && Math.abs(velocity) * 1000 >= 250;
    const step = piAlt ? Math.max(16, height * 5) : serverStepPx(velocity);
    const steps = Math.trunc(Math.abs(acc) / step);
    if (steps > 0) {
      const now = performance.now();
      if (piAlt && now - lastPiEmitTs < 100) return; // paced; acc carries
      const up = acc < 0; // wanting older lines
      // Cap per event for burst control, but only subtract what was
      // actually emitted — the old code subtracted all `steps`, silently
      // discarding finger distance on fast swipes (permanent under-scroll
      // that no later event could repay). Alt-bit emits at most 1/event:
      // pacing already spreads them, bursts would just stack repaints.
      const emit = piAlt ? 1 : Math.min(steps, 3);
      acc -= (up ? -1 : 1) * emit * step;
      lastCol = col;
      lastRow = row;
      if (piAlt) lastPiEmitTs = now;
      emitLines(up, emit, col, row, piAlt);
    }
  };

  const startMomentum = () => {
    cancelMomentum();
    if (!opts.mouseMode() || cachedCell.height <= 0) return;
    // Step is recomputed per tick (serverStepPx): copy-mode keeps the
    // fixed 4.5-cell calibration (5 lines/report); app-forwarded mode
    // adapts to the decaying velocity so total travel stays ~1:1.
    const appWheel = !handedOff && !!opts.appWheelMode?.();
    let vel = Math.max(appWheel ? -4 : -2.2, Math.min(appWheel ? 4 : 2.2, velocity));
    if (Math.abs(vel) < 0.35) return;
    // App-wheel flicks may glide further (the app absorbs the reports at
    // its own rate); copy-mode keeps the tighter cap+decay so a flick
    // cannot skip hundreds of history lines in a few frames.
    const friction = appWheel ? 0.93 : 0.88;
    const piMode = !handedOff && !!opts.piWheelMode?.();
    let mAcc = 0;
    let prevTs = performance.now();
    let ticks = 0;
    const tick = (now: number) => {
      const dt = Math.min(32, Math.max(1, now - prevTs));
      prevTs = now;
      mAcc += -vel * dt; // finger velocity -> scrollTop delta (down-finger = history)
      vel *= Math.pow(friction, dt / 16);
      // pi: alt-bit paced emits while fast, plain adaptive emits once slow;
      // keep ticking after vel decays until mAcc drains (paced emits during
      // the drag left a backlog that momentum must repay, else flicks
      // stop a screenful short).
      const piAlt = piMode && Math.abs(vel) * 1000 >= 250;
      const step = piAlt
        ? Math.max(16, cachedCell.height * 5)
        : serverStepPx(vel);
      const steps = Math.trunc(Math.abs(mAcc) / step);
      if (steps > 0) {
        const up = mAcc < 0;
        const paced = piAlt && now - lastPiEmitTs < 100;
        if (!paced) {
          const emit = piAlt ? 1 : Math.min(steps, 2);
          mAcc -= (up ? -1 : 1) * emit * step;
          if (piAlt) lastPiEmitTs = now;
          emitLines(up, emit, lastCol, lastRow, piAlt);
        }
      }
      ticks++;
      if (
        opts.mouseMode() &&
        ticks < 600 &&
        (Math.abs(vel) >= 0.12 || (piMode && Math.abs(mAcc) >= step))
      ) {
        momentumRaf = window.requestAnimationFrame(tick);
      } else {
        momentumRaf = null;
      }
    };
    momentumRaf = window.requestAnimationFrame(tick);
  };

  const startLocalMomentum = () => {
    cancelLocalMomentum();
    // Capture the surface: stop() nulls `local` for the next gesture, but the
    // momentum frames below must keep scrolling the surface they started on.
    const surf = local;
    if (!surf) return;
    // No velocity cap and no 5-line quantization: this is the native-app
    // flick. scrollTop moves on rAF exactly like a compositor scroll, with
    // exponential friction, until it settles or hits a buffer boundary.
    let vel = -velocity; // scrollTop velocity px/ms (+ toward live)
    if (Math.abs(vel) < 0.25) return;
    let prevTs = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(50, Math.max(1, now - prevTs));
      prevTs = now;
      const delta = vel * dt;
      const applied = surf.scrollByPx(delta);
      // Longer time constant (~530ms vs the old ~310ms): the previous
      // friction killed flicks after a few hundred px, so a deliberate
      // hard swipe still stopped dead mid-history like a web page with
      // no momentum scrolling. Native lists glide ~1.5-2x further.
      vel *= Math.pow(0.97, dt / 16);
      if (Math.abs(applied - delta) > 0.5) {
        // Boundary hit with momentum to spare.
        localMomentumRaf = null;
        if (delta < 0 && surf.atTop() && opts.mouseMode()) {
          // Flicked past the oldest local line: hand the remaining velocity
          // to tmux (snap to live bottom first so its repaint lands right).
          surf.snapToBottom();
          if (local === surf) local = null;
          mode = "server";
          handedOff = true;
          velocity = Math.max(-2.2, Math.min(2.2, -vel));
          startMomentum();
        } else if (delta > 0 && surf.atBottom()) {
          returnToLive();
        }
        return;
      }
      if (Math.abs(vel) >= 0.05) {
        localMomentumRaf = window.requestAnimationFrame(tick);
      } else {
        localMomentumRaf = null;
      }
    };
    localMomentumRaf = window.requestAnimationFrame(tick);
  };

  const stop = (ev: TouchEvent) => {
    const wasDragging = dragging;
    if (wasDragging) {
      // A drag is not a tap: never let it reach xterm's click handling.
      ev.preventDefault();
      ev.stopPropagation();
    }
    dragging = false;
    const finishedMode = mode;
    mode = "undecided";
    acc = 0;
    if (wasDragging && performance.now() - lastMoveTs < 90) {
      if (finishedMode === "local") {
        if (local?.atBottom()) returnToLive();
        startLocalMomentum();
      } else if (finishedMode === "server") {
        startMomentum();
      }
    } else if (finishedMode === "local" && local?.atBottom()) {
      returnToLive();
    }
    local = null;
    // NOTE: handedOff is deliberately NOT reset here — server momentum
    // ticks keep reading it after touchend (copy-mode calibration for a
    // handed-off gesture). onStart resets it for the next gesture, after
    // cancelScroll() has stopped any running momentum.
  };

  const onStart = (ev: TouchEvent) => {
    cancelScroll();
    if (ev.touches.length !== 1) {
      dragging = false;
      return;
    }
    const target = ev.target as HTMLElement | null;
    if (target?.closest(".sticky-pill, .warp-latest-btn, .warp-input-bar, .warp-view, .ac-popup, button, textarea, input")) {
      dragging = false;
      return;
    }
    startY = lastY = ev.touches[0].clientY;
    lastMoveTs = performance.now();
    velocity = 0;
    dragging = false;
    mode = "undecided";
    local = null;
    acc = 0;
    handedOff = false;
    lastPiEmitTs = 0;
    // Cache layout geometry once on touchstart — zero DOM reads during touchmove!
    cachedCell = opts.cellSize();
    cachedRect = element.getBoundingClientRect();
  };

  const onMove = (ev: TouchEvent) => {
    if (ev.touches.length !== 1) return;
    const t = ev.touches[0];
    const y = t.clientY;
    const dyTotal = y - startY;
    if (!dragging) {
      if (Math.abs(dyTotal) < DRAG_START_PX) return;
      dragging = true;
      local = opts.localScroll?.() ?? null;
      if (local) {
        mode = "local";
      } else if (opts.mouseMode()) {
        mode = "server";
      } else {
        mode = "none"; // let xterm/browser handle it (no mouse mode, no local surface)
        return;
      }
      if (!cachedRect || cachedCell.height <= 0) {
        cachedCell = opts.cellSize();
        cachedRect = element.getBoundingClientRect();
      }
    }
    if (mode === "none") return;
    ev.preventDefault();
    const now = performance.now();
    const fingerDy = y - lastY;
    const dt = Math.max(1, now - lastMoveTs);
    velocity = velocity * 0.4 + (fingerDy / dt) * 0.6;
    lastY = y;
    lastMoveTs = now;
    const deltaPx = -fingerDy; // scrollTop delta: finger up (+) reveals newer lines

    if (mode === "local" && local) {
      const applied = local.scrollByPx(deltaPx);
      const leftover = deltaPx - applied;
      if (leftover !== 0) {
        if (leftover < 0 && local.atTop() && opts.mouseMode()) {
          // Past the oldest locally buffered line: hand this gesture off to
          // tmux. Snap the local viewport to the live bottom FIRST —
          // otherwise tmux's copy-mode repaint would land mid-buffer and the
          // two viewports would fight over the same lines.
          local.snapToBottom();
          local = null;
          mode = "server";
          handedOff = true;
          acc = 0;
          emitServerDelta(leftover, lastCol, lastRow);
        } else if (leftover > 0 && local.atBottom()) {
          // Reached live bottom locally: unwind any earlier hand-off.
          returnToLive();
        }
        // Otherwise: clamped at a boundary with nowhere to hand off
        // (bottom = live edge). Native lists bounce here; clamping is fine.
      }
      return;
    }

    // Server mode (alt-screen whole gesture, or local hand-off above).
    const { width, height } = cachedCell;
    if (width <= 0 || height <= 0 || !cachedRect) return;
    const col = Math.max(1, Math.min(999, Math.floor((t.clientX - cachedRect.left) / width) + 1));
    const row = Math.max(1, Math.min(999, Math.floor((t.clientY - cachedRect.top) / height) + 1));
    emitServerDelta(deltaPx, col, row);
  };

  element.addEventListener("touchstart", onStart, { passive: true });
  element.addEventListener("touchmove", onMove, { passive: false });
  element.addEventListener("touchend", stop, { passive: false });
  element.addEventListener("touchcancel", stop, { passive: false });

  return {
    dispose: () => {
      cancelScroll();
      element.removeEventListener("touchstart", onStart);
      element.removeEventListener("touchmove", onMove);
      element.removeEventListener("touchend", stop);
      element.removeEventListener("touchcancel", stop);
    },
    cancelScroll,
    returnToLive,
  };
}
