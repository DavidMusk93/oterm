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
      } else if (!editableFocused && vkRectH === 0 && Math.abs(h - winH) <= 24) {
        // Browser chrome (address bar / bottom toolbar) reappearing after scroll
        // can reduce innerHeight by 60–120px. When no editable input is focused
        // and VirtualKeyboard reports 0, recalibrate baselineH downward so
        // softKeyboardVisible can NEVER wedge at `true`.
        baselineH = candidateMax;
      }
    }

    const vvShrink = Math.max(0, baselineH - h);
    const kbHeight = Math.max(vkRectH, vvShrink);
    const openThreshold = Math.max(140, Math.round(baselineH * 0.2));
    const closeThreshold = Math.max(90, Math.round(baselineH * 0.13));

    if (!softKeyboardVisible && kbHeight >= openThreshold) {
      softKeyboardVisible = true;
      everSawSoftKeyboard = true;
      onSoftKeyboardChange?.(true);
    } else if (softKeyboardVisible && kbHeight <= closeThreshold) {
      softKeyboardVisible = false;
      onSoftKeyboardChange?.(false);
    }
  };

  // Safety net: if all editable inputs lose focus and the viewport doesn't
  // fire a resize event (or browser chrome shifted baselineH), reconcile after
  // keyboard-close animation settles so state never wedges.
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
    }, 380);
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
    },
    isSoftKeyboardVisible: () => softKeyboardVisible,
    hasSeenSoftKeyboard: () => everSawSoftKeyboard,
  };
}

/**
 * Touch-drag scrolling for the terminal.
 *
 * Why this exists: once tmux owns the mouse (project config `mouse on`, so the
 * client is in mouse-tracking mode after the snapshot preamble), xterm stops
 * treating a finger drag as "scroll my local buffer" — it would have to send
 * mouse events, which it only does for wheel/trackpad input. A real swipe on a
 * phone therefore did nothing at all (measured: `#{pane_in_mode}` stayed 0).
 *
 * The fix is to own the gesture here: a >=10 px vertical drag is converted into
 * SGR wheel reports, exactly what a mouse wheel would have produced, so tmux's
 * WheelUpPane binding enters copy-mode and the 100k-line history is reachable
 * with a finger. Taps are untouched (no drag => no interception), and the
 * browser's own scrolling is suppressed only while a drag is in progress.
 */
export interface TouchScrollOptions {
  element: HTMLElement;
  /** True when the terminal is in mouse-tracking mode (i.e. tmux owns the mouse). */
  mouseMode: () => boolean;
  /** Cell geometry of the grid inside `element`. */
  cellSize: () => { width: number; height: number };
  /** Sends one wheel report: `up` = earlier lines. */
  onWheel: (up: boolean, col: number, row: number, count?: number) => void;
}

export function initTouchScroll(opts: TouchScrollOptions): () => void {
  const { element } = opts;
  const DRAG_START_PX = 10;
  let startY = 0;
  let lastY = 0;
  let lastMoveTs = 0;
  let velocity = 0; // px per ms
  let dragging = false;
  let acc = 0;
  let cachedCell = { width: 0, height: 0 };
  let cachedRect: DOMRect | null = null;
  let lastCol = 1;
  let lastRow = 1;
  let momentumRaf: number | null = null;

  const cancelMomentum = () => {
    if (momentumRaf !== null) {
      window.cancelAnimationFrame(momentumRaf);
      momentumRaf = null;
    }
  };

  const emitLines = (up: boolean, count: number, col: number, row: number) => {
    if (count <= 0) return;
    opts.onWheel(up, col, row, count);
  };

  const startMomentum = () => {
    cancelMomentum();
    if (!opts.mouseMode() || cachedCell.height <= 0) return;
    const step = Math.max(10, cachedCell.height);
    let vel = Math.max(-3.5, Math.min(3.5, velocity));
    if (Math.abs(vel) < 0.25) return;
    let mAcc = 0;
    let prevTs = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(32, Math.max(1, now - prevTs));
      prevTs = now;
      mAcc += vel * dt;
      // Exponential friction (~0.92 per 16ms frame)
      vel *= Math.pow(0.92, dt / 16);
      const lines = Math.trunc(Math.abs(mAcc) / step);
      if (lines > 0) {
        const up = mAcc > 0;
        mAcc -= (up ? 1 : -1) * lines * step;
        emitLines(up, Math.min(lines, 12), lastCol, lastRow);
      }
      if (Math.abs(vel) >= 0.06 && opts.mouseMode()) {
        momentumRaf = window.requestAnimationFrame(tick);
      } else {
        momentumRaf = null;
      }
    };
    momentumRaf = window.requestAnimationFrame(tick);
  };

  const stop = (ev: TouchEvent) => {
    const wasDragging = dragging;
    if (wasDragging) {
      // A drag is not a tap: never let it reach xterm's click handling.
      ev.preventDefault();
      ev.stopPropagation();
    }
    dragging = false;
    acc = 0;
    if (wasDragging && performance.now() - lastMoveTs < 90) {
      startMomentum();
    }
  };

  const onStart = (ev: TouchEvent) => {
    cancelMomentum();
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
    acc = 0;
    // Cache layout geometry once on touchstart — zero DOM reads during touchmove!
    if (opts.mouseMode()) {
      cachedCell = opts.cellSize();
      cachedRect = element.getBoundingClientRect();
    } else {
      cachedRect = null;
    }
  };

  const onMove = (ev: TouchEvent) => {
    if (ev.touches.length !== 1) return;
    if (!opts.mouseMode()) return; // DOM-owned scrollback: let xterm handle it
    const t = ev.touches[0];
    const y = t.clientY;
    const dyTotal = y - startY;
    if (!dragging) {
      if (Math.abs(dyTotal) < DRAG_START_PX) return;
      dragging = true;
      if (!cachedRect || cachedCell.height <= 0) {
        cachedCell = opts.cellSize();
        cachedRect = element.getBoundingClientRect();
      }
    }
    ev.preventDefault();
    const now = performance.now();
    const dy = y - lastY;
    const dt = Math.max(1, now - lastMoveTs);
    velocity = velocity * 0.4 + (dy / dt) * 0.6;
    lastY = y;
    lastMoveTs = now;
    const { width, height } = cachedCell;
    if (width <= 0 || height <= 0 || !cachedRect) return;
    acc += dy;
    // One wheel report per cell of movement (≈ one line of history), batched per frame.
    const step = Math.max(8, height);
    const lines = Math.trunc(Math.abs(acc) / step);
    if (lines > 0) {
      const up = acc > 0; // finger down => earlier lines (like a trackpad)
      acc -= (up ? 1 : -1) * lines * step;
      lastCol = Math.max(1, Math.min(999, Math.floor((t.clientX - cachedRect.left) / width) + 1));
      lastRow = Math.max(1, Math.min(999, Math.floor((t.clientY - cachedRect.top) / height) + 1));
      emitLines(up, Math.min(lines, 16), lastCol, lastRow);
    }
  };

  element.addEventListener("touchstart", onStart, { passive: true });
  element.addEventListener("touchmove", onMove, { passive: false });
  element.addEventListener("touchend", stop, { passive: false });
  element.addEventListener("touchcancel", stop, { passive: false });

  return () => {
    cancelMomentum();
    element.removeEventListener("touchstart", onStart);
    element.removeEventListener("touchmove", onMove);
    element.removeEventListener("touchend", stop);
    element.removeEventListener("touchcancel", stop);
  };
}
