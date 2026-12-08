import type { BlockEvent, BlockSyncPayload, WarpBlock } from "./protocol";
import { renderAnsiToFragment, stripAnsi } from "./ansi";
import { copyTextToClipboard } from "./clipboard";
import {
  analyzeContent,
  renderReshapedContent,
  reshapeKindLabel,
  type ReshapeAnalysis,
  type ReshapeKind,
} from "./reshape";
import { analyzeContentAsync } from "./reshape_client";

export interface WarpBlocksCallbacks {
  onRerunCommand: (cmd: string) => void;
  onEditCommand: (cmd: string) => void;
  onInterrupt: () => void;
  onSwitchToLineMode: () => void;
  onCopySuccess: (label: string) => void;
  onRunningChange: (running: boolean) => void;
}

function shortCwd(cwd: string): string {
  if (!cwd) return "~";
  return cwd.replace(/^\/root(?=\/|$)/, "~").replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

function formatDuration(startMs: number, endMs?: number): string {
  const end = endMs ?? Date.now();
  if (end < startMs) return "";
  const ms = end - startMs;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

interface BlockUiState {
  collapsed: boolean;
  wrap: boolean;
  /** User-selected view kind, or null to use auto-detected reshape kind. */
  chosenKind: ReshapeKind | null;
  analysis: ReshapeAnalysis | null;
}

interface BlockDomRefs {
  wrapper: HTMLElement;
  card: HTMLElement;
  statusEl: HTMLElement;
  durationEl: HTMLElement;
  runningActionsEl: HTMLElement;
  collapseBtn: HTMLButtonElement;
  reshapeBar: HTMLElement;
  reshapeBadge: HTMLElement;
  reshapeTabs: HTMLElement;
  wrapBtn: HTMLButtonElement;
  bodyHost: HTMLElement;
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
  private uiStates = new Map<number, BlockUiState>();
  private domRefs = new Map<number, BlockDomRefs>();
  private dirtyBodyIds = new Set<number>();
  private renderRaf: number | null = null;
  private stickToBottom = true;
  private jumpingToBottom = false;
  private jumpTimer: number | null = null;
  private runningBlockId: number | null = null;
  private runningTimer: number | null = null;
  private osc133Active = false;
  private autoReshape = true;

  // Track last rendered cwd/branch so we only show a context divider when it changes
  private lastContextKey = "";

  // Block-mode search state
  private searchMatches: number[] = [];
  private searchIdx = -1;

  // Incremental streaming append state (eliminates O(N^2) re-render during live output)
  private pendingChunks = new Map<number, string[]>();
  private livePreMap = new Map<number, HTMLPreElement>();
  private unrenderedIds = new Set<number>();
  private lazyObserver: IntersectionObserver | null = null;
  private scrollRaf: number | null = null;
  private lastStreamFlushMs = 0;
  private streamThrottleTimer: number | null = null;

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

    if (typeof IntersectionObserver !== "undefined") {
      this.lazyObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const el = entry.target as HTMLElement;
            const id = Number(el.dataset.blockId);
            if (!Number.isFinite(id) || !this.unrenderedIds.has(id)) {
              this.lazyObserver?.unobserve(el);
              continue;
            }
            this.unrenderedIds.delete(id);
            this.lazyObserver?.unobserve(el);
            const blk = this.blocks.get(id);
            const refs = this.domRefs.get(id);
            const st = this.uiStates.get(id);
            if (blk && refs && st) {
              this.renderBlockBody(blk, refs, st);
            }
          }
        },
        { root: this.container, rootMargin: "400px 0px" }
      );
    }

    this.container.addEventListener(
      "scroll",
      () => {
        if (this.jumpingToBottom || this.scrollRaf !== null) return;
        this.scrollRaf = window.requestAnimationFrame(() => {
          this.scrollRaf = null;
          if (this.jumpingToBottom) return;
          const dist = this.container.scrollHeight - this.container.scrollTop - this.container.clientHeight;
          this.stickToBottom = dist <= 48;
          this.latestBtn.classList.toggle("hidden", this.stickToBottom);
        });
      },
      { passive: true }
    );

    this.latestBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.latestBtn.addEventListener("touchstart", (e) => e.stopPropagation(), { passive: true });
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

  public isAutoReshape(): boolean {
    return this.autoReshape;
  }

  public setAutoReshape(enabled: boolean): void {
    if (this.autoReshape === enabled) return;
    this.autoReshape = enabled;
    for (const id of this.blockOrder) {
      const st = this.uiStates.get(id);
      if (st) st.chosenKind = null;
      this.dirtyBodyIds.add(id);
    }
    this.scheduleRender();
  }

  public getLastBlock(): WarpBlock | null {
    if (this.blockOrder.length === 0) return null;
    return this.blocks.get(this.blockOrder[this.blockOrder.length - 1]) ?? null;
  }

  public clearVisible(): void {
    this.blocks.clear();
    this.blockOrder = [];
    this.uiStates.clear();
    this.domRefs.clear();
    this.dirtyBodyIds.clear();
    this.lastContextKey = "";
    this.clearSearch();
    this.listEl.replaceChildren();
    this.emptyEl.classList.remove("hidden");
    this.latestBtn.classList.add("hidden");
    this.stickToBottom = true;
  }

  public reset(): void {
    this.stopRunningTimer();
    this.runningBlockId = null;
    this.osc133Active = false;
    this.clearVisible();
    this.callbacks.onRunningChange(false);
  }

  public applySync(payload: BlockSyncPayload): void {
    this.stopRunningTimer();
    this.blocks.clear();
    this.blockOrder = [];
    this.uiStates.clear();
    this.domRefs.clear();
    this.dirtyBodyIds.clear();
    this.pendingChunks.clear();
    this.livePreMap.clear();
    this.unrenderedIds.clear();
    this.lazyObserver?.disconnect();
    this.lastContextKey = "";
    this.clearSearch();
    this.listEl.replaceChildren();
    this.osc133Active = payload.osc133_active;
    this.runningBlockId = null;

    const total = payload.blocks.length;
    const EAGER_TAIL_COUNT = 12;
    const eagerStart = Math.max(0, total - EAGER_TAIL_COUNT);
    const frag = document.createDocumentFragment();

    for (let i = 0; i < total; i++) {
      const blk = payload.blocks[i];
      this.blocks.set(blk.id, { ...blk });
      this.blockOrder.push(blk.id);
      const isRunning = blk.exit_code === undefined || blk.exit_code === null;
      if (isRunning) {
        this.runningBlockId = blk.id;
      }
      const isEager = i >= eagerStart || isRunning || !this.lazyObserver;
      const st: BlockUiState = {
        collapsed: false,
        wrap: true,
        chosenKind: null,
        analysis: null,
      };
      this.uiStates.set(blk.id, st);
      const refs = this.createBlockElement(blk, st);
      refs.wrapper.dataset.blockId = String(blk.id);
      this.domRefs.set(blk.id, refs);
      frag.appendChild(refs.wrapper);
      if (isEager) {
        this.renderBlockBody(blk, refs, st);
      } else if (blk.output) {
        this.unrenderedIds.add(blk.id);
        this.lazyObserver!.observe(refs.wrapper);
      }
    }

    this.listEl.appendChild(frag);

    if (this.runningBlockId !== null) {
      this.startRunningTimer();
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
          this.stopRunningTimer();
          this.callbacks.onRunningChange(false);
        }
        break;
      }
      case "block_start": {
        const blk: WarpBlock = { ...ev.block };
        this.blocks.set(blk.id, blk);
        this.blockOrder.push(blk.id);
        this.runningBlockId = blk.id;
        const st: BlockUiState = {
          collapsed: false,
          wrap: true,
          chosenKind: null,
          analysis: null,
        };
        this.uiStates.set(blk.id, st);
        const refs = this.createBlockElement(blk, st);
        this.domRefs.set(blk.id, refs);
        this.listEl.appendChild(refs.wrapper);
        this.emptyEl.classList.add("hidden");
        // Keep DOM bounded to 150 cards
        while (this.blockOrder.length > 150) {
          const oldId = this.blockOrder.shift()!;
          this.blocks.delete(oldId);
          this.uiStates.delete(oldId);
          this.domRefs.get(oldId)?.wrapper.remove();
          this.domRefs.delete(oldId);
        }
        this.startRunningTimer();
        this.callbacks.onRunningChange(true);
        this.stickToBottom = true;
        this.scheduleScrollBottom();
        break;
      }
      case "block_append": {
        const blk = this.blocks.get(ev.id);
        if (!blk) return;
        const MAX_CLIENT_BLOCK_CHARS = 512 * 1024;
        blk.output += ev.chunk;
        if (blk.output.length > MAX_CLIENT_BLOCK_CHARS) {
          let cut = blk.output.length - MAX_CLIENT_BLOCK_CHARS;
          const nl = blk.output.indexOf("\n", cut);
          if (nl !== -1 && nl + 1 < blk.output.length) cut = nl + 1;
          blk.output = blk.output.slice(cut);
          // Force full re-render after tail trim so DOM stays bounded too
          this.livePreMap.delete(ev.id);
          this.pendingChunks.delete(ev.id);
        } else if (ev.chunk) {
          let q = this.pendingChunks.get(ev.id);
          if (!q) {
            q = [];
            this.pendingChunks.set(ev.id, q);
          }
          q.push(ev.chunk);
        }
        blk.truncated = ev.truncated;
        this.dirtyBodyIds.add(ev.id);
        this.scheduleRender();
        break;
      }
      case "block_finish": {
        const blk = this.blocks.get(ev.id);
        if (!blk) return;
        this.pendingChunks.delete(ev.id);
        this.livePreMap.delete(ev.id);
        blk.exit_code = ev.exit_code;
        blk.finished_at_ms = ev.finished_at_ms;
        if (this.runningBlockId === ev.id) {
          this.runningBlockId = null;
          this.stopRunningTimer();
          this.callbacks.onRunningChange(false);
        }
        const st = this.uiStates.get(ev.id);
        const refs = this.domRefs.get(ev.id);
        if (refs) {
          this.updateBlockHeaderStatus(blk, refs);
        }
        if (st) {
          if (blk.output.length >= 4096) {
            const blockId = ev.id;
            void analyzeContentAsync(blk.output, blk.command).then((analysis) => {
              const curBlk = this.blocks.get(blockId);
              const curRefs = this.domRefs.get(blockId);
              const curSt = this.uiStates.get(blockId);
              if (curBlk && curRefs && curSt) {
                curSt.analysis = analysis;
                this.renderBlockBody(curBlk, curRefs, curSt);
              }
            });
          } else {
            st.analysis = analyzeContent(blk.output, blk.command);
          }
        }
        this.dirtyBodyIds.add(ev.id);
        this.scheduleRender();
        break;
      }
    }
  }

  public search(
    query: string,
    opts: { regex: boolean; caseSensitive: boolean },
    direction: 1 | -1 = 1
  ): { total: number; index: number } {
    this.clearSearchHighlights();
    const q = query.trim();
    if (!q) {
      this.searchMatches = [];
      this.searchIdx = -1;
      return { total: 0, index: -1 };
    }

    let matcher: (text: string) => boolean;
    if (opts.regex) {
      try {
        const re = new RegExp(q, opts.caseSensitive ? "" : "i");
        matcher = (t) => re.test(t);
      } catch {
        this.searchMatches = [];
        this.searchIdx = -1;
        return { total: 0, index: -1 };
      }
    } else {
      const needle = opts.caseSensitive ? q : q.toLowerCase();
      matcher = (t) => (opts.caseSensitive ? t : t.toLowerCase()).includes(needle);
    }

    const hits: number[] = [];
    for (const id of this.blockOrder) {
      const blk = this.blocks.get(id);
      if (!blk) continue;
      const plain = this.uiStates.get(id)?.analysis?.plain ?? stripAnsi(blk.output);
      if (matcher(blk.command) || matcher(plain)) {
        hits.push(id);
        this.domRefs.get(id)?.card.classList.add("search-hit");
      }
    }

    if (hits.length === 0) {
      this.searchMatches = [];
      this.searchIdx = -1;
      return { total: 0, index: -1 };
    }

    const sameSet =
      hits.length === this.searchMatches.length &&
      hits.every((id, i) => id === this.searchMatches[i]);

    if (sameSet && this.searchIdx >= 0) {
      this.searchIdx = (this.searchIdx + direction + hits.length) % hits.length;
    } else {
      this.searchMatches = hits;
      this.searchIdx = direction === 1 ? hits.length - 1 : 0;
    }

    const activeId = this.searchMatches[this.searchIdx];
    const refs = this.domRefs.get(activeId);
    if (refs) {
      // Auto-expand collapsed matching block
      const st = this.uiStates.get(activeId);
      if (st?.collapsed) {
        st.collapsed = false;
        this.applyCollapseState(refs, st);
      }
      refs.card.classList.add("search-current");
      refs.card.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    return { total: hits.length, index: this.searchIdx };
  }

  public clearSearch(): void {
    this.clearSearchHighlights();
    this.searchMatches = [];
    this.searchIdx = -1;
  }

  private clearSearchHighlights(): void {
    for (const refs of this.domRefs.values()) {
      refs.card.classList.remove("search-hit", "search-current");
    }
  }

  public scrollToBottom(): void {
    this.stickToBottom = true;
    this.jumpingToBottom = true;
    this.latestBtn.classList.add("hidden");
    if (this.jumpTimer !== null) {
      window.clearTimeout(this.jumpTimer);
    }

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
    window.requestAnimationFrame(() => {
      snap();
      window.requestAnimationFrame(() => snap());
    });

    this.jumpTimer = window.setTimeout(() => {
      this.jumpTimer = null;
      this.jumpingToBottom = false;
      snap();
    }, 260);
  }

  public copyLastBlockOutput(): boolean {
    const last = this.getLastBlock();
    if (!last) return false;
    const text = `$ ${last.command}\n${stripAnsi(last.output)}`.trim();
    void copyTextToClipboard(text).then((ok) => {
      this.callbacks.onCopySuccess(ok ? "Copied last block" : "Copy failed");
    });
    return true;
  }

  private startRunningTimer(): void {
    this.stopRunningTimer();
    this.runningTimer = window.setInterval(() => {
      if (this.runningBlockId === null) {
        this.stopRunningTimer();
        return;
      }
      const blk = this.blocks.get(this.runningBlockId);
      const refs = this.domRefs.get(this.runningBlockId);
      if (blk && refs) {
        refs.durationEl.textContent = formatDuration(blk.started_at_ms);
      }
    }, 250);
  }

  private stopRunningTimer(): void {
    if (this.runningTimer !== null) {
      window.clearInterval(this.runningTimer);
      this.runningTimer = null;
    }
  }

  private scheduleRender(): void {
    if (this.renderRaf !== null || this.streamThrottleTimer !== null) return;
    const elapsed = performance.now() - this.lastStreamFlushMs;
    const MIN_FLUSH_INTERVAL_MS = 48;
    const runFlush = () => {
      this.renderRaf = window.requestAnimationFrame(() => {
        this.renderRaf = null;
        this.lastStreamFlushMs = performance.now();
        for (const id of this.dirtyBodyIds) {
          const blk = this.blocks.get(id);
          const refs = this.domRefs.get(id);
          const st = this.uiStates.get(id);
          if (blk && refs && st) {
            this.renderBlockIncrementalOrFull(blk, refs, st);
          }
        }
        this.dirtyBodyIds.clear();
        if (this.stickToBottom) {
          this.container.scrollTop = this.container.scrollHeight;
        }
      });
    };
    if (elapsed >= MIN_FLUSH_INTERVAL_MS) {
      runFlush();
    } else {
      this.streamThrottleTimer = window.setTimeout(() => {
        this.streamThrottleTimer = null;
        runFlush();
      }, MIN_FLUSH_INTERVAL_MS - elapsed);
    }
  }

  private renderBlockIncrementalOrFull(blk: WarpBlock, refs: BlockDomRefs, st: BlockUiState): void {
    const isFinished = blk.exit_code !== undefined && blk.exit_code !== null;
    const chunks = this.pendingChunks.get(blk.id);
    this.pendingChunks.delete(blk.id);
    if (!isFinished && chunks && chunks.length > 0) {
      const joined = chunks.join("");
      const unified = joined.replace(/\x1b\[\?2026[hl]/g, "").replace(/\r\n/g, "\n");
      // Fast O(chunk) incremental DOM append when chunk has no in-place
      // carriage-return / erase-line / backspace rewrites.
      const hasRewrite =
        unified.includes("\r") ||
        unified.includes("\b") ||
        unified.includes("\x1b[2K") ||
        unified.includes("\x1b[K") ||
        unified.includes("\x1b[0K");
      if (!hasRewrite) {
        let pre = this.livePreMap.get(blk.id);
        if (!pre || !refs.bodyHost.contains(pre)) {
          // Initialize live <pre> from full output once
          this.renderBlockBody(blk, refs, st);
          const existingPre = refs.bodyHost.querySelector("pre.warp-block-body") as HTMLPreElement | null;
          if (existingPre) this.livePreMap.set(blk.id, existingPre);
          return;
        }
        refs.bodyHost.classList.remove("hidden");
        pre.appendChild(renderAnsiToFragment(unified));
        refs.truncEl.classList.toggle("hidden", !blk.truncated);
        return;
      }
    }
    this.livePreMap.delete(blk.id);
    this.renderBlockBody(blk, refs, st);
    if (!isFinished) {
      const pre = refs.bodyHost.querySelector("pre.warp-block-body") as HTMLPreElement | null;
      if (pre) this.livePreMap.set(blk.id, pre);
    }
  }

  private scheduleScrollBottom(): void {
    window.requestAnimationFrame(() => {
      if (this.stickToBottom) {
        this.container.scrollTop = this.container.scrollHeight;
      }
    });
  }

  private createBlockElement(blk: WarpBlock, st: BlockUiState): BlockDomRefs {
    const wrapper = document.createElement("div");
    wrapper.className = "warp-block-wrap";

    // Only render a compact context divider when cwd or git branch changes
    const ctxKey = `${blk.cwd}|${blk.git_branch ?? ""}`;
    if (ctxKey !== this.lastContextKey) {
      this.lastContextKey = ctxKey;
      const ctxRow = document.createElement("div");
      ctxRow.className = "warp-ctx-divider";
      const cwdEl = document.createElement("span");
      cwdEl.className = "warp-cwd";
      cwdEl.textContent = shortCwd(blk.cwd);
      ctxRow.appendChild(cwdEl);
      if (blk.git_branch) {
        const br = document.createElement("span");
        br.className = "warp-branch";
        br.textContent = blk.git_branch;
        ctxRow.appendChild(br);
      }
      wrapper.appendChild(ctxRow);
    }

    const card = document.createElement("article");
    card.className = "warp-block";
    card.dataset.blockId = String(blk.id);

    // Compact 1-row command header
    const header = document.createElement("header");
    header.className = "warp-block-head";

    const statusEl = document.createElement("span");
    statusEl.className = "warp-status";

    const cmdRow = document.createElement("div");
    cmdRow.className = "warp-block-cmd";
    const cmdText = document.createElement("code");
    cmdText.className = "warp-cmd-text";
    cmdText.textContent = blk.command || "(command)";
    cmdRow.appendChild(cmdText);

    const rightMeta = document.createElement("div");
    rightMeta.className = "warp-block-right";

    const durationEl = document.createElement("span");
    durationEl.className = "warp-duration";

    const runningActionsEl = document.createElement("div");
    runningActionsEl.className = "warp-running-acts hidden";

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "warp-act-btn is-danger";
    stopBtn.textContent = "^C";
    stopBtn.title = "Interrupt running command (Ctrl+C)";
    stopBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.callbacks.onInterrupt();
    });

    const rawHandoffBtn = document.createElement("button");
    rawHandoffBtn.type = "button";
    rawHandoffBtn.className = "warp-act-btn";
    rawHandoffBtn.textContent = "Line";
    rawHandoffBtn.title = "Switch to Line Mode for interactive input";
    rawHandoffBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.callbacks.onSwitchToLineMode();
    });

    runningActionsEl.appendChild(stopBtn);
    runningActionsEl.appendChild(rawHandoffBtn);

    const actions = document.createElement("div");
    actions.className = "warp-block-actions";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "warp-act-btn";
    copyBtn.textContent = "Copy";
    copyBtn.title = "Copy block output";
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const cur = this.blocks.get(blk.id);
      if (!cur) return;
      const plain = stripAnsi(cur.output).trim() || cur.command;
      void copyTextToClipboard(plain).then((ok) => {
        this.callbacks.onCopySuccess(ok ? "Copied block output" : "Copy failed");
      });
    });

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "warp-act-btn";
    editBtn.textContent = "✎";
    editBtn.title = "Edit command in input bar";
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (blk.command) this.callbacks.onEditCommand(blk.command);
    });

    const rerunBtn = document.createElement("button");
    rerunBtn.type = "button";
    rerunBtn.className = "warp-act-btn";
    rerunBtn.textContent = "↻";
    rerunBtn.title = "Run command again";
    rerunBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (blk.command) this.callbacks.onRerunCommand(blk.command);
    });

    const collapseBtn = document.createElement("button");
    collapseBtn.type = "button";
    collapseBtn.className = "warp-act-btn warp-collapse-btn";
    collapseBtn.textContent = "▾";
    collapseBtn.title = "Collapse / expand output";

    actions.appendChild(copyBtn);
    actions.appendChild(editBtn);
    actions.appendChild(rerunBtn);
    actions.appendChild(collapseBtn);

    rightMeta.appendChild(durationEl);
    rightMeta.appendChild(runningActionsEl);
    rightMeta.appendChild(actions);

    header.appendChild(statusEl);
    header.appendChild(cmdRow);
    header.appendChild(rightMeta);

    // Content Reshape sub-bar (shown when reshaped formats are available or output is present)
    const reshapeBar = document.createElement("div");
    reshapeBar.className = "warp-reshape-bar hidden";

    const reshapeBadge = document.createElement("span");
    reshapeBadge.className = "warp-reshape-badge";

    const reshapeTabs = document.createElement("div");
    reshapeTabs.className = "warp-reshape-tabs";

    const wrapBtn = document.createElement("button");
    wrapBtn.type = "button";
    wrapBtn.className = "rs-tab-btn";
    wrapBtn.textContent = "Wrap";
    wrapBtn.title = "Toggle line wrapping in raw view";

    reshapeBar.appendChild(reshapeBadge);
    reshapeBar.appendChild(reshapeTabs);
    reshapeBar.appendChild(wrapBtn);

    const bodyHost = document.createElement("div");
    bodyHost.className = "warp-block-body-host hidden";

    const truncEl = document.createElement("div");
    truncEl.className = "warp-block-trunc hidden";
    truncEl.textContent = "Earlier output trimmed (showing latest 512 KiB) — switch to Line Mode for full buffer";

    card.appendChild(header);
    card.appendChild(reshapeBar);
    card.appendChild(bodyHost);
    card.appendChild(truncEl);
    wrapper.appendChild(card);

    const refs: BlockDomRefs = {
      wrapper,
      card,
      statusEl,
      durationEl,
      runningActionsEl,
      collapseBtn,
      reshapeBar,
      reshapeBadge,
      reshapeTabs,
      wrapBtn,
      bodyHost,
      truncEl,
    };

    const toggleCollapse = () => {
      st.collapsed = !st.collapsed;
      this.applyCollapseState(refs, st);
    };
    collapseBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleCollapse();
    });
    header.addEventListener("dblclick", toggleCollapse);

    wrapBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      st.wrap = !st.wrap;
      const cur = this.blocks.get(blk.id);
      if (cur) this.renderBlockBody(cur, refs, st);
    });

    this.updateBlockHeaderStatus(blk, refs);
    return refs;
  }

  private applyCollapseState(refs: BlockDomRefs, st: BlockUiState): void {
    refs.card.classList.toggle("is-collapsed", st.collapsed);
    refs.collapseBtn.textContent = st.collapsed ? "▸" : "▾";
  }

  private updateBlockHeaderStatus(blk: WarpBlock, refs: BlockDomRefs): void {
    refs.card.classList.remove("running", "ok", "err");
    if (blk.exit_code === undefined || blk.exit_code === null) {
      refs.card.classList.add("running");
      refs.statusEl.className = "warp-status running";
      refs.statusEl.textContent = "●";
      refs.durationEl.textContent = formatDuration(blk.started_at_ms);
      refs.runningActionsEl.classList.remove("hidden");
    } else if (blk.exit_code === 0) {
      refs.card.classList.add("ok");
      refs.statusEl.className = "warp-status ok";
      refs.statusEl.textContent = "✓";
      refs.durationEl.textContent = formatDuration(blk.started_at_ms, blk.finished_at_ms);
      refs.runningActionsEl.classList.add("hidden");
    } else {
      refs.card.classList.add("err");
      refs.statusEl.className = "warp-status err";
      refs.statusEl.textContent = `✕ ${blk.exit_code}`;
      refs.durationEl.textContent = formatDuration(blk.started_at_ms, blk.finished_at_ms);
      refs.runningActionsEl.classList.add("hidden");
    }
  }

  private renderBlockBody(blk: WarpBlock, refs: BlockDomRefs, st: BlockUiState): void {
    if (!blk.output) {
      refs.bodyHost.classList.add("hidden");
      refs.reshapeBar.classList.add("hidden");
      refs.truncEl.classList.add("hidden");
      return;
    }

    refs.bodyHost.classList.remove("hidden");
    const isFinished = blk.exit_code !== undefined && blk.exit_code !== null;
    let analysis: ReshapeAnalysis;
    if (isFinished) {
      if (st.analysis) {
        analysis = st.analysis;
      } else if (blk.output.length >= 4096) {
        // Render raw immediately without stalling main thread; upgrade asynchronously from Web Worker
        analysis = { detectedKind: "raw", availableKinds: ["raw"], badge: "", plain: "" };
        const blockId = blk.id;
        void analyzeContentAsync(blk.output, blk.command).then((res) => {
          const curBlk = this.blocks.get(blockId);
          const curRefs = this.domRefs.get(blockId);
          const curSt = this.uiStates.get(blockId);
          if (curBlk && curRefs && curSt && !curSt.analysis) {
            curSt.analysis = res;
            if (res.availableKinds.length > 1) {
              this.renderBlockBody(curBlk, curRefs, curSt);
            }
          }
        });
      } else {
        analysis = st.analysis = analyzeContent(blk.output, blk.command);
      }
    } else {
      analysis = { detectedKind: "raw", availableKinds: ["raw"], badge: "", plain: "" };
    }

    const effectiveKind: ReshapeKind =
      st.chosenKind ?? (this.autoReshape ? analysis.detectedKind : "raw");

    // Show reshape bar whenever a structured format is detected
    const hasStructured = analysis.availableKinds.length > 1;
    refs.reshapeBar.classList.toggle("hidden", !hasStructured);

    if (hasStructured) {
      refs.reshapeBadge.textContent = `✦ ${analysis.badge}`;
      refs.reshapeTabs.replaceChildren();
      for (const kind of analysis.availableKinds) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `rs-tab-btn${kind === effectiveKind ? " active" : ""}`;
        btn.textContent = reshapeKindLabel(kind);
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          st.chosenKind = kind;
          this.renderBlockBody(blk, refs, st);
        });
        refs.reshapeTabs.appendChild(btn);
      }
      refs.wrapBtn.classList.toggle("hidden", effectiveKind !== "raw");
      refs.wrapBtn.classList.toggle("active", st.wrap);
    }

    const rendered = renderReshapedContent(blk.output, analysis, effectiveKind, {
      wrap: st.wrap,
      onCopyFeedback: (label) => this.callbacks.onCopySuccess(label),
    });

    refs.bodyHost.replaceChildren(rendered);
    refs.truncEl.classList.toggle("hidden", !blk.truncated);
  }
}
