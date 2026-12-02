// Mobile VirtualKeyboard API + visualViewport + sticky Ctrl/Alt accessory bar

export interface MobileController {
  transformInput: (data: string) => string;
  toggleBar: () => void;
}

export interface MobileSupportCallbacks {
  onSendInput: (data: string) => void;
  onPaste: () => void;
  onViewportResize: () => void;
  onFontAdjust?: (delta: number) => void;
  onInsertText?: (text: string) => boolean;
  onHistoryNav?: (dir: -1 | 1) => boolean;
}

export function initMobileSupport(cbs: MobileSupportCallbacks): MobileController {
  const { onSendInput, onPaste, onViewportResize, onFontAdjust, onInsertText, onHistoryNav } = cbs;
  const bar = document.getElementById("mobile-bar")!;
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
  let syncRaf: number | null = null;
  const applyViewport = () => {
    const vv = window.visualViewport;
    // Snap back any iOS Safari viewport scroll drift when the soft keyboard opens.
    if (vv && (vv.offsetTop !== 0 || vv.offsetLeft !== 0)) {
      window.scrollTo(0, 0);
    }
    const h = Math.round(vv ? vv.height : window.innerHeight);
    const w = Math.round(vv ? vv.width : window.innerWidth);
    if (h < 100 || w < 100) return;
    if (h === lastH && w === lastW) return;
    lastH = h;
    lastW = w;
    document.documentElement.style.setProperty("--app-height", `${h}px`);
    onViewportResize();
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

  bar.addEventListener("pointerdown", (e) => {
    // Prevent losing focus from terminal textarea on tap
    e.preventDefault();
  });

  bar.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest("button");
    if (!btn) return;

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
  onWheel: (up: boolean, col: number, row: number) => void;
}

export function initTouchScroll(opts: TouchScrollOptions): () => void {
  const { element } = opts;
  const DRAG_START_PX = 10;
  let startY = 0;
  let lastY = 0;
  let dragging = false;
  let acc = 0;

  const stop = (ev: TouchEvent) => {
    if (dragging) {
      // A drag is not a tap: never let it reach xterm's click handling.
      ev.preventDefault();
      ev.stopPropagation();
    }
    dragging = false;
    acc = 0;
  };

  const onStart = (ev: TouchEvent) => {
    if (ev.touches.length !== 1) {
      dragging = false;
      return;
    }
    const target = ev.target as HTMLElement | null;
    if (target?.closest(".sticky-pill, .warp-latest-btn, .warp-input-bar, button, textarea, input")) {
      dragging = false;
      return;
    }
    startY = lastY = ev.touches[0].clientY;
    dragging = false;
    acc = 0;
  };

  const onMove = (ev: TouchEvent) => {
    if (ev.touches.length !== 1) return;
    if (!opts.mouseMode()) return; // DOM-owned scrollback: let xterm handle it
    const y = ev.touches[0].clientY;
    const dyTotal = y - startY;
    if (!dragging) {
      if (Math.abs(dyTotal) < DRAG_START_PX) return;
      dragging = true;
    }
    ev.preventDefault();
    const dy = y - lastY;
    lastY = y;
    const { width, height } = opts.cellSize();
    if (width <= 0 || height <= 0) return;
    acc += dy;
    // One wheel report per cell of movement (≈ one line of history).
    const step = Math.max(8, height);
    while (Math.abs(acc) >= step) {
      const up = acc > 0; // finger down => earlier lines (like a trackpad)
      acc -= up ? step : -step;
      const rect = element.getBoundingClientRect();
      const t = ev.touches[0];
      const col = Math.max(1, Math.min(999, Math.floor((t.clientX - rect.left) / width) + 1));
      const row = Math.max(1, Math.min(999, Math.floor((t.clientY - rect.top) / height) + 1));
      opts.onWheel(up, col, row);
    }
  };

  element.addEventListener("touchstart", onStart, { passive: true });
  element.addEventListener("touchmove", onMove, { passive: false });
  element.addEventListener("touchend", stop, { passive: false });
  element.addEventListener("touchcancel", stop, { passive: false });

  return () => {
    element.removeEventListener("touchstart", onStart);
    element.removeEventListener("touchmove", onMove);
    element.removeEventListener("touchend", stop);
    element.removeEventListener("touchcancel", stop);
  };
}
