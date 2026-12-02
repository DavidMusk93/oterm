// Warp-style decoupled native bottom Input Editor.
// Uses a real 16px <textarea> so mobile keyboards, CJK IME composition,
// cursor dragging, and multi-line editing work natively without ever zooming
// or shrinking the viewport.

export interface WarpInputCallbacks {
  onSubmitCommand: (cmd: string) => void;
  onSendRaw: (data: string) => void;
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
  private readonly callbacks: WarpInputCallbacks;

  private history: string[] = [];
  private historyIdx = -1;
  private draftBeforeHistory = "";
  private running = false;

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
    this.autoResize();
    if (shouldFocus) {
      this.textarea.focus();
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
    this.textarea.focus();
  }

  public navigateHistory(dir: -1 | 1): void {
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
    this.textarea.focus();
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
    this.textarea.style.height = `${Math.min(maxH, Math.max(36, this.textarea.scrollHeight))}px`;
  }

  private submit(): void {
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
    });

    this.textarea.addEventListener("keydown", (ev: KeyboardEvent) => {
      // Never intercept CJK IME composition
      if (ev.isComposing || ev.keyCode === 229) return;

      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        this.submit();
        return;
      }

      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === "c") {
        if (this.textarea.value.length > 0) {
          ev.preventDefault();
          this.textarea.value = "";
          this.autoResize();
          return;
        }
        ev.preventDefault();
        this.callbacks.onSendRaw("\x03");
        return;
      }

      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === "d") {
        if (this.textarea.value.length === 0) {
          ev.preventDefault();
          this.callbacks.onSendRaw("\x04");
          return;
        }
      }

      if (ev.key === "ArrowUp" && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
        const pos = this.textarea.selectionStart;
        const before = this.textarea.value.slice(0, pos);
        if (!before.includes("\n") && this.history.length > 0) {
          ev.preventDefault();
          if (this.historyIdx === -1) {
            this.draftBeforeHistory = this.textarea.value;
            this.historyIdx = this.history.length - 1;
          } else if (this.historyIdx > 0) {
            this.historyIdx -= 1;
          }
          this.textarea.value = this.history[this.historyIdx];
          this.autoResize();
          this.textarea.selectionStart = this.textarea.selectionEnd = this.textarea.value.length;
        }
        return;
      }

      if (ev.key === "ArrowDown" && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
        if (this.historyIdx !== -1) {
          const pos = this.textarea.selectionStart;
          const after = this.textarea.value.slice(pos);
          if (!after.includes("\n")) {
            ev.preventDefault();
            if (this.historyIdx < this.history.length - 1) {
              this.historyIdx += 1;
              this.textarea.value = this.history[this.historyIdx];
            } else {
              this.historyIdx = -1;
              this.textarea.value = this.draftBeforeHistory;
            }
            this.autoResize();
            this.textarea.selectionStart = this.textarea.selectionEnd = this.textarea.value.length;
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
