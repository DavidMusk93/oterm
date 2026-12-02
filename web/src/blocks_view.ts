import type { BlockEvent, BlockSyncPayload, WarpBlock } from "./protocol";
import { renderAnsiToFragment, stripAnsi } from "./ansi";
import { copyTextToClipboard } from "./clipboard";

export interface WarpBlocksCallbacks {
  onRerunCommand: (cmd: string) => void;
  onCopySuccess: (label: string) => void;
  onRunningChange: (running: boolean) => void;
}

function shortCwd(cwd: string): string {
  if (!cwd) return "~";
  return cwd.replace(/^\/root(?=\/|$)/, "~").replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

function formatDuration(startMs: number, endMs?: number): string {
  if (!endMs || endMs < startMs) return "";
  const ms = endMs - startMs;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

interface BlockDomRefs {
  card: HTMLElement;
  statusEl: HTMLElement;
  durationEl: HTMLElement;
  bodyEl: HTMLPreElement;
  truncEl: HTMLElement;
}

export class WarpBlocksView {
  private readonly container: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly emptyEl: HTMLElement;
  private readonly latestBtn: HTMLElement;
  private readonly callbacks: WarpBlocksCallbacks;

  private blocks = new Map<number, WarpBlock>();
  private blockOrder: number[] = [];
  private domRefs = new Map<number, BlockDomRefs>();
  private dirtyBodyIds = new Set<number>();
  private renderRaf: number | null = null;
  private stickToBottom = true;
  private jumpingToBottom = false;
  private jumpTimer: number | null = null;
  private runningBlockId: number | null = null;
  private osc133Active = false;

  constructor(
    container: HTMLElement,
    listEl: HTMLElement,
    emptyEl: HTMLElement,
    latestBtn: HTMLElement,
    callbacks: WarpBlocksCallbacks
  ) {
    this.container = container;
    this.listEl = listEl;
    this.emptyEl = emptyEl;
    this.latestBtn = latestBtn;
    this.callbacks = callbacks;

    this.container.addEventListener(
      "scroll",
      () => {
        if (this.jumpingToBottom) return;
        const dist = this.container.scrollHeight - this.container.scrollTop - this.container.clientHeight;
        this.stickToBottom = dist <= 48;
        this.latestBtn.classList.toggle("hidden", this.stickToBottom);
      },
      { passive: true }
    );

    // Stop touch/pointer events on the floating button from bubbling to parent
    // terminal handlers, and trigger jump immediately on tap/click.
    this.latestBtn.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
    });
    this.latestBtn.addEventListener("touchstart", (e) => {
      e.stopPropagation();
    }, { passive: true });
    this.latestBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.scrollToBottom();
    });
  }

  public isOsc133Active(): boolean {
    return this.osc133Active;
  }

  public isRunning(): boolean {
    return this.runningBlockId !== null;
  }

  public reset(): void {
    this.blocks.clear();
    this.blockOrder = [];
    this.domRefs.clear();
    this.dirtyBodyIds.clear();
    this.runningBlockId = null;
    this.osc133Active = false;
    this.listEl.replaceChildren();
    this.emptyEl.classList.remove("hidden");
    this.latestBtn.classList.add("hidden");
    this.stickToBottom = true;
    this.callbacks.onRunningChange(false);
  }

  public applySync(payload: BlockSyncPayload): void {
    this.blocks.clear();
    this.blockOrder = [];
    this.domRefs.clear();
    this.dirtyBodyIds.clear();
    this.listEl.replaceChildren();
    this.osc133Active = payload.osc133_active;
    this.runningBlockId = null;

    for (const blk of payload.blocks) {
      this.blocks.set(blk.id, { ...blk });
      this.blockOrder.push(blk.id);
      if (blk.exit_code === undefined || blk.exit_code === null) {
        this.runningBlockId = blk.id;
      }
      const refs = this.createBlockElement(blk);
      this.domRefs.set(blk.id, refs);
      this.listEl.appendChild(refs.card);
      this.renderBlockBody(blk, refs);
    }

    this.emptyEl.classList.toggle("hidden", this.blockOrder.length > 0);
    this.callbacks.onRunningChange(this.runningBlockId !== null);
    this.stickToBottom = true;
    this.scheduleScrollBottom();
  }

  public applyEvent(ev: BlockEvent): void {
    this.osc133Active = true;
    switch (ev.kind) {
      case "prompt_ready": {
        if (this.runningBlockId !== null) {
          this.runningBlockId = null;
          this.callbacks.onRunningChange(false);
        }
        break;
      }
      case "block_start": {
        const blk: WarpBlock = { ...ev.block };
        this.blocks.set(blk.id, blk);
        this.blockOrder.push(blk.id);
        this.runningBlockId = blk.id;
        const refs = this.createBlockElement(blk);
        this.domRefs.set(blk.id, refs);
        this.listEl.appendChild(refs.card);
        this.emptyEl.classList.add("hidden");
        // Keep DOM bounded to 150 cards
        while (this.blockOrder.length > 150) {
          const oldId = this.blockOrder.shift()!;
          this.blocks.delete(oldId);
          this.domRefs.get(oldId)?.card.remove();
          this.domRefs.delete(oldId);
        }
        this.callbacks.onRunningChange(true);
        this.stickToBottom = true;
        this.scheduleScrollBottom();
        break;
      }
      case "block_append": {
        const blk = this.blocks.get(ev.id);
        if (!blk) return;
        blk.output += ev.chunk;
        blk.truncated = ev.truncated;
        this.dirtyBodyIds.add(ev.id);
        this.scheduleRender();
        break;
      }
      case "block_finish": {
        const blk = this.blocks.get(ev.id);
        if (!blk) return;
        blk.exit_code = ev.exit_code;
        blk.finished_at_ms = ev.finished_at_ms;
        if (this.runningBlockId === ev.id) {
          this.runningBlockId = null;
          this.callbacks.onRunningChange(false);
        }
        const refs = this.domRefs.get(ev.id);
        if (refs) {
          this.updateBlockHeaderStatus(blk, refs);
        }
        this.dirtyBodyIds.add(ev.id);
        this.scheduleRender();
        break;
      }
    }
  }

  public scrollToBottom(): void {
    this.stickToBottom = true;
    this.jumpingToBottom = true;
    this.latestBtn.classList.add("hidden");
    if (this.jumpTimer !== null) {
      window.clearTimeout(this.jumpTimer);
    }

    // Cancel any active iOS/Android touch momentum scrolling so it cannot
    // overwrite scrollTop on the next frame.
    const prevOverflow = this.container.style.overflowY;
    this.container.style.overflowY = "hidden";
    void this.container.offsetHeight;
    this.container.style.overflowY = prevOverflow;

    const snap = () => {
      const last = this.listEl.lastElementChild;
      if (last instanceof HTMLElement) {
        last.scrollIntoView({ block: "end", behavior: "auto" });
      }
      this.container.scrollTop = this.container.scrollHeight;
    };

    snap();
    // Re-assert across 2 animation frames because `content-visibility: auto`
    // expands real heights as offscreen bottom blocks enter layout.
    window.requestAnimationFrame(() => {
      snap();
      window.requestAnimationFrame(() => {
        snap();
      });
    });

    this.jumpTimer = window.setTimeout(() => {
      this.jumpTimer = null;
      this.jumpingToBottom = false;
      snap();
    }, 260);
  }

  public copyLastBlockOutput(): boolean {
    if (this.blockOrder.length === 0) return false;
    const last = this.blocks.get(this.blockOrder[this.blockOrder.length - 1]);
    if (!last) return false;
    const text = `$ ${last.command}\n${stripAnsi(last.output)}`.trim();
    void copyTextToClipboard(text).then((ok) => {
      this.callbacks.onCopySuccess(ok ? "Copied last block" : "Copy failed");
    });
    return true;
  }

  private scheduleRender(): void {
    if (this.renderRaf !== null) return;
    this.renderRaf = window.requestAnimationFrame(() => {
      this.renderRaf = null;
      for (const id of this.dirtyBodyIds) {
        const blk = this.blocks.get(id);
        const refs = this.domRefs.get(id);
        if (blk && refs) {
          this.renderBlockBody(blk, refs);
        }
      }
      this.dirtyBodyIds.clear();
      if (this.stickToBottom) {
        this.container.scrollTop = this.container.scrollHeight;
      }
    });
  }

  private scheduleScrollBottom(): void {
    window.requestAnimationFrame(() => {
      if (this.stickToBottom) {
        this.container.scrollTop = this.container.scrollHeight;
      }
    });
  }

  private createBlockElement(blk: WarpBlock): BlockDomRefs {
    const card = document.createElement("article");
    card.className = "warp-block";
    card.dataset.blockId = String(blk.id);

    const header = document.createElement("header");
    header.className = "warp-block-head";

    const metaRow = document.createElement("div");
    metaRow.className = "warp-block-meta";

    const statusEl = document.createElement("span");
    statusEl.className = "warp-status";

    const cwdEl = document.createElement("span");
    cwdEl.className = "warp-cwd";
    cwdEl.textContent = shortCwd(blk.cwd);

    metaRow.appendChild(statusEl);
    metaRow.appendChild(cwdEl);

    if (blk.git_branch) {
      const br = document.createElement("span");
      br.className = "warp-branch";
      br.textContent = blk.git_branch;
      metaRow.appendChild(br);
    }

    const durationEl = document.createElement("span");
    durationEl.className = "warp-duration";
    metaRow.appendChild(durationEl);

    const actions = document.createElement("div");
    actions.className = "warp-block-actions";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "warp-act-btn";
    copyBtn.textContent = "Copy";
    copyBtn.title = "Copy block output";
    copyBtn.addEventListener("click", () => {
      const cur = this.blocks.get(blk.id);
      if (!cur) return;
      const plain = stripAnsi(cur.output).trim() || cur.command;
      void copyTextToClipboard(plain).then((ok) => {
        this.callbacks.onCopySuccess(ok ? "Copied block output" : "Copy failed");
      });
    });

    const rerunBtn = document.createElement("button");
    rerunBtn.type = "button";
    rerunBtn.className = "warp-act-btn";
    rerunBtn.textContent = "↻";
    rerunBtn.title = "Run command again";
    rerunBtn.addEventListener("click", () => {
      if (blk.command) {
        this.callbacks.onRerunCommand(blk.command);
      }
    });

    actions.appendChild(copyBtn);
    actions.appendChild(rerunBtn);
    metaRow.appendChild(actions);

    const cmdRow = document.createElement("div");
    cmdRow.className = "warp-block-cmd";
    const promptGlyph = document.createElement("span");
    promptGlyph.className = "warp-cmd-prompt";
    promptGlyph.textContent = "$";
    const cmdText = document.createElement("code");
    cmdText.className = "warp-cmd-text";
    cmdText.textContent = blk.command || "(command)";
    cmdRow.appendChild(promptGlyph);
    cmdRow.appendChild(cmdText);

    header.appendChild(metaRow);
    header.appendChild(cmdRow);

    const bodyEl = document.createElement("pre");
    bodyEl.className = "warp-block-body hidden";

    const truncEl = document.createElement("div");
    truncEl.className = "warp-block-trunc hidden";
    truncEl.textContent = "Output truncated at 256 KiB — switch to Raw view for full buffer";

    card.appendChild(header);
    card.appendChild(bodyEl);
    card.appendChild(truncEl);

    const refs: BlockDomRefs = { card, statusEl, durationEl, bodyEl, truncEl };
    this.updateBlockHeaderStatus(blk, refs);
    return refs;
  }

  private updateBlockHeaderStatus(blk: WarpBlock, refs: BlockDomRefs): void {
    refs.card.classList.remove("running", "ok", "err");
    if (blk.exit_code === undefined || blk.exit_code === null) {
      refs.card.classList.add("running");
      refs.statusEl.className = "warp-status running";
      refs.statusEl.textContent = "●";
      refs.durationEl.textContent = "running…";
    } else if (blk.exit_code === 0) {
      refs.card.classList.add("ok");
      refs.statusEl.className = "warp-status ok";
      refs.statusEl.textContent = "✓";
      refs.durationEl.textContent = formatDuration(blk.started_at_ms, blk.finished_at_ms);
    } else {
      refs.card.classList.add("err");
      refs.statusEl.className = "warp-status err";
      refs.statusEl.textContent = `✕ ${blk.exit_code}`;
      refs.durationEl.textContent = formatDuration(blk.started_at_ms, blk.finished_at_ms);
    }
  }

  private renderBlockBody(blk: WarpBlock, refs: BlockDomRefs): void {
    if (!blk.output) {
      refs.bodyEl.classList.add("hidden");
      refs.truncEl.classList.add("hidden");
      return;
    }
    refs.bodyEl.classList.remove("hidden");
    refs.bodyEl.replaceChildren(renderAnsiToFragment(blk.output));
    refs.truncEl.classList.toggle("hidden", !blk.truncated);
  }
}
