// Warp-style decoupled native bottom Input Editor with server-backed Tab Completion.
// Uses a real 16px <textarea> so mobile keyboards, CJK IME composition,
// cursor dragging, and multi-line editing work natively without ever zooming
// or shrinking the viewport.

import type { CompletionItem } from "./protocol";
import type { LocalCompleter } from "./local_complete";

export interface WarpInputCallbacks {
  onSubmitCommand: (cmd: string) => void;
  onSendRaw: (data: string) => void;
  onRequestComplete?: (seq: number, line: string) => void;
  onClearView?: () => void;
}

const HISTORY_KEY = "oterm_warp_history";
const MAX_HISTORY = 120;

export class WarpInputBar {
  private readonly root: HTMLElement;
  private readonly textarea: HTMLTextAreaElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly stopBtn: HTMLButtonElement;
  private readonly cwdEl: HTMLElement;
  private readonly branchEl: HTMLElement;
  private readonly popupEl: HTMLElement;
  private readonly callbacks: WarpInputCallbacks;

  private history: string[] = [];
  private historyIdx = -1;
  private draftBeforeHistory = "";
  private running = false;

  // Completion state
  private acEnabled = localStorage.getItem("oterm_ac_enabled") !== "0";
  private localCompleter: LocalCompleter | null = null;
  private completeSeq = 0;
  private completeTimer: number | null = null;
  private completions: CompletionItem[] = [];
  private selectedIdx = 0;

  constructor(
    root: HTMLElement,
    textarea: HTMLTextAreaElement,
    sendBtn: HTMLButtonElement,
    stopBtn: HTMLButtonElement,
    cwdEl: HTMLElement,
    branchEl: HTMLElement,
    callbacks: WarpInputCallbacks
  ) {
    this.root = root;
    this.textarea = textarea;
    this.sendBtn = sendBtn;
    this.stopBtn = stopBtn;
    this.cwdEl = cwdEl;
    this.branchEl = branchEl;
    this.callbacks = callbacks;

    // Create completion popup anchored above the input bar
    this.popupEl = document.createElement("div");
    this.popupEl.className = "warp-ac-popup hidden";
    this.popupEl.setAttribute("role", "listbox");
    this.root.prepend(this.popupEl);

    this.loadHistory();
    this.bindEvents();
  }

  public setContext(cwd: string, branch?: string): void {
    const short = cwd
      ? cwd.replace(/^\/root(?=\/|$)/, "~").replace(/^\/home\/[^/]+(?=\/|$)/, "~")
      : "~";
    this.cwdEl.textContent = short;
    if (branch) {
      this.branchEl.textContent = branch;
      this.branchEl.classList.remove("hidden");
    } else {
      this.branchEl.classList.add("hidden");
    }
  }

  public setRunning(running: boolean): void {
    this.running = running;
    this.stopBtn.classList.toggle("hidden", !running);
    this.root.classList.toggle("is-running", running);
    this.textarea.placeholder = running
      ? "Command running… type stdin or press ^C"
      : "Run a command… (Tab complete, ↑↓ history)";
  }

  public focus(): void {
    this.textarea.focus();
  }

  public getDraft(): string {
    return this.textarea.value;
  }

  public setDraft(text: string, shouldFocus = true): void {
    this.textarea.value = text;
    this.historyIdx = -1;
    this.closeCompletions();
    this.autoResize();
    if (shouldFocus) {
      this.textarea.focus();
      this.textarea.selectionStart = this.textarea.selectionEnd = this.textarea.value.length;
    }
  }

  public insertText(text: string): void {
    const start = this.textarea.selectionStart ?? this.textarea.value.length;
    const end = this.textarea.selectionEnd ?? this.textarea.value.length;
    const val = this.textarea.value;
    this.textarea.value = val.slice(0, start) + text + val.slice(end);
    const nextPos = start + text.length;
    this.textarea.selectionStart = this.textarea.selectionEnd = nextPos;
    this.historyIdx = -1;
    this.autoResize();
    if (!window.matchMedia("(pointer: coarse)").matches || document.activeElement === this.textarea) {
      this.textarea.focus();
    }
  }

  public navigateHistory(dir: -1 | 1): void {
    this.closeCompletions();
    if (this.history.length === 0) return;
    if (dir === -1) {
      if (this.historyIdx === -1) {
        this.draftBeforeHistory = this.textarea.value;
        this.historyIdx = this.history.length - 1;
      } else if (this.historyIdx > 0) {
        this.historyIdx -= 1;
      }
      this.textarea.value = this.history[this.historyIdx];
    } else if (this.historyIdx !== -1) {
      if (this.historyIdx < this.history.length - 1) {
        this.historyIdx += 1;
        this.textarea.value = this.history[this.historyIdx];
      } else {
        this.historyIdx = -1;
        this.textarea.value = this.draftBeforeHistory;
      }
    }
    this.autoResize();
    this.textarea.selectionStart = this.textarea.selectionEnd = this.textarea.value.length;
    if (!window.matchMedia("(pointer: coarse)").matches || document.activeElement === this.textarea) {
      this.textarea.focus();
    }
  }

  public setAutocompleteEnabled(next: boolean): void {
    this.acEnabled = next;
    if (!next) this.closeCompletions();
  }

  public setLocalCompleter(lc: LocalCompleter): void {
    this.localCompleter = lc;
  }

  public tryAcceptSelected(): boolean {
    if (this.completions.length === 0) return false;
    const item = this.completions[this.selectedIdx];
    if (!item) return false;
    this.acceptCompletion(item);
    return true;
  }

  public tryDismissCompletions(): boolean {
    if (this.completions.length === 0) return false;
    this.closeCompletions();
    return true;
  }

  public onCompleteResponse(seq: number, items: CompletionItem[]): void {
    if (!this.acEnabled || seq !== this.completeSeq) return;
    if (!items || items.length === 0) {
      // Fall back to local history matches if any exist for current prefix
      const local = this.matchLocalHistory(this.getCurrentPrefix());
      if (local.length > 0) {
        this.completions = local;
        this.selectedIdx = 0;
        this.renderCompletions();
      } else {
        this.closeCompletions();
      }
      return;
    }
    this.completions = items.slice(0, 8);
    this.selectedIdx = 0;
    this.renderCompletions();
  }

  public closeCompletions(): void {
    this.completions = [];
    this.selectedIdx = 0;
    this.popupEl.classList.add("hidden");
    this.popupEl.replaceChildren();
  }

  private getCurrentPrefix(): string {
    const val = this.textarea.value;
    const pos = this.textarea.selectionStart ?? val.length;
    return val.slice(0, pos);
  }

  private matchLocalHistory(prefix: string): CompletionItem[] {
    const q = prefix.trimStart();
    if (!q || q.includes("\n")) return [];
    const matches: CompletionItem[] = [];
    const seen = new Set<string>();
    for (let i = this.history.length - 1; i >= 0 && matches.length < 4; i--) {
      const cmd = this.history[i];
      if (cmd.length > q.length && cmd.startsWith(q) && !seen.has(cmd)) {
        seen.add(cmd);
        const suffix = cmd.slice(q.length);
        matches.push({
          label: cmd,
          insert_text: suffix,
          replace_len: 0,
          ghost_suffix: suffix,
          kind: "history",
          detail: "recent",
        });
      }
    }
    return matches;
  }

  private requestCompletionsNow(): void {
    if (!this.acEnabled || this.running || !this.callbacks.onRequestComplete) return;
    const val = this.textarea.value;
    if (!val.trim() || val.includes("\n")) {
      this.closeCompletions();
      return;
    }
    const prefix = this.getCurrentPrefix();
    this.completeSeq = (this.completeSeq + 1) & 0x7fffffff;
    this.callbacks.onRequestComplete(this.completeSeq, prefix);
  }

  private scheduleCompletions(): void {
    if (this.completeTimer !== null) window.clearTimeout(this.completeTimer);
    if (!this.acEnabled) {
      this.closeCompletions();
      return;
    }
    const val = this.textarea.value;
    if (!val.trim() || val.includes("\n") || this.running) {
      this.closeCompletions();
      return;
    }
    const prefix = this.getCurrentPrefix();
    // Instant 0ms Zero-RTT local completion (cwd files + git refs + CLI graph + history)
    const local = this.localCompleter
      ? this.localCompleter.complete(prefix, 8)
      : this.matchLocalHistory(prefix);
    if (local.length > 0) {
      this.completions = local;
      this.selectedIdx = 0;
      this.renderCompletions();
      // Skip server round-trip completely when local index already covers this query
      if (this.localCompleter && local.length >= 3 && !this.localCompleter.needsServerFallback(prefix)) {
        return;
      }
    } else if (this.localCompleter && !this.localCompleter.needsServerFallback(prefix)) {
      this.closeCompletions();
      return;
    }
    this.completeTimer = window.setTimeout(() => {
      this.completeTimer = null;
      this.requestCompletionsNow();
    }, 35);
  }

  private acceptCompletion(item: CompletionItem): void {
    const pos = this.textarea.selectionStart ?? this.textarea.value.length;
    const val = this.textarea.value;
    const replaceStart = Math.max(0, pos - item.replace_len);
    const nextVal = val.slice(0, replaceStart) + item.insert_text + val.slice(pos);
    const nextPos = replaceStart + item.insert_text.length;
    this.textarea.value = nextVal;
    this.textarea.selectionStart = this.textarea.selectionEnd = nextPos;
    this.closeCompletions();
    this.autoResize();
    this.textarea.focus();
  }

  private renderCompletions(): void {
    this.popupEl.replaceChildren();
    if (this.completions.length === 0) {
      this.popupEl.classList.add("hidden");
      return;
    }
    const kindClsMap: Record<CompletionItem["kind"], { label: string; cls: string }> = {
      history: { label: "HIST", cls: "ac-k-hist" },
      dir: { label: "DIR", cls: "ac-k-dir" },
      file: { label: "FILE", cls: "ac-k-file" },
      git: { label: "GIT", cls: "ac-k-git" },
      cmd: { label: "CMD", cls: "ac-k-cmd" },
      flag: { label: "FLAG", cls: "ac-k-flag" },
    };
    this.completions.forEach((item, idx) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `warp-ac-item${idx === this.selectedIdx ? " active" : ""}`;
      row.setAttribute("role", "option");

      const badge = kindClsMap[item.kind] ?? kindClsMap.cmd;
      const kind = document.createElement("span");
      kind.className = `ac-kind ${badge.cls}`;
      kind.textContent = badge.label;

      const label = document.createElement("span");
      label.className = "warp-ac-label";
      label.textContent = item.label;

      row.appendChild(kind);
      row.appendChild(label);

      if (item.detail) {
        const detail = document.createElement("span");
        detail.className = "warp-ac-detail";
        detail.textContent = item.detail;
        row.appendChild(detail);
      }

      let downY = 0;
      row.addEventListener("pointerdown", (e) => {
        downY = e.clientY;
        if (e.pointerType !== "touch") {
          e.preventDefault();
        }
      });
      row.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (Math.abs(e.clientY - downY) > 10) return;
        this.acceptCompletion(item);
      });
      this.popupEl.appendChild(row);
    });
    this.popupEl.classList.remove("hidden");
  }

  private loadHistory(): void {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.history = parsed.filter((x): x is string => typeof x === "string").slice(-MAX_HISTORY);
        }
      }
    } catch {
      this.history = [];
    }
  }

  private pushHistory(cmd: string): void {
    const trimmed = cmd.trim();
    if (!trimmed) return;
    if (this.history[this.history.length - 1] !== trimmed) {
      this.history.push(trimmed);
      if (this.history.length > MAX_HISTORY) {
        this.history.shift();
      }
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(this.history));
      } catch {
        // ignore storage quota errors
      }
    }
    this.historyIdx = -1;
    this.draftBeforeHistory = "";
  }

  private autoResize(): void {
    this.textarea.style.height = "auto";
    const maxH = 140;
    this.textarea.style.height = `${Math.min(maxH, Math.max(34, this.textarea.scrollHeight))}px`;
  }

  /** Submits the current draft (mobile-bar Enter while in Block Mode). */
  public submitCurrent(): void {
    this.submit();
  }

  private submit(): void {
    this.closeCompletions();
    const raw = this.textarea.value;
    const cmd = raw.replace(/\r\n/g, "\n");
    if (cmd.trim().length > 0) {
      this.pushHistory(cmd);
    }
    this.textarea.value = "";
    this.autoResize();
    this.callbacks.onSubmitCommand(cmd);
  }

  private bindEvents(): void {
    this.textarea.addEventListener("input", () => {
      this.historyIdx = -1;
      this.autoResize();
      this.scheduleCompletions();
    });

    this.textarea.addEventListener("blur", () => {
      // Delay slightly so pointerdown on completion item fires first
      window.setTimeout(() => this.closeCompletions(), 120);
    });

    this.textarea.addEventListener("keydown", (ev: KeyboardEvent) => {
      // Never intercept CJK IME composition
      if (ev.isComposing || ev.keyCode === 229) return;

      // Completion popup navigation
      if (this.completions.length > 0) {
        if (ev.key === "Escape") {
          ev.preventDefault();
          this.closeCompletions();
          return;
        }
        if (ev.key === "Tab") {
          ev.preventDefault();
          this.acceptCompletion(this.completions[this.selectedIdx]);
          return;
        }
        if (ev.key === "ArrowDown" && !ev.shiftKey) {
          ev.preventDefault();
          this.selectedIdx = (this.selectedIdx + 1) % this.completions.length;
          this.renderCompletions();
          return;
        }
        if (ev.key === "ArrowUp" && !ev.shiftKey) {
          ev.preventDefault();
          this.selectedIdx = (this.selectedIdx - 1 + this.completions.length) % this.completions.length;
          this.renderCompletions();
          return;
        }
      } else if (ev.key === "Tab") {
        ev.preventDefault();
        this.requestCompletionsNow();
        return;
      }

      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        this.submit();
        return;
      }

      if (ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        const k = ev.key.toLowerCase();
        if (k === "c") {
          ev.preventDefault();
          if (this.textarea.value.length > 0) {
            this.textarea.value = "";
            this.closeCompletions();
            this.autoResize();
            return;
          }
          this.callbacks.onSendRaw("\x03");
          return;
        }
        if (k === "d" && this.textarea.value.length === 0) {
          ev.preventDefault();
          this.callbacks.onSendRaw("\x04");
          return;
        }
        if (k === "l") {
          ev.preventDefault();
          this.callbacks.onClearView?.();
          return;
        }
        if (k === "u") {
          ev.preventDefault();
          const pos = this.textarea.selectionStart ?? 0;
          this.textarea.value = this.textarea.value.slice(pos);
          this.textarea.selectionStart = this.textarea.selectionEnd = 0;
          this.autoResize();
          return;
        }
        if (k === "w") {
          ev.preventDefault();
          const pos = this.textarea.selectionStart ?? 0;
          const before = this.textarea.value.slice(0, pos);
          const trimmed = before.replace(/\S+\s*$/, "");
          this.textarea.value = trimmed + this.textarea.value.slice(pos);
          this.textarea.selectionStart = this.textarea.selectionEnd = trimmed.length;
          this.autoResize();
          return;
        }
      }

      if (ev.key === "ArrowUp" && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
        const pos = this.textarea.selectionStart;
        const before = this.textarea.value.slice(0, pos);
        if (!before.includes("\n") && this.history.length > 0) {
          ev.preventDefault();
          this.navigateHistory(-1);
        }
        return;
      }

      if (ev.key === "ArrowDown" && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
        if (this.historyIdx !== -1) {
          const pos = this.textarea.selectionStart;
          const after = this.textarea.value.slice(pos);
          if (!after.includes("\n")) {
            ev.preventDefault();
            this.navigateHistory(1);
          }
        }
      }
    });

    this.sendBtn.addEventListener("pointerdown", (e) => e.preventDefault());
    this.sendBtn.addEventListener("click", () => {
      this.submit();
      this.textarea.focus();
    });

    this.stopBtn.addEventListener("pointerdown", (e) => e.preventDefault());
    this.stopBtn.addEventListener("click", () => {
      this.callbacks.onSendRaw("\x03");
    });
  }
}
