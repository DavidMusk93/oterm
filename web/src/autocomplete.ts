import type { Terminal } from "@xterm/xterm";
import type { CompletionItem } from "./protocol";
import type { LocalCompleter } from "./local_complete";

export interface AutocompleteCallbacks {
  onRequest: (seq: number, line: string) => void;
  onAccept: (inputToSend: string) => void;
  onRecordCommand: (cmd: string) => void;
}

const DEBOUNCE_MS = 30;
const MAX_VISIBLE_ITEMS = 6;
const TYPING_WINDOW_MS = 2500;

interface CellMetrics {
  offsetX: number;
  offsetY: number;
  cellWidth: number;
  cellHeight: number;
  wrapWidth: number;
  wrapHeight: number;
  cols: number;
  rows: number;
}

const KIND_BADGE: Record<CompletionItem["kind"], { label: string; cls: string }> = {
  history: { label: "HIST", cls: "ac-k-hist" },
  dir: { label: "DIR", cls: "ac-k-dir" },
  file: { label: "FILE", cls: "ac-k-file" },
  git: { label: "GIT", cls: "ac-k-git" },
  cmd: { label: "CMD", cls: "ac-k-cmd" },
  flag: { label: "FLAG", cls: "ac-k-flag" },
};

export class AutocompleteController {
  private term: Terminal;
  private readonly wrap: HTMLElement;
  private readonly ghostEl: HTMLElement;
  private readonly popupEl: HTMLElement;
  private readonly callbacks: AutocompleteCallbacks;

  private enabled = true;
  private shellSafe = false;
  private dismissed = false;
  private reqSeq = 0;
  private debounceTimer: number | null = null;
  private renderRaf: number | null = null;
  private items: CompletionItem[] = [];
  private selectedIdx = 0;
  private lastRequestedLine = "";
  private cachedQuery = "";
  private cachedItems: CompletionItem[] = [];
  private lastTypedAtMs = 0;
  private metrics: CellMetrics | null = null;
  private localCompleter: LocalCompleter | null = null;

  public setLocalCompleter(lc: LocalCompleter): void {
    this.localCompleter = lc;
  }

  /**
   * Session switching: ghost text/popup pixels are measured against one xterm,
   * so the controller follows the visible session's terminal and drops the
   * outgoing session's pending query state.
   */
  public setTerm(term: Terminal): void {
    if (this.term === term) return;
    this.clear();
    this.metrics = null;
    this.term = term;
  }

  constructor(
    term: Terminal,
    wrap: HTMLElement,
    ghostEl: HTMLElement,
    popupEl: HTMLElement,
    callbacks: AutocompleteCallbacks
  ) {
    this.term = term;
    this.wrap = wrap;
    this.ghostEl = ghostEl;
    this.popupEl = popupEl;
    this.callbacks = callbacks;

    const saved = localStorage.getItem("oterm_ac_enabled");
    this.enabled = saved === null ? true : saved === "1";
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(next: boolean): void {
    this.enabled = next;
    localStorage.setItem("oterm_ac_enabled", next ? "1" : "0");
    if (!next) {
      this.clear();
    }
  }

  public toggle(): boolean {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  public updateContext(shellSafe: boolean): void {
    this.shellSafe = shellSafe;
    if (!shellSafe) {
      this.clear();
    }
  }

  public invalidateMetrics(): void {
    this.metrics = null;
  }

  public onUserInput(): void {
    this.lastTypedAtMs = Date.now();
  }

  /** Mobile accessory bar helpers so Tab / Right / Esc work on touch keyboards. */
  public tryAcceptSelected(): boolean {
    if (!this.enabled || !this.hasSuggestions()) return false;
    const item = this.items[this.selectedIdx];
    if (!item) return false;
    this.acceptItem(item);
    return true;
  }

  public tryAcceptGhost(): boolean {
    if (!this.enabled || !this.hasGhost()) return false;
    const item = this.items[this.selectedIdx];
    if (!item?.ghost_suffix) return false;
    this.acceptItem(item);
    return true;
  }

  public tryDismiss(): boolean {
    if (!this.hasSuggestions()) return false;
    this.dismissed = true;
    this.hide();
    return true;
  }

  /** Called from xterm attachCustomKeyEventHandler on keydown. Returns false if consumed. */
  public handleKeyDown(ev: KeyboardEvent): boolean {
    if (!this.enabled) return true;
    // Never intercept IME composition keys (Chinese/CJK & Android Gboard keyCode 229),
    // but DO clear `dismissed` and refresh typing timestamp so mobile autocomplete stays alive.
    if (ev.isComposing || ev.keyCode === 229) {
      this.dismissed = false;
      this.lastTypedAtMs = Date.now();
      return true;
    }

    // Enter: record command for Frecency + CWD + Markov learning, then clear UI
    if (ev.key === "Enter" && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      const cmd = this.extractCurrentCommand();
      if (cmd && cmd.trim().length >= 2) {
        this.callbacks.onRecordCommand(cmd.trim());
      }
      this.clear();
      return true;
    }

    // Ctrl+C / Ctrl+D / Ctrl+U / Ctrl+L clear suggestions immediately
    if (ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      const k = ev.key.toLowerCase();
      if (k === "c" || k === "d" || k === "u" || k === "l") {
        this.clear();
        return true;
      }
      // Ctrl+N / Ctrl+P cycle suggestions when popup is open
      if (this.items.length > 1 && (k === "n" || k === "p")) {
        ev.preventDefault();
        if (k === "n") {
          this.selectedIdx = (this.selectedIdx + 1) % this.items.length;
        } else {
          this.selectedIdx = (this.selectedIdx - 1 + this.items.length) % this.items.length;
        }
        this.render();
        return false;
      }
    }

    // Alt+ArrowDown / Alt+ArrowUp cycle suggestions without hijacking shell history Up/Down
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && this.items.length > 1) {
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        this.selectedIdx = (this.selectedIdx + 1) % this.items.length;
        this.render();
        return false;
      }
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        this.selectedIdx = (this.selectedIdx - 1 + this.items.length) % this.items.length;
        this.render();
        return false;
      }
    }

    // Esc dismisses suggestions for the current line
    if (ev.key === "Escape" && this.hasSuggestions()) {
      ev.preventDefault();
      this.dismissed = true;
      this.hide();
      return false;
    }

    // Right Arrow at end of line accepts inline ghost text immediately
    if (
      ev.key === "ArrowRight" &&
      !ev.ctrlKey &&
      !ev.altKey &&
      !ev.metaKey &&
      !ev.shiftKey &&
      this.hasGhost()
    ) {
      const top = this.items[this.selectedIdx];
      if (top?.ghost_suffix) {
        ev.preventDefault();
        this.acceptItem(top);
        return false;
      }
    }

    // Alt+F accepts the next word of the ghost suffix
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.key.toLowerCase() === "f" && this.hasGhost()) {
      const top = this.items[this.selectedIdx];
      if (top?.ghost_suffix) {
        const nextWord = extractNextWord(top.ghost_suffix);
        if (nextWord) {
          ev.preventDefault();
          this.callbacks.onAccept(nextWord);
          this.scheduleQuery();
          return false;
        }
      }
    }

    // Tab accepts the currently highlighted suggestion when popup is visible
    if (
      ev.key === "Tab" &&
      !ev.ctrlKey &&
      !ev.altKey &&
      !ev.metaKey &&
      !ev.shiftKey &&
      this.hasSuggestions()
    ) {
      const item = this.items[this.selectedIdx];
      if (item) {
        ev.preventDefault();
        this.acceptItem(item);
        return false;
      }
    }

    // Any normal typing key re-enables suggestions after Esc dismiss
    if (ev.key.length === 1 || ev.key === "Backspace") {
      this.dismissed = false;
      this.lastTypedAtMs = Date.now();
      // Hide stale ghost text immediately so it never overlaps newly typed chars during RTT
      if (!this.ghostEl.classList.contains("hidden")) {
        this.ghostEl.classList.add("hidden");
      }
    }

    return true;
  }

  /** Called after xterm finishes rendering an output chunk. */
  public onTerminalRendered(): void {
    if (!this.enabled || !this.shellSafe || this.dismissed) {
      this.hide();
      return;
    }
    // Only query autocomplete after recent user typing, never on background output streams
    if (Date.now() - this.lastTypedAtMs > TYPING_WINDOW_MS) {
      return;
    }
    // Zero-RTT local completion: paint immediately (<1ms) without waiting for debounce or WAN RTT!
    const cmd = this.extractCurrentCommand();
    if (!cmd || cmd.trim().length === 0) {
      this.lastRequestedLine = "";
      this.items = [];
      this.hide();
      return;
    }
    if (this.localCompleter) {
      const localItems = this.localCompleter.complete(cmd, MAX_VISIBLE_ITEMS);
      if (localItems.length > 0) {
        this.items = localItems;
        this.selectedIdx = 0;
        this.render();
      }
      // Skip server RTT completely when local index already has rich matches and no nested path is typed
      if (localItems.length >= 3 && !this.localCompleter.needsServerFallback(cmd)) {
        this.lastRequestedLine = cmd;
        return;
      }
    }
    this.scheduleQuery();
  }

  public onResponse(seq: number, items: CompletionItem[]): void {
    if (!this.enabled || this.dismissed || seq !== this.reqSeq) {
      return;
    }
    const current = this.extractCurrentCommand();
    if (!current) {
      this.hide();
      return;
    }
    if (current === this.lastRequestedLine) {
      this.cachedQuery = current;
      this.cachedItems = items;
      this.items = items.slice(0, MAX_VISIBLE_ITEMS);
      this.selectedIdx = 0;
      this.render();
      return;
    }
    // User typed more characters while request was in flight: narrow locally
    // instead of dropping the response so suggestions appear smoothly while typing.
    if (this.lastRequestedLine && current.startsWith(this.lastRequestedLine)) {
      const added = current.slice(this.lastRequestedLine.length);
      const narrowed = this.narrowItemsLocally(items, added);
      this.cachedQuery = this.lastRequestedLine;
      this.cachedItems = items;
      if (narrowed.length > 0) {
        this.items = narrowed.slice(0, MAX_VISIBLE_ITEMS);
        this.selectedIdx = 0;
        this.render();
        return;
      }
    }
    this.hide();
  }

  private narrowItemsLocally(source: CompletionItem[], added: string): CompletionItem[] {
    if (!added) return source;
    const out: CompletionItem[] = [];
    for (const item of source) {
      if (item.replace_len === 0 && item.insert_text.startsWith(added)) {
        const nextInsert = item.insert_text.slice(added.length);
        if (!nextInsert) continue;
        const nextGhost =
          item.ghost_suffix && item.ghost_suffix.startsWith(added)
            ? item.ghost_suffix.slice(added.length) || undefined
            : undefined;
        out.push({
          ...item,
          insert_text: nextInsert,
          ghost_suffix: nextGhost,
        });
      }
    }
    return out;
  }

  public clear(): void {
    this.dismissed = false;
    this.lastRequestedLine = "";
    this.items = [];
    this.selectedIdx = 0;
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.renderRaf !== null) {
      window.cancelAnimationFrame(this.renderRaf);
      this.renderRaf = null;
    }
    this.hide();
  }

  private hasSuggestions(): boolean {
    return !this.dismissed && this.items.length > 0;
  }

  private hasGhost(): boolean {
    return this.hasSuggestions() && Boolean(this.items[this.selectedIdx]?.ghost_suffix);
  }

  private scheduleQuery(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      this.runQuery();
    }, DEBOUNCE_MS);
  }

  private runQuery(): void {
    if (!this.enabled || this.dismissed) {
      this.hide();
      return;
    }
    const cmd = this.extractCurrentCommand();
    if (!cmd || cmd.trim().length === 0) {
      this.lastRequestedLine = "";
      this.items = [];
      this.hide();
      return;
    }
    if (cmd === this.lastRequestedLine && this.items.length > 0) {
      this.render();
      return;
    }
    // Instant local prefix filtering from the last cached response (<1ms)
    // while firing a background server refresh for new candidates.
    if (this.cachedQuery && cmd.startsWith(this.cachedQuery) && this.cachedItems.length > 0) {
      const added = cmd.slice(this.cachedQuery.length);
      const narrowed = this.narrowItemsLocally(this.cachedItems, added);
      if (narrowed.length > 0) {
        this.items = narrowed.slice(0, MAX_VISIBLE_ITEMS);
        this.selectedIdx = 0;
        this.render();
      }
    }
    this.lastRequestedLine = cmd;
    this.reqSeq = (this.reqSeq + 1) & 0x7fffffff;
    this.callbacks.onRequest(this.reqSeq, cmd);
  }

  /**
   * Reads the logical shell input line from xterm's normal buffer up to the cursor.
   * Returns null when in alternate screen (vim/htop), scrolled up, cursor not at EOL,
   * or when no shell prompt is detected.
   */
  private extractCurrentCommand(): string | null {
    const buf = this.term.buffer.active;
    if (buf.type !== "normal") return null;
    // Don't pop suggestions when user is scrolled up reading history
    if (buf.viewportY < buf.baseY) return null;

    const absRow = buf.baseY + buf.cursorY;
    const curLine = buf.getLine(absRow);
    if (!curLine) return null;

    // Ensure cursor is at the end of user input on the current line.
    // Tolerate right-prompts (RPROMPT / Starship) separated by 3+ spaces after cursor.
    const fullCurrentText = curLine.translateToString(true);
    const beforeCursor = curLine.translateToString(false, 0, buf.cursorX);
    if (fullCurrentText.length > beforeCursor.trimEnd().length) {
      const afterCursor = fullCurrentText.slice(beforeCursor.length);
      if (!/^\s{3,}\S/.test(afterCursor)) {
        return null;
      }
    }

    // Join wrapped lines if the command spans multiple rows
    let startRow = absRow;
    while (startRow > 0) {
      const l = buf.getLine(startRow);
      if (l && l.isWrapped) {
        startRow--;
      } else {
        break;
      }
    }

    let logical = "";
    for (let r = startRow; r < absRow; r++) {
      const l = buf.getLine(r);
      if (l) logical += l.translateToString(false);
    }
    logical += beforeCursor;

    // Match standard shell prompt delimiter ($ , # , % , ❯ , ➜ , > , λ , » )
    const match = logical.match(/^[^#$%❯➜>λ»\n]*[#$%❯➜>λ»]\s(.*)$/);
    if (!match) return null;

    const input = match[1];
    if (!input || input.length > 200) return null;
    return input;
  }

  private acceptItem(item: CompletionItem): void {
    const backspaces = item.replace_len > 0 ? "\x7f".repeat(item.replace_len) : "";
    const payload = backspaces + item.insert_text;
    this.items = [];
    this.lastRequestedLine = "";
    this.hide();
    this.callbacks.onAccept(payload);
  }

  private render(): void {
    if (this.renderRaf !== null) {
      window.cancelAnimationFrame(this.renderRaf);
    }
    this.renderRaf = window.requestAnimationFrame(() => {
      this.renderRaf = null;
      this.renderNow();
    });
  }

  private renderNow(): void {
    if (!this.hasSuggestions()) {
      this.hide();
      return;
    }

    const pos = this.getCursorPixelPosition();
    if (!pos) {
      this.hide();
      return;
    }

    const selected = this.items[this.selectedIdx];

    // 1. Inline Ghost Text at exact cursor cell
    if (selected?.ghost_suffix) {
      const availWidth = Math.max(0, pos.wrapWidth - pos.x - 16);
      this.ghostEl.textContent = selected.ghost_suffix;
      this.ghostEl.style.left = `${pos.x}px`;
      this.ghostEl.style.top = `${pos.y}px`;
      this.ghostEl.style.height = `${pos.cellHeight}px`;
      this.ghostEl.style.lineHeight = `${pos.cellHeight}px`;
      this.ghostEl.style.fontFamily = this.term.options.fontFamily || "monospace";
      this.ghostEl.style.fontSize = `${this.term.options.fontSize || 14}px`;
      this.ghostEl.style.maxWidth = `${availWidth}px`;
      this.ghostEl.classList.remove("hidden");
    } else {
      this.ghostEl.classList.add("hidden");
    }

    // 2. Compact Floating Suggestion Menu
    const listHtml = this.items
      .map((item, idx) => {
        const badge = KIND_BADGE[item.kind] ?? KIND_BADGE.cmd;
        const activeCls = idx === this.selectedIdx ? " active" : "";
        const detailHtml = item.detail
          ? `<span class="ac-detail">${escapeHtml(item.detail)}</span>`
          : "";
        return `<div class="ac-item${activeCls}" data-idx="${idx}">
          <span class="ac-kind ${badge.cls}">${badge.label}</span>
          <span class="ac-label">${escapeHtml(item.label)}</span>
          ${detailHtml}
        </div>`;
      })
      .join("");

    this.popupEl.innerHTML = `<div class="ac-list">${listHtml}</div>
      <div class="ac-footer">
        <span><kbd>→</kbd> ghost</span>
        <span><kbd>Tab</kbd> accept</span>
        <span><kbd>Ctrl+N/P</kbd> cycle</span>
        <span><kbd>Esc</kbd> hide</span>
      </div>`;

    this.popupEl.querySelectorAll<HTMLElement>(".ac-item").forEach((el) => {
      let downY = 0;
      let downType = "mouse";
      el.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        downY = e.clientY;
        downType = e.pointerType;
        if (e.pointerType !== "touch") {
          // Keep focus on desktop textarea when clicking an item
          e.preventDefault();
        }
      });
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (Math.abs(e.clientY - downY) > 10) return;
        const idx = Number(el.dataset.idx);
        const item = this.items[idx];
        if (item) {
          this.acceptItem(item);
          if (downType !== "touch") {
            this.term.focus();
          }
        }
      });
    });

    this.popupEl.classList.remove("hidden");

    // Position popup smartly below cursor, or flip above if near bottom,
    // clamping maxHeight so it NEVER overlaps the cursor line or clips behind
    // a mobile virtual keyboard.
    const isNarrow = pos.wrapWidth <= 640;
    const popupWidth = Math.min(460, Math.max(180, pos.wrapWidth - 16));
    const itemH = isNarrow ? 42 : 30;
    const footerH = isNarrow ? 0 : 28;
    const desiredHeight = Math.min(isNarrow ? 184 : 220, this.items.length * itemH + footerH + 10);
    const left = Math.max(8, Math.min(pos.x, pos.wrapWidth - popupWidth - 8));
    const spaceBelow = Math.max(0, pos.wrapHeight - (pos.y + pos.cellHeight) - 8);
    const spaceAbove = Math.max(0, pos.y - 8);
    let top: number;
    let maxHeight: number;
    if (spaceBelow >= desiredHeight || spaceBelow >= spaceAbove) {
      top = pos.y + pos.cellHeight + 4;
      maxHeight = Math.max(64, Math.min(desiredHeight, spaceBelow));
    } else {
      maxHeight = Math.max(64, Math.min(desiredHeight, spaceAbove));
      top = Math.max(6, pos.y - maxHeight - 4);
    }

    this.popupEl.style.left = `${left}px`;
    this.popupEl.style.top = `${top}px`;
    this.popupEl.style.width = `${popupWidth}px`;
    this.popupEl.style.maxHeight = `${maxHeight}px`;
  }

  private getCursorPixelPosition(): {
    x: number;
    y: number;
    cellWidth: number;
    cellHeight: number;
    wrapWidth: number;
    wrapHeight: number;
  } | null {
    let m = this.metrics;
    if (!m || m.cols !== this.term.cols || m.rows !== this.term.rows) {
      // Scope to THIS session's xterm (see LocalEchoOverlay.getMetrics): the
      // wrap holds one host per session and a wrap-level query can hit a
      // hidden screen with a zero-sized rect.
      const screen = this.term.element?.querySelector<HTMLElement>(".xterm-screen") ?? null;
      if (!screen || this.term.cols <= 0 || this.term.rows <= 0) return null;

      const wrapRect = this.wrap.getBoundingClientRect();
      const screenRect = screen.getBoundingClientRect();
      if (screenRect.width <= 0 || screenRect.height <= 0) return null;

      m = {
        offsetX: screenRect.left - wrapRect.left,
        offsetY: screenRect.top - wrapRect.top,
        cellWidth: screenRect.width / this.term.cols,
        cellHeight: screenRect.height / this.term.rows,
        wrapWidth: wrapRect.width,
        wrapHeight: wrapRect.height,
        cols: this.term.cols,
        rows: this.term.rows,
      };
      this.metrics = m;
    }

    // Always use live wrap dimensions so mobile keyboard open/close never uses stale wrapHeight
    const liveWrapWidth = this.wrap.clientWidth || m.wrapWidth;
    const liveWrapHeight = this.wrap.clientHeight || m.wrapHeight;
    const buf = this.term.buffer.active;
    const x = m.offsetX + buf.cursorX * m.cellWidth;
    const y = m.offsetY + buf.cursorY * m.cellHeight;
    return {
      x,
      y,
      cellWidth: m.cellWidth,
      cellHeight: m.cellHeight,
      wrapWidth: liveWrapWidth,
      wrapHeight: liveWrapHeight,
    };
  }

  private hide(): void {
    this.ghostEl.classList.add("hidden");
    this.popupEl.classList.add("hidden");
  }
}

function extractNextWord(suffix: string): string {
  const m = suffix.match(/^(\s*\S+)/);
  return m ? m[1] : suffix;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
