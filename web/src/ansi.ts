// Lightweight, fast ANSI SGR + carriage-return + hyperlink renderer.
// Produces crisp native DOM nodes with CSS-variable theme colors so text
// reflows naturally at any mobile or desktop viewport width.

interface AnsiStyle {
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  inverse: boolean;
  link: string | null;
}

function defaultStyle(): AnsiStyle {
  return {
    fg: null,
    bg: null,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    strike: false,
    inverse: false,
    link: null,
  };
}

function ansi256ToCss(n: number): string {
  if (n < 0 || n > 255) return "";
  if (n < 16) return `var(--ansi-${n})`;
  if (n < 232) {
    const idx = n - 16;
    const r = Math.floor(idx / 36);
    const g = Math.floor((idx % 36) / 6);
    const b = idx % 6;
    const toByte = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${toByte(r)},${toByte(g)},${toByte(b)})`;
  }
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray},${gray},${gray})`;
}

function applySgr(style: AnsiStyle, params: number[]): void {
  if (params.length === 0) {
    const link = style.link;
    Object.assign(style, defaultStyle());
    style.link = link;
    return;
  }
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p === 0) {
      const link = style.link;
      Object.assign(style, defaultStyle());
      style.link = link;
    } else if (p === 1) {
      style.bold = true;
    } else if (p === 2) {
      style.dim = true;
    } else if (p === 3) {
      style.italic = true;
    } else if (p === 4) {
      style.underline = true;
    } else if (p === 7) {
      style.inverse = true;
    } else if (p === 9) {
      style.strike = true;
    } else if (p === 22) {
      style.bold = false;
      style.dim = false;
    } else if (p === 23) {
      style.italic = false;
    } else if (p === 24) {
      style.underline = false;
    } else if (p === 27) {
      style.inverse = false;
    } else if (p === 29) {
      style.strike = false;
    } else if (p >= 30 && p <= 37) {
      style.fg = `var(--ansi-${p - 30})`;
    } else if (p === 39) {
      style.fg = null;
    } else if (p >= 40 && p <= 47) {
      style.bg = `var(--ansi-${p - 40})`;
    } else if (p === 49) {
      style.bg = null;
    } else if (p >= 90 && p <= 97) {
      style.fg = `var(--ansi-${p - 90 + 8})`;
    } else if (p >= 100 && p <= 107) {
      style.bg = `var(--ansi-${p - 100 + 8})`;
    } else if (p === 38 || p === 48) {
      const isFg = p === 38;
      const mode = params[i + 1];
      if (mode === 5 && i + 2 < params.length) {
        const c = ansi256ToCss(params[i + 2]);
        if (isFg) style.fg = c;
        else style.bg = c;
        i += 2;
      } else if (mode === 2 && i + 4 < params.length) {
        const c = `rgb(${params[i + 2]},${params[i + 3]},${params[i + 4]})`;
        if (isFg) style.fg = c;
        else style.bg = c;
        i += 4;
      }
    }
  }
}

function isPlainStyle(s: AnsiStyle): boolean {
  return (
    !s.fg &&
    !s.bg &&
    !s.bold &&
    !s.dim &&
    !s.italic &&
    !s.underline &&
    !s.strike &&
    !s.inverse &&
    !s.link
  );
}

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\/[^\s"'<>]+$/i.test(url);
}

function applyBackspaces(line: string): string {
  if (!line.includes("\x08")) return line;
  const out: string[] = [];
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\x08") {
      if (out.length > 0) out.pop();
    } else {
      out.push(ch);
    }
  }
  return out.join("");
}

/**
 * Normalizes carriage returns (`\r` without `\n`, used by spinners/progress bars),
 * CSI erase-line sequences (`\x1b[2K`, `\x1b[0K`, `\x1b[K`), and backspaces (`\b`).
 */
export function normalizeTerminalLines(raw: string): string {
  // Strip synchronized output markers (?2026h/l) and collapse `\r\n` to `\n`.
  const unified = raw
    .replace(/\x1b\[\?2026[hl]/g, "")
    .replace(/\r\n/g, "\n");
  const rawLines = unified.split("\n");
  const resolved: string[] = [];
  for (let line of rawLines) {
    // Handle CSI 2K (erase entire line): only replace with the trailing
    // segment if it actually contains visible text (avoids wiping real output
    // when cursor-movement sequences were stripped).
    if (line.includes("\x1b[2K")) {
      const idx = line.lastIndexOf("\x1b[2K");
      const after = line.slice(idx + 4);
      const afterVisible = after.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim();
      if (afterVisible.length > 0) {
        line = after;
      } else {
        line = line.replace(/\x1b\[2K/g, "");
      }
    }
    if (line.includes("\x1b[0K") || line.includes("\x1b[K")) {
      line = line.replace(/\x1b\[0?K/g, "");
    }
    if (line.includes("\r")) {
      // Keep the last non-empty overwrite segment on `\r` (progress bar behavior).
      const parts = line.split("\r");
      let chosen = "";
      for (let i = parts.length - 1; i >= 0; i--) {
        const stripped = parts[i].replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
        if (stripped.length > 0) {
          chosen = parts[i];
          break;
        }
      }
      line = chosen;
    }
    line = applyBackspaces(line);
    resolved.push(line);
  }
  // Trim a single trailing empty line if the output ended with \n
  if (resolved.length > 1 && resolved[resolved.length - 1] === "") {
    resolved.pop();
  }
  return resolved.join("\n");
}

const URL_RE = /https?:\/\/[^\s<>"'`)\]}]+/g;

function appendTextWithLinks(
  parent: DocumentFragment | HTMLElement,
  slice: string,
  allowAutoLink: boolean
): void {
  if (!allowAutoLink || (!slice.includes("http://") && !slice.includes("https://"))) {
    parent.appendChild(document.createTextNode(slice));
    return;
  }
  URL_RE.lastIndex = 0;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(slice)) !== null) {
    let url = match[0];
    // Trim trailing punctuation like .,;:!?
    while (url.length > 8 && /[.,;:!?]$/.test(url)) {
      url = url.slice(0, -1);
    }
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(slice.slice(lastIdx, match.index)));
    }
    const a = document.createElement("a");
    a.className = "ansi-link";
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = url;
    parent.appendChild(a);
    lastIdx = match.index + url.length;
    URL_RE.lastIndex = lastIdx;
  }
  if (lastIdx < slice.length) {
    parent.appendChild(document.createTextNode(slice.slice(lastIdx)));
  }
}

/** Renders an ANSI-encoded output string into a styled DocumentFragment. */
export function renderAnsiToFragment(raw: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const text = normalizeTerminalLines(raw);
  const style = defaultStyle();

  let i = 0;
  let chunkStart = 0;

  const flushChunk = (end: number) => {
    if (end <= chunkStart) return;
    const slice = text.slice(chunkStart, end);
    if (isPlainStyle(style)) {
      appendTextWithLinks(frag, slice, true);
      return;
    }

    const el = style.link ? document.createElement("a") : document.createElement("span");
    if (style.link && el instanceof HTMLAnchorElement) {
      el.className = "ansi-link";
      el.href = style.link;
      el.target = "_blank";
      el.rel = "noopener noreferrer";
      el.textContent = slice;
    } else {
      appendTextWithLinks(el, slice, true);
    }

    const fg = style.inverse ? (style.bg || "var(--term-bg)") : style.fg;
    const bg = style.inverse ? (style.fg || "var(--term-fg)") : style.bg;
    if (fg) el.style.color = fg;
    if (bg) el.style.backgroundColor = bg;
    if (style.bold) el.style.fontWeight = "600";
    if (style.dim) el.style.opacity = "0.65";
    if (style.italic) el.style.fontStyle = "italic";
    if (style.underline && style.strike) {
      el.style.textDecoration = "underline line-through";
    } else if (style.underline) {
      el.style.textDecoration = "underline";
    } else if (style.strike) {
      el.style.textDecoration = "line-through";
    }
    frag.appendChild(el);
  };

  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x1b) {
      flushChunk(i);
      const next = text.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI: ESC [ ... finalByte (0x40..0x7E)
        let j = i + 2;
        while (j < text.length) {
          const c = text.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) break;
          j++;
        }
        if (j < text.length) {
          const finalCh = text[j];
          if (finalCh === "m") {
            const body = text.slice(i + 2, j);
            const params = body === "" ? [0] : body.split(";").map((x) => parseInt(x, 10) || 0);
            applySgr(style, params);
          }
          i = j + 1;
          chunkStart = i;
          continue;
        }
      } else if (next === 0x5d) {
        // OSC: ESC ] ... (BEL or ST)
        let j = i + 2;
        let payloadEnd = j;
        while (j < text.length) {
          if (text.charCodeAt(j) === 0x07) {
            payloadEnd = j;
            j += 1;
            break;
          }
          if (text.charCodeAt(j) === 0x1b && text.charCodeAt(j + 1) === 0x5c) {
            payloadEnd = j;
            j += 2;
            break;
          }
          j++;
          payloadEnd = j;
        }
        const oscPayload = text.slice(i + 2, payloadEnd);
        // OSC 8;params;URI
        if (oscPayload.startsWith("8;")) {
          const secondSemi = oscPayload.indexOf(";", 2);
          if (secondSemi !== -1) {
            const uri = oscPayload.slice(secondSemi + 1).trim();
            style.link = uri && isSafeHttpUrl(uri) ? uri : null;
          }
        }
        i = j;
        chunkStart = i;
        continue;
      } else if (next === 0x50) {
        // DCS: ESC P ... ST
        let j = i + 2;
        while (j < text.length) {
          if (text.charCodeAt(j) === 0x1b && text.charCodeAt(j + 1) === 0x5c) {
            j += 2;
            break;
          }
          j++;
        }
        i = j;
        chunkStart = i;
        continue;
      }
      // Single-char ESC sequence (e.g. ESC =, ESC >, ESC ( B)
      i += next === 0x28 || next === 0x29 ? 3 : 2;
      chunkStart = i;
      continue;
    }
    i++;
  }
  flushChunk(text.length);
  return frag;
}

/** Strips ANSI escape codes for clean plain-text clipboard copy and Content Reshape parsing. */
export function stripAnsi(raw: string): string {
  const normalized = normalizeTerminalLines(raw);
  return normalized
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1bP[\s\S]*?\x1b\\/g, "")
    .replace(/\x1b[()#][0-9A-Za-z]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "");
}
