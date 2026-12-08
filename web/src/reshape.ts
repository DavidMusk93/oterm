// oterm Content Reshape Engine
// Zero-dependency, deterministic, XSS-safe structural transformation of terminal output.
// Auto-detects JSON/NDJSON, CLI Tables (ls/ps/df/docker/kubectl/CSV/box/pipe),
// Unified Diffs, Structured Logs, Markdown, and Key-Value diagnostics, and reshapes
// them into responsive, interactive mobile + desktop views.

import { renderAnsiToFragment, stripAnsi } from "./ansi";
import { copyTextToClipboard } from "./clipboard";

export type ReshapeKind = "json" | "table" | "diff" | "logs" | "markdown" | "kv" | "raw";

export interface ReshapeAnalysis {
  detectedKind: ReshapeKind;
  availableKinds: ReshapeKind[];
  badge: string;
  plain: string;
  // Cached parsed payloads so switching views is instant
  jsonData?: { value: unknown; isNdjson: boolean };
  tableData?: ParsedTable;
  diffData?: ParsedDiff;
  logData?: ParsedLogLine[];
  kvData?: ParsedKvPair[];
}

export interface ReshapeRenderOptions {
  wrap: boolean;
  onCopyFeedback?: (label: string) => void;
}

export interface ParsedTable {
  headers: string[];
  rows: string[][];
  caption?: string;
}

interface ParsedDiffFile {
  name: string;
  added: number;
  removed: number;
  lines: Array<{ kind: "meta" | "hunk" | "add" | "del" | "ctx"; text: string }>;
}

interface ParsedDiff {
  files: ParsedDiffFile[];
  totalAdded: number;
  totalRemoved: number;
}

type LogLevel = "error" | "warn" | "info" | "debug" | "other";

interface ParsedLogLine {
  timestamp: string;
  level: LogLevel;
  levelLabel: string;
  message: string;
  raw: string;
}

interface ParsedKvPair {
  key: string;
  value: string;
}

const MAX_RESHAPE_BYTES = 180 * 1024;
const MAX_TABLE_RENDER_ROWS = 400;
const MAX_LOG_RENDER_LINES = 500;

export function reshapeKindLabel(kind: ReshapeKind): string {
  switch (kind) {
    case "json":
      return "JSON";
    case "table":
      return "Table";
    case "diff":
      return "Diff";
    case "logs":
      return "Logs";
    case "markdown":
      return "Markdown";
    case "kv":
      return "KV";
    case "raw":
      return "Raw";
  }
}

// ============================================================================
// Detection & Parsing
// ============================================================================

export function analyzeContent(raw: string, command = ""): ReshapeAnalysis {
  const plain = stripAnsi(raw);
  const trimmed = plain.trim();

  if (!trimmed || trimmed.length > MAX_RESHAPE_BYTES) {
    return { detectedKind: "raw", availableKinds: ["raw"], badge: "", plain };
  }

  const cmd = command.trim().toLowerCase();

  // 1. Unified Diff
  const diffData = parseUnifiedDiff(plain);
  if (diffData) {
    const filesCount = diffData.files.length;
    const badge = `Diff · +${diffData.totalAdded} −${diffData.totalRemoved}${filesCount > 1 ? ` · ${filesCount} files` : ""}`;
    return {
      detectedKind: "diff",
      availableKinds: ["diff", "raw"],
      badge,
      plain,
      diffData,
    };
  }

  // 2. JSON or NDJSON
  const jsonData = parseJsonOrNdjson(trimmed);
  if (jsonData) {
    const tableFromJson = jsonToTable(jsonData.value);
    const available: ReshapeKind[] = tableFromJson ? ["json", "table", "raw"] : ["json", "raw"];
    let badge = "JSON";
    if (jsonData.isNdjson && Array.isArray(jsonData.value)) {
      badge = `NDJSON · ${jsonData.value.length} items`;
    } else if (Array.isArray(jsonData.value)) {
      badge = `JSON · ${jsonData.value.length} items`;
    } else if (jsonData.value && typeof jsonData.value === "object") {
      badge = `JSON · ${Object.keys(jsonData.value as Record<string, unknown>).length} keys`;
    }
    // If NDJSON or uniform array of objects, JSON is default, Table is 1-click away
    return {
      detectedKind: "json",
      availableKinds: available,
      badge,
      plain,
      jsonData,
      tableData: tableFromJson ?? undefined,
    };
  }

  // 3. Markdown (prioritize if command looks like markdown/docs or strong markdown signals)
  const isMd = detectMarkdown(trimmed, cmd);
  // 4. Table (ls -l, pipe/box table, whitespace CLI table, CSV/TSV)
  const tableData = parseCliTable(plain, cmd);
  if (tableData && !isMd) {
    return {
      detectedKind: "table",
      availableKinds: ["table", "raw"],
      badge: `Table · ${tableData.rows.length}×${tableData.headers.length}`,
      plain,
      tableData,
    };
  }

  if (isMd) {
    const available: ReshapeKind[] = tableData ? ["markdown", "table", "raw"] : ["markdown", "raw"];
    return {
      detectedKind: "markdown",
      availableKinds: available,
      badge: "Markdown",
      plain,
      tableData: tableData ?? undefined,
    };
  }

  // 5. Structured Logs
  const logData = parseStructuredLogs(plain, cmd);
  if (logData) {
    const errCount = logData.filter((l) => l.level === "error").length;
    const warnCount = logData.filter((l) => l.level === "warn").length;
    const parts = [`Logs · ${logData.length}`];
    if (errCount > 0) parts.push(`${errCount} err`);
    else if (warnCount > 0) parts.push(`${warnCount} warn`);
    return {
      detectedKind: "logs",
      availableKinds: ["logs", "raw"],
      badge: parts.join(" · "),
      plain,
      logData,
    };
  }

  // 6. Key-Value / HTTP headers / systemctl / env
  const kvData = parseKeyValue(plain, cmd);
  if (kvData) {
    return {
      detectedKind: "kv",
      availableKinds: ["kv", "raw"],
      badge: `KV · ${kvData.length} fields`,
      plain,
      kvData,
    };
  }

  return {
    detectedKind: "raw",
    availableKinds: ["raw"],
    badge: "",
    plain,
  };
}

// --- JSON / NDJSON Parser ---

function parseJsonOrNdjson(trimmed: string): { value: unknown; isNdjson: boolean } | null {
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === "{" && last === "}") || (first === "[" && last === "]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        return { value: parsed, isNdjson: false };
      }
    } catch {
      // fall through to NDJSON check
    }
  }

  // Try NDJSON: >= 2 non-empty lines, all valid JSON objects/arrays
  if (first === "{" || first === "[") {
    const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2 && lines.length <= 2000) {
      const items: unknown[] = [];
      let allJson = true;
      for (const line of lines) {
        if ((line[0] !== "{" || line[line.length - 1] !== "}") && (line[0] !== "[" || line[line.length - 1] !== "]")) {
          allJson = false;
          break;
        }
        try {
          items.push(JSON.parse(line));
        } catch {
          allJson = false;
          break;
        }
      }
      if (allJson && items.length >= 2) {
        return { value: items, isNdjson: true };
      }
    }
  }
  return null;
}

function jsonToTable(value: unknown): ParsedTable | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const objs = value.filter((v): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v));
  if (objs.length < Math.max(2, Math.floor(value.length * 0.8))) return null;

  const keyCounts = new Map<string, number>();
  for (const obj of objs.slice(0, 100)) {
    for (const k of Object.keys(obj)) {
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
    }
  }
  const headers = Array.from(keyCounts.keys()).slice(0, 16);
  if (headers.length < 2) return null;

  const rows = objs.map((obj) =>
    headers.map((h) => {
      const v = obj[h];
      if (v === undefined || v === null) return "";
      if (typeof v === "object") return JSON.stringify(v);
      return String(v);
    })
  );
  return { headers, rows };
}

// --- Unified Diff Parser ---

function parseUnifiedDiff(plain: string): ParsedDiff | null {
  const lines = plain.split("\n");
  if (lines.length < 4) return null;

  let hasDiffHeader = false;
  let hasHunk = false;
  let firstDiffLineIdx = -1;
  let proseBeforeDiff = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      hasDiffHeader = true;
      if (firstDiffLineIdx === -1) firstDiffLineIdx = i;
    } else if (firstDiffLineIdx === -1) {
      const trimmed = line.trim();
      // Ignore standard git show/format-patch headers before the first diff
      if (
        trimmed.length > 0 &&
        !/^(commit [0-9a-f]{7,}|Author:|Date:|Merge:|index |new file|deleted file)/.test(trimmed)
      ) {
        proseBeforeDiff += 1;
      }
    }
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
      hasHunk = true;
    }
  }
  // Never steal mixed prose + diff outputs (e.g. Agent CLI explanations containing
  // an inline diff), which would otherwise silently drop all preceding prose.
  if (!hasHunk || !hasDiffHeader || proseBeforeDiff > 3) return null;

  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let totalAdded = 0;
  let totalRemoved = 0;

  const ensureFile = (name: string) => {
    if (!current) {
      current = { name, added: 0, removed: 0, lines: [] };
      files.push(current);
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const name = m ? m[2] : line.slice(11);
      current = { name, added: 0, removed: 0, lines: [] };
      files.push(current);
      continue;
    }
    if (line.startsWith("--- ")) {
      if (!current) {
        const name = line.slice(4).replace(/^a\//, "").trim();
        current = { name, added: 0, removed: 0, lines: [] };
        files.push(current);
      }
      current.lines.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).replace(/^b\//, "").trim();
      if (!current) {
        current = { name, added: 0, removed: 0, lines: [] };
        files.push(current);
      } else if (name && name !== "/dev/null") {
        current.name = name;
      }
      current.lines.push({ kind: "meta", text: line });
      continue;
    }
    if (/^@@ /.test(line)) {
      ensureFile("diff");
      current!.lines.push({ kind: "hunk", text: line });
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      ensureFile("diff");
      current!.added += 1;
      totalAdded += 1;
      current!.lines.push({ kind: "add", text: line });
      continue;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      ensureFile("diff");
      current!.removed += 1;
      totalRemoved += 1;
      current!.lines.push({ kind: "del", text: line });
      continue;
    }
    if (
      line.startsWith("index ") ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("rename ") ||
      line.startsWith("Binary files")
    ) {
      ensureFile("diff");
      current!.lines.push({ kind: "meta", text: line });
      continue;
    }
    if (current) {
      current.lines.push({ kind: "ctx", text: line });
    }
  }

  return files.length > 0 ? { files, totalAdded, totalRemoved } : null;
}

// --- CLI Table Parser ---

function parseCliTable(plain: string, cmd: string): ParsedTable | null {
  const lines = plain.split("\n").map((l) => l.replace(/\s+$/, ""));
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length < 2) return null;

  // 1. `ls -l` / `ll` output
  const lsTable = parseLsLong(nonEmpty);
  if (lsTable) return lsTable;

  // 2. Pipe / Markdown / Box-drawing table
  const pipeTable = parsePipeOrBoxTable(nonEmpty);
  if (pipeTable) return pipeTable;

  // 3. TSV / CSV
  const delimTable = parseDelimitedTable(nonEmpty);
  if (delimTable) return delimTable;

  // 4. Whitespace-aligned CLI table (ps, df, free, docker, kubectl, ss, netstat, pip, etc.)
  const wsTable = parseWhitespaceTable(nonEmpty, cmd);
  if (wsTable) return wsTable;

  return null;
}

const LS_LINE_RE = /^([\-dlcbps][rwxstST\-]{9}[@+.]?)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+([A-Z][a-z]{2}\s+\d+\s+[\d:]+|\d{4}-\d{2}-\d{2}\s+[\d:]+)\s+(.+)$/;

function parseLsLong(lines: string[]): ParsedTable | null {
  let start = 0;
  let caption: string | undefined;
  if (/^total\s+\S+/i.test(lines[0].trim())) {
    caption = lines[0].trim();
    start = 1;
  }
  const body = lines.slice(start);
  if (body.length < 2) return null;

  const rows: string[][] = [];
  for (const line of body) {
    const m = line.match(LS_LINE_RE);
    if (!m) return null;
    rows.push([m[7], m[5], m[6], `${m[3]}:${m[4]}`, m[1]]);
  }
  return {
    headers: ["Name", "Size", "Modified", "Owner", "Mode"],
    rows,
    caption,
  };
}

function parsePipeOrBoxTable(lines: string[]): ParsedTable | null {
  // Filter out pure border lines like +---+---+ or ┌───┬───┐ or |---|---|
  const isBorder = (l: string) => /^[\s|+\-=┌┬┐├┼┤└┴┘─━═╔╦╗╠╬╣╚╩╝:]+$/.test(l);
  const contentLines = lines.filter((l) => !isBorder(l));
  if (contentLines.length < 2) return null;

  const sepChar = contentLines[0].includes("│") ? "│" : contentLines[0].includes("|") ? "|" : null;
  if (!sepChar) return null;

  const splitRow = (l: string): string[] => {
    let s = l.trim();
    if (s.startsWith(sepChar)) s = s.slice(1);
    if (s.endsWith(sepChar)) s = s.slice(0, -1);
    return s.split(sepChar).map((c) => c.trim());
  };

  const first = splitRow(contentLines[0]);
  if (first.length < 2) return null;

  const rows: string[][] = [];
  for (let i = 1; i < contentLines.length; i++) {
    if (!contentLines[i].includes(sepChar)) return null;
    const cols = splitRow(contentLines[i]);
    if (cols.length !== first.length) return null;
    rows.push(cols);
  }
  if (rows.length < 1) return null;
  return { headers: first, rows };
}

function parseDelimitedTable(lines: string[]): ParsedTable | null {
  if (lines.length < 3 || lines.length > 1000) return null;
  for (const delim of ["\t", ","] as const) {
    const first = lines[0].split(delim);
    if (first.length < 3 || first.length > 20) continue;
    // Reject prose sentences with commas
    if (delim === "," && first.some((c) => c.trim().length > 40 || c.trim().split(/\s+/).length > 4)) {
      continue;
    }
    let consistent = 0;
    const rows: string[][] = [];
    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].split(delim);
      if (parts.length === first.length) {
        consistent++;
        rows.push(parts.map((p) => p.trim()));
      }
    }
    if (consistent >= Math.max(2, Math.floor((lines.length - 1) * 0.9))) {
      return {
        headers: first.map((h) => h.trim()),
        rows,
      };
    }
  }
  return null;
}

function parseWhitespaceTable(lines: string[], cmd: string): ParsedTable | null {
  if (lines.length < 2) return null;
  const headerLine = lines[0];

  // Strategy A: Header columns separated by 2+ spaces (e.g. docker ps, kubectl get, df -h, pip list)
  const colStarts: number[] = [];
  const headerNames: string[] = [];
  const reMulti = /\S+(?:\s\S+)*/g;
  let m: RegExpExecArray | null;
  while ((m = reMulti.exec(headerLine)) !== null) {
    colStarts.push(m.index);
    headerNames.push(m[0].trim());
  }

  const knownTableCmd = /^(ps|df|free|docker|podman|kubectl|k\s|ss|netstat|lsof|lsblk|mount|top|ip\s|nmcli|systemctl\s+list|pip\s+list|npm\s+ls|cargo\s+tree|git\s+status)/i.test(cmd);

  if (headerNames.length >= 2 && headerNames.length <= 16) {
    // Check if header looks like a table header (mostly uppercase or short tokens, not a prose sentence)
    const looksLikeHeader =
      knownTableCmd ||
      headerNames.every((h) => h.length <= 24) &&
      (headerNames.filter((h) => /^[A-Z0-9_%#/\-.\s]+$/.test(h)).length >= Math.ceil(headerNames.length * 0.5) ||
        /\s{2,}/.test(headerLine));

    if (looksLikeHeader) {
      // Slice rows using header column boundaries when aligned, otherwise split on 2+ spaces or whitespace
      const rowsByGap: string[][] = [];
      let gapMatched = 0;
      for (let i = 1; i < lines.length; i++) {
        const parts = lines[i].trim().split(/\s{2,}/);
        if (parts.length === headerNames.length) {
          gapMatched++;
          rowsByGap.push(parts);
        } else if (parts.length > headerNames.length) {
          gapMatched++;
          rowsByGap.push([
            ...parts.slice(0, headerNames.length - 1),
            parts.slice(headerNames.length - 1).join("  "),
          ]);
        }
      }
      if (gapMatched >= Math.max(1, Math.floor((lines.length - 1) * 0.75))) {
        return { headers: headerNames, rows: rowsByGap };
      }

      // Fallback: single-space split for commands like `ps aux`, `df -h`, `free -h`
      const headerTokens = headerLine.trim().split(/\s+/);
      if (headerTokens.length >= 3 && headerTokens.length <= 14) {
        const rowsSingle: string[][] = [];
        let matched = 0;
        for (let i = 1; i < lines.length; i++) {
          const tokens = lines[i].trim().split(/\s+/);
          if (tokens.length >= headerTokens.length) {
            matched++;
            rowsSingle.push([
              ...tokens.slice(0, headerTokens.length - 1),
              tokens.slice(headerTokens.length - 1).join(" "),
            ]);
          }
        }
        if (matched >= Math.max(1, Math.floor((lines.length - 1) * 0.8))) {
          return { headers: headerTokens, rows: rowsSingle };
        }
      }
    }
  }

  return null;
}

// --- Markdown Detector ---

function detectMarkdown(trimmed: string, cmd: string): boolean {
  if (/\.(md|markdown)\b/i.test(cmd)) return true;
  const lines = trimmed.split("\n");
  if (lines.length < 3) return false;

  let score = 0;
  let headingCount = 0;
  let fenceCount = 0;
  let listCount = 0;
  let boldOrLink = 0;

  for (const line of lines) {
    if (/^#{1,6}\s+\S/.test(line)) headingCount++;
    if (/^```/.test(line.trim())) fenceCount++;
    if (/^\s*[-*+]\s+\S/.test(line) || /^\s*\d+\.\s+\S/.test(line)) listCount++;
    if (/\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)]+\)|`[^`]+`/.test(line)) boldOrLink++;
  }

  if (headingCount >= 1) score += 2;
  if (headingCount >= 2) score += 2;
  if (fenceCount >= 2) score += 3;
  if (listCount >= 3) score += 2;
  if (boldOrLink >= 2) score += 2;

  return score >= 4;
}

// --- Structured Logs Parser ---

const LOG_TS_RE = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?|[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}|\[\s*\d+\.\d+\])\s+(.*)$/;
const LOG_LVL_RE = /\b(FATAL|CRIT|CRITICAL|ERROR|ERR|WARN|WARNING|INFO|DEBUG|DBG|TRACE)\b/i;

function normalizeLogLevel(raw: string): LogLevel {
  const u = raw.toUpperCase();
  if (u === "FATAL" || u === "CRIT" || u === "CRITICAL" || u === "ERROR" || u === "ERR") return "error";
  if (u === "WARN" || u === "WARNING") return "warn";
  if (u === "INFO") return "info";
  if (u === "DEBUG" || u === "DBG" || u === "TRACE") return "debug";
  return "other";
}

function parseStructuredLogs(plain: string, cmd: string): ParsedLogLine[] | null {
  const lines = plain.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length < 3) return null;

  let tsMatches = 0;
  let lvlMatches = 0;
  const parsed: ParsedLogLine[] = [];

  for (const raw of lines) {
    let ts = "";
    let rest = raw;
    const tsM = raw.match(LOG_TS_RE);
    if (tsM) {
      tsMatches++;
      ts = tsM[1];
      rest = tsM[2];
    }
    let level: LogLevel = "other";
    let levelLabel = "";
    const lvlM = rest.match(LOG_LVL_RE);
    if (lvlM) {
      lvlMatches++;
      level = normalizeLogLevel(lvlM[1]);
      levelLabel = lvlM[1].toUpperCase();
    }
    parsed.push({
      timestamp: ts,
      level,
      levelLabel,
      message: rest,
      raw,
    });
  }

  const isLogCmd = /\b(journalctl|dmesg|logs?|tail|grep)\b/i.test(cmd);
  const ratio = Math.max(tsMatches, lvlMatches) / lines.length;
  if ((tsMatches >= 3 && ratio >= 0.5) || (lvlMatches >= 3 && ratio >= 0.45) || (isLogCmd && ratio >= 0.35)) {
    return parsed;
  }
  return null;
}

// --- Key-Value Parser ---

function parseKeyValue(plain: string, cmd: string): ParsedKvPair[] | null {
  const lines = plain.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length < 3 || lines.length > 200) return null;

  const pairs: ParsedKvPair[] = [];
  let matched = 0;
  const isEnvCmd = /^(env|printenv|export)\b/i.test(cmd);

  for (const line of lines) {
    // Allow HTTP status line as first line
    if (pairs.length === 0 && /^HTTP\/[\d.]+\s+\d{3}/i.test(line.trim())) {
      pairs.push({ key: "Status", value: line.trim() });
      matched++;
      continue;
    }
    const kvColon = line.match(/^\s*([A-Za-z0-9_.\-\/ ]{1,36}):\s+(.+)$/);
    const kvEq = isEnvCmd ? line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/) : null;
    if (kvColon) {
      pairs.push({ key: kvColon[1].trim(), value: kvColon[2].trim() });
      matched++;
    } else if (kvEq) {
      pairs.push({ key: kvEq[1].trim(), value: kvEq[2].trim() });
      matched++;
    }
  }

  if (matched >= 3 && matched / lines.length >= 0.72) {
    return pairs;
  }
  return null;
}

// ============================================================================
// Renderers (100% DOM API, zero innerHTML)
// ============================================================================

export function renderReshapedContent(
  raw: string,
  analysis: ReshapeAnalysis,
  kind: ReshapeKind,
  opts: ReshapeRenderOptions
): HTMLElement {
  switch (kind) {
    case "json":
      if (analysis.jsonData) {
        return renderJsonView(analysis.jsonData.value, opts);
      }
      break;
    case "table":
      if (analysis.tableData) {
        return renderTableView(analysis.tableData, opts);
      }
      break;
    case "diff":
      if (analysis.diffData) {
        return renderDiffView(analysis.diffData);
      }
      break;
    case "logs":
      if (analysis.logData) {
        return renderLogsView(analysis.logData, opts);
      }
      break;
    case "markdown":
      return renderMarkdownView(analysis.plain, opts);
    case "kv":
      if (analysis.kvData) {
        return renderKvView(analysis.kvData, opts);
      }
      break;
  }
  return renderRawView(raw, opts);
}

function renderRawView(raw: string, opts: ReshapeRenderOptions): HTMLElement {
  const pre = document.createElement("pre");
  pre.className = `warp-block-body${opts.wrap ? "" : " no-wrap"}`;
  pre.appendChild(renderAnsiToFragment(raw));
  return pre;
}

// --- 1. Interactive JSON Tree ---

function renderJsonView(value: unknown, opts: ReshapeRenderOptions): HTMLElement {
  const root = document.createElement("div");
  root.className = "rs-json";

  const toolbar = document.createElement("div");
  toolbar.className = "rs-toolbar";

  const filterInput = document.createElement("input");
  filterInput.type = "text";
  filterInput.className = "rs-filter";
  filterInput.placeholder = "Filter keys or values...";
  filterInput.spellcheck = false;

  const btnExpand = document.createElement("button");
  btnExpand.type = "button";
  btnExpand.className = "rs-mini-btn";
  btnExpand.textContent = "Expand";

  const btnCollapse = document.createElement("button");
  btnCollapse.type = "button";
  btnCollapse.className = "rs-mini-btn";
  btnCollapse.textContent = "Collapse";

  const btnCopyJson = document.createElement("button");
  btnCopyJson.type = "button";
  btnCopyJson.className = "rs-mini-btn";
  btnCopyJson.textContent = "Copy JSON";
  btnCopyJson.addEventListener("click", () => {
    void copyTextToClipboard(JSON.stringify(value, null, 2)).then((ok) => {
      opts.onCopyFeedback?.(ok ? "Copied formatted JSON" : "Copy failed");
    });
  });

  toolbar.appendChild(filterInput);
  toolbar.appendChild(btnExpand);
  toolbar.appendChild(btnCollapse);
  toolbar.appendChild(btnCopyJson);

  const treeWrap = document.createElement("div");
  treeWrap.className = "rs-json-tree";

  const buildTree = (filter: string, forceOpen?: boolean) => {
    treeWrap.replaceChildren();
    const q = filter.trim().toLowerCase();
    const node = buildJsonNode(null, value, 0, q, forceOpen, opts);
    if (node) {
      treeWrap.appendChild(node);
    } else {
      const empty = document.createElement("div");
      empty.className = "rs-empty-filter";
      empty.textContent = `No matches for "${filter}"`;
      treeWrap.appendChild(empty);
    }
  };

  buildTree("");

  let filterTimer: number | null = null;
  filterInput.addEventListener("input", () => {
    if (filterTimer !== null) window.clearTimeout(filterTimer);
    filterTimer = window.setTimeout(() => {
      filterTimer = null;
      buildTree(filterInput.value, filterInput.value.trim().length > 0 ? true : undefined);
    }, 120);
  });

  btnExpand.addEventListener("click", () => buildTree(filterInput.value, true));
  btnCollapse.addEventListener("click", () => buildTree(filterInput.value, false));

  root.appendChild(toolbar);
  root.appendChild(treeWrap);
  return root;
}

function jsonMatchesFilter(key: string | null, val: unknown, q: string): boolean {
  if (!q) return true;
  if (key && key.toLowerCase().includes(q)) return true;
  if (val === null || typeof val !== "object") {
    return String(val).toLowerCase().includes(q);
  }
  if (Array.isArray(val)) {
    return val.some((item, idx) => jsonMatchesFilter(String(idx), item, q));
  }
  return Object.entries(val as Record<string, unknown>).some(([k, v]) => jsonMatchesFilter(k, v, q));
}

function buildJsonNode(
  key: string | null,
  val: unknown,
  depth: number,
  q: string,
  forceOpen: boolean | undefined,
  opts: ReshapeRenderOptions
): HTMLElement | null {
  if (q && !jsonMatchesFilter(key, val, q)) return null;

  if (val === null || typeof val !== "object") {
    const row = document.createElement("div");
    row.className = "rs-json-leaf";
    if (key !== null) {
      const kEl = document.createElement("span");
      kEl.className = "rs-json-key";
      kEl.textContent = key;
      row.appendChild(kEl);
      const colon = document.createElement("span");
      colon.className = "rs-json-punct";
      colon.textContent = ": ";
      row.appendChild(colon);
    }
    const vEl = document.createElement("span");
    vEl.title = "Click to copy value";
    if (val === null) {
      vEl.className = "rs-json-val is-null";
      vEl.textContent = "null";
    } else if (typeof val === "boolean") {
      vEl.className = "rs-json-val is-bool";
      vEl.textContent = String(val);
    } else if (typeof val === "number") {
      vEl.className = "rs-json-val is-num";
      vEl.textContent = String(val);
    } else {
      vEl.className = "rs-json-val is-str";
      vEl.textContent = JSON.stringify(val);
    }
    vEl.addEventListener("click", (e) => {
      e.stopPropagation();
      const rawText = typeof val === "string" ? val : String(val);
      void copyTextToClipboard(rawText).then((ok) => {
        opts.onCopyFeedback?.(ok ? "Copied value" : "Copy failed");
      });
    });
    row.appendChild(vEl);
    return row;
  }

  const isArr = Array.isArray(val);
  const entries: Array<[string, unknown]> = isArr
    ? (val as unknown[]).map((v, i) => [String(i), v])
    : Object.entries(val as Record<string, unknown>);

  const details = document.createElement("details");
  details.className = "rs-json-branch";
  details.open = forceOpen !== undefined ? forceOpen : depth < 2;

  const summary = document.createElement("summary");
  summary.className = "rs-json-summary";
  if (key !== null) {
    const kEl = document.createElement("span");
    kEl.className = "rs-json-key";
    kEl.textContent = key;
    summary.appendChild(kEl);
    const colon = document.createElement("span");
    colon.className = "rs-json-punct";
    colon.textContent = ": ";
    summary.appendChild(colon);
  }
  const meta = document.createElement("span");
  meta.className = "rs-json-meta";
  meta.textContent = isArr
    ? `[ ${entries.length} ${entries.length === 1 ? "item" : "items"} ]`
    : `{ ${entries.length} ${entries.length === 1 ? "key" : "keys"} }`;
  summary.appendChild(meta);
  details.appendChild(summary);

  const children = document.createElement("div");
  children.className = "rs-json-children";
  const limit = 250;
  let rendered = 0;
  for (const [k, v] of entries) {
    if (rendered >= limit) {
      const more = document.createElement("div");
      more.className = "rs-json-more";
      more.textContent = `… ${entries.length - rendered} more entries (use Filter or Copy JSON)`;
      children.appendChild(more);
      break;
    }
    const child = buildJsonNode(isArr ? null : k, v, depth + 1, q, forceOpen, opts);
    if (child) {
      children.appendChild(child);
      rendered++;
    }
  }
  details.appendChild(children);
  return details;
}

// --- 2. Smart Responsive Table / Cards View ---

function parseSortableNumber(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  // Percentage
  if (/^-?\d+(?:\.\d+)?%$/.test(t)) return parseFloat(t);
  // Size suffixes: 1.4G, 512M, 4.0K, 120B, 2.3GiB
  const sizeM = t.match(/^(-?\d+(?:\.\d+)?)\s*([KMGTP])i?B?$/i);
  if (sizeM) {
    const n = parseFloat(sizeM[1]);
    const mult: Record<string, number> = {
      K: 1e3,
      M: 1e6,
      G: 1e9,
      T: 1e12,
      P: 1e15,
    };
    return n * (mult[sizeM[2].toUpperCase()] || 1);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return parseFloat(t);
  return null;
}

function classifyCellBadge(val: string): "ok" | "err" | "warn" | null {
  const t = val.trim();
  if (/^(Running|Active|Up\b|OK|Healthy|Ready|PASS|PASSED|SUCCESS|LISTEN|ESTABLISHED|true)$/i.test(t)) {
    return "ok";
  }
  if (/^(Error|Failed|Exited|CrashLoopBackOff|OOMKilled|ImagePullBackOff|ErrImagePull|DOWN|FAIL|FAILED|DEAD|false)$/i.test(t)) {
    return "err";
  }
  if (/^(Pending|Warning|Warn|Starting|Degraded|Terminating|ContainerCreating|Waiting|TIME_WAIT)$/i.test(t)) {
    return "warn";
  }
  return null;
}

function renderCellContent(cell: HTMLElement, text: string): void {
  const pctM = text.trim().match(/^(\d{1,3})%$/);
  if (pctM) {
    const pct = Math.min(100, Math.max(0, parseInt(pctM[1], 10)));
    const wrap = document.createElement("span");
    wrap.className = "rs-pct-wrap";
    const bar = document.createElement("span");
    bar.className = "rs-pct-bar";
    const fill = document.createElement("span");
    fill.className = `rs-pct-fill${pct >= 90 ? " crit" : pct >= 75 ? " warn" : ""}`;
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    const lbl = document.createElement("span");
    lbl.textContent = text;
    wrap.appendChild(bar);
    wrap.appendChild(lbl);
    cell.appendChild(wrap);
    return;
  }

  const badge = classifyCellBadge(text);
  if (badge) {
    const pill = document.createElement("span");
    pill.className = `rs-status-pill is-${badge}`;
    pill.textContent = text;
    cell.appendChild(pill);
    return;
  }

  cell.textContent = text;
}

function renderTableView(table: ParsedTable, opts: ReshapeRenderOptions): HTMLElement {
  const root = document.createElement("div");
  root.className = "rs-table-root";

  let sortCol = -1;
  let sortAsc = true;
  let filterText = "";
  // Auto-choose Cards on narrow phone viewports when table has >= 4 columns
  let cardMode = window.innerWidth <= 640 && table.headers.length >= 4;

  const toolbar = document.createElement("div");
  toolbar.className = "rs-toolbar";

  const filterInput = document.createElement("input");
  filterInput.type = "text";
  filterInput.className = "rs-filter";
  filterInput.placeholder = `Filter ${table.rows.length} rows...`;
  filterInput.spellcheck = false;

  const countEl = document.createElement("span");
  countEl.className = "rs-count";

  const layoutBtn = document.createElement("button");
  layoutBtn.type = "button";
  layoutBtn.className = "rs-mini-btn";
  layoutBtn.textContent = cardMode ? "Table" : "Cards";
  layoutBtn.title = "Switch between Table and Mobile Cards layout";

  const copyCsvBtn = document.createElement("button");
  copyCsvBtn.type = "button";
  copyCsvBtn.className = "rs-mini-btn";
  copyCsvBtn.textContent = "CSV";
  copyCsvBtn.title = "Copy table as CSV";

  toolbar.appendChild(filterInput);
  toolbar.appendChild(countEl);
  toolbar.appendChild(layoutBtn);
  toolbar.appendChild(copyCsvBtn);

  const bodyHost = document.createElement("div");
  bodyHost.className = "rs-table-host";

  const getFilteredSorted = (): string[][] => {
    const q = filterText.trim().toLowerCase();
    let rows = q
      ? table.rows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)))
      : table.rows.slice();

    if (sortCol >= 0) {
      rows.sort((a, b) => {
        const av = a[sortCol] ?? "";
        const bv = b[sortCol] ?? "";
        const an = parseSortableNumber(av);
        const bn = parseSortableNumber(bv);
        let cmp = 0;
        if (an !== null && bn !== null) {
          cmp = an - bn;
        } else {
          cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" });
        }
        return sortAsc ? cmp : -cmp;
      });
    }
    return rows;
  };

  const renderBody = () => {
    bodyHost.replaceChildren();
    const rows = getFilteredSorted();
    countEl.textContent =
      rows.length === table.rows.length
        ? `${rows.length} rows`
        : `${rows.length}/${table.rows.length}`;
    layoutBtn.textContent = cardMode ? "Table" : "Cards";

    if (rows.length === 0) {
      const empty = document.createElement("div");
      empty.className = "rs-empty-filter";
      empty.textContent = "No matching rows";
      bodyHost.appendChild(empty);
      return;
    }

    const capped = rows.slice(0, MAX_TABLE_RENDER_ROWS);

    if (cardMode) {
      const grid = document.createElement("div");
      grid.className = "rs-cards-list";
      for (const row of capped) {
        const card = document.createElement("div");
        card.className = "rs-row-card";
        // First column as card title
        const titleRow = document.createElement("div");
        titleRow.className = "rs-row-card-title";
        renderCellContent(titleRow, row[0] ?? "");
        card.appendChild(titleRow);

        const kvGrid = document.createElement("div");
        kvGrid.className = "rs-row-card-grid";
        for (let c = 1; c < table.headers.length; c++) {
          const val = row[c] ?? "";
          if (!val) continue;
          const item = document.createElement("div");
          item.className = "rs-row-card-field";
          const k = document.createElement("span");
          k.className = "rs-row-card-key";
          k.textContent = table.headers[c];
          const v = document.createElement("span");
          v.className = "rs-row-card-val";
          renderCellContent(v, val);
          item.appendChild(k);
          item.appendChild(v);
          kvGrid.appendChild(item);
        }
        card.appendChild(kvGrid);
        grid.appendChild(card);
      }
      bodyHost.appendChild(grid);
    } else {
      const scroll = document.createElement("div");
      scroll.className = "rs-table-scroll";
      const tbl = document.createElement("table");
      tbl.className = "rs-table";

      // Detect numeric columns for right alignment
      const numericCol = table.headers.map((_, c) => {
        const sample = capped.slice(0, 12).map((r) => r[c] ?? "").filter(Boolean);
        return sample.length > 0 && sample.every((v) => parseSortableNumber(v) !== null);
      });

      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      table.headers.forEach((h, idx) => {
        const th = document.createElement("th");
        th.className = numericCol[idx] ? "is-num" : "";
        if (sortCol === idx) {
          th.classList.add(sortAsc ? "sort-asc" : "sort-desc");
        }
        th.textContent = h + (sortCol === idx ? (sortAsc ? " ↑" : " ↓") : "");
        th.title = "Click to sort";
        th.addEventListener("click", () => {
          if (sortCol === idx) {
            sortAsc = !sortAsc;
          } else {
            sortCol = idx;
            sortAsc = true;
          }
          renderBody();
        });
        htr.appendChild(th);
      });
      thead.appendChild(htr);
      tbl.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const row of capped) {
        const tr = document.createElement("tr");
        table.headers.forEach((_, idx) => {
          const td = document.createElement("td");
          if (numericCol[idx]) td.className = "is-num";
          renderCellContent(td, row[idx] ?? "");
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      scroll.appendChild(tbl);
      bodyHost.appendChild(scroll);
    }

    if (rows.length > MAX_TABLE_RENDER_ROWS) {
      const note = document.createElement("div");
      note.className = "rs-more-note";
      note.textContent = `Showing first ${MAX_TABLE_RENDER_ROWS} of ${rows.length} rows — use Filter to narrow results`;
      bodyHost.appendChild(note);
    }
  };

  renderBody();

  let filterTimer: number | null = null;
  filterInput.addEventListener("input", () => {
    filterText = filterInput.value;
    if (filterTimer !== null) window.clearTimeout(filterTimer);
    filterTimer = window.setTimeout(() => {
      filterTimer = null;
      renderBody();
    }, 120);
  });

  layoutBtn.addEventListener("click", () => {
    cardMode = !cardMode;
    renderBody();
  });

  copyCsvBtn.addEventListener("click", () => {
    const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const rows = getFilteredSorted();
    const csv = [table.headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n");
    void copyTextToClipboard(csv).then((ok) => {
      opts.onCopyFeedback?.(ok ? "Copied table as CSV" : "Copy failed");
    });
  });

  root.appendChild(toolbar);
  root.appendChild(bodyHost);
  return root;
}

// --- 3. Semantic Unified Diff View ---

function renderDiffView(diff: ParsedDiff): HTMLElement {
  const root = document.createElement("div");
  root.className = "rs-diff";

  const summary = document.createElement("div");
  summary.className = "rs-diff-summary";
  const addBadge = document.createElement("span");
  addBadge.className = "rs-diff-stat-add";
  addBadge.textContent = `+${diff.totalAdded}`;
  const delBadge = document.createElement("span");
  delBadge.className = "rs-diff-stat-del";
  delBadge.textContent = `−${diff.totalRemoved}`;
  const fileCount = document.createElement("span");
  fileCount.className = "rs-diff-stat-files";
  fileCount.textContent = `${diff.files.length} ${diff.files.length === 1 ? "file" : "files"}`;
  summary.appendChild(addBadge);
  summary.appendChild(delBadge);
  summary.appendChild(fileCount);
  root.appendChild(summary);

  for (const file of diff.files) {
    const det = document.createElement("details");
    det.className = "rs-diff-file";
    det.open = diff.files.length <= 6;

    const head = document.createElement("summary");
    head.className = "rs-diff-file-head";
    const nameEl = document.createElement("span");
    nameEl.className = "rs-diff-file-name";
    nameEl.textContent = file.name;
    const stats = document.createElement("span");
    stats.className = "rs-diff-file-stats";
    const fa = document.createElement("span");
    fa.className = "rs-diff-stat-add";
    fa.textContent = `+${file.added}`;
    const fd = document.createElement("span");
    fd.className = "rs-diff-stat-del";
    fd.textContent = `−${file.removed}`;
    stats.appendChild(fa);
    stats.appendChild(fd);
    head.appendChild(nameEl);
    head.appendChild(stats);
    det.appendChild(head);

    const MAX_DIFF_LINES_PER_FILE = 800;
    const code = document.createElement("div");
    code.className = "rs-diff-lines";
    const appendSlice = (start: number, end: number) => {
      const frag = document.createDocumentFragment();
      for (let i = start; i < end; i++) {
        const ln = file.lines[i];
        const row = document.createElement("div");
        row.className = `rs-diff-line is-${ln.kind}`;
        row.textContent = ln.text;
        frag.appendChild(row);
      }
      code.appendChild(frag);
    };
    const initialCount = Math.min(file.lines.length, MAX_DIFF_LINES_PER_FILE);
    appendSlice(0, initialCount);
    if (file.lines.length > initialCount) {
      const remaining = file.lines.length - initialCount;
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "rs-more-note";
      moreBtn.textContent = `Show remaining ${remaining} diff lines`;
      moreBtn.addEventListener("click", () => {
        moreBtn.remove();
        appendSlice(initialCount, file.lines.length);
      });
      code.appendChild(moreBtn);
    }
    det.appendChild(code);
    root.appendChild(det);
  }

  return root;
}

// --- 4. Structured Logs View ---

function renderLogsView(logs: ParsedLogLine[], opts: ReshapeRenderOptions): HTMLElement {
  const root = document.createElement("div");
  root.className = "rs-logs";

  const counts: Record<LogLevel, number> = { error: 0, warn: 0, info: 0, debug: 0, other: 0 };
  for (const l of logs) counts[l.level]++;

  let activeLevel: LogLevel | "all" = "all";
  let filterText = "";

  const toolbar = document.createElement("div");
  toolbar.className = "rs-toolbar rs-logs-bar";

  const chipsWrap = document.createElement("div");
  chipsWrap.className = "rs-log-chips";

  const levels: Array<{ id: LogLevel | "all"; label: string; count: number }> = [
    { id: "all", label: "All", count: logs.length },
    { id: "error", label: "ERR", count: counts.error },
    { id: "warn", label: "WARN", count: counts.warn },
    { id: "info", label: "INFO", count: counts.info },
    { id: "debug", label: "DBG", count: counts.debug },
  ];

  const chipBtns = new Map<string, HTMLButtonElement>();
  for (const lvl of levels) {
    if (lvl.id !== "all" && lvl.count === 0) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `rs-log-chip is-${lvl.id}${lvl.id === "all" ? " active" : ""}`;
    btn.textContent = `${lvl.label} ${lvl.count}`;
    btn.addEventListener("click", () => {
      activeLevel = lvl.id;
      for (const [k, b] of chipBtns) {
        b.classList.toggle("active", k === activeLevel);
      }
      renderRows();
    });
    chipBtns.set(lvl.id, btn);
    chipsWrap.appendChild(btn);
  }

  const filterInput = document.createElement("input");
  filterInput.type = "text";
  filterInput.className = "rs-filter";
  filterInput.placeholder = "Filter logs...";
  filterInput.spellcheck = false;

  toolbar.appendChild(chipsWrap);
  toolbar.appendChild(filterInput);

  const list = document.createElement("div");
  list.className = "rs-log-list";

  const renderRows = () => {
    list.replaceChildren();
    const q = filterText.trim().toLowerCase();
    const filtered = logs.filter((l) => {
      if (activeLevel !== "all" && l.level !== activeLevel) return false;
      if (q && !l.raw.toLowerCase().includes(q)) return false;
      return true;
    });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "rs-empty-filter";
      empty.textContent = "No matching log entries";
      list.appendChild(empty);
      return;
    }

    const capped = filtered.slice(0, MAX_LOG_RENDER_LINES);
    for (const entry of capped) {
      const row = document.createElement("div");
      row.className = `rs-log-row is-${entry.level}`;
      row.title = "Click to copy log line";
      row.addEventListener("click", () => {
        void copyTextToClipboard(entry.raw).then((ok) => {
          opts.onCopyFeedback?.(ok ? "Copied log line" : "Copy failed");
        });
      });
      if (entry.timestamp) {
        const ts = document.createElement("span");
        ts.className = "rs-log-ts";
        ts.textContent = entry.timestamp;
        row.appendChild(ts);
      }
      if (entry.levelLabel) {
        const badge = document.createElement("span");
        badge.className = `rs-log-lvl is-${entry.level}`;
        badge.textContent = entry.levelLabel;
        row.appendChild(badge);
      }
      const msg = document.createElement("span");
      msg.className = "rs-log-msg";
      msg.textContent = entry.message;
      row.appendChild(msg);
      list.appendChild(row);
    }

    if (filtered.length > MAX_LOG_RENDER_LINES) {
      const note = document.createElement("div");
      note.className = "rs-more-note";
      note.textContent = `Showing first ${MAX_LOG_RENDER_LINES} of ${filtered.length} lines — filter to narrow`;
      list.appendChild(note);
    }
  };

  renderRows();
  let logFilterTimer: number | null = null;
  filterInput.addEventListener("input", () => {
    filterText = filterInput.value;
    if (logFilterTimer !== null) window.clearTimeout(logFilterTimer);
    logFilterTimer = window.setTimeout(() => {
      logFilterTimer = null;
      renderRows();
    }, 120);
  });

  root.appendChild(toolbar);
  root.appendChild(list);
  return root;
}

// --- 5. Markdown Renderer (Safe DOM, zero innerHTML) ---

function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  // Parse inline `code`, **bold**, *italic*, [label](https://...)
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    }
    const tok = m[0];
    if (tok.startsWith("`")) {
      const code = document.createElement("code");
      code.className = "rs-md-code";
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else if (tok.startsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = tok.slice(2, -2);
      parent.appendChild(strong);
    } else if (tok.startsWith("[")) {
      const linkM = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
      if (linkM) {
        const a = document.createElement("a");
        a.className = "ansi-link";
        a.href = linkM[2];
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = linkM[1];
        parent.appendChild(a);
      } else {
        parent.appendChild(document.createTextNode(tok));
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) {
    parent.appendChild(document.createTextNode(text.slice(last)));
  }
}

function renderMarkdownView(plain: string, opts: ReshapeRenderOptions): HTMLElement {
  const root = document.createElement("div");
  root.className = "rs-md";

  const lines = plain.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fenceM = line.trim().match(/^```(\S*)/);
    if (fenceM) {
      const lang = fenceM[1] || "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing ```
      const wrap = document.createElement("div");
      wrap.className = "rs-md-pre-wrap";
      const head = document.createElement("div");
      head.className = "rs-md-pre-head";
      const langEl = document.createElement("span");
      langEl.textContent = lang || "code";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "rs-mini-btn";
      copyBtn.textContent = "Copy";
      const codeText = codeLines.join("\n");
      copyBtn.addEventListener("click", () => {
        void copyTextToClipboard(codeText).then((ok) => {
          opts.onCopyFeedback?.(ok ? "Copied code block" : "Copy failed");
        });
      });
      head.appendChild(langEl);
      head.appendChild(copyBtn);
      const pre = document.createElement("pre");
      pre.className = "rs-md-pre";
      pre.textContent = codeText;
      wrap.appendChild(head);
      wrap.appendChild(pre);
      root.appendChild(wrap);
      continue;
    }

    // Heading
    const headM = line.match(/^(#{1,4})\s+(.+)$/);
    if (headM) {
      const lvl = Math.min(4, headM[1].length);
      const h = document.createElement(`h${lvl}`);
      h.className = `rs-md-h rs-md-h${lvl}`;
      appendInlineMarkdown(h, headM[2].trim());
      root.appendChild(h);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      root.appendChild(document.createElement("hr"));
      i++;
      continue;
    }

    // Blockquote
    if (line.trim().startsWith("> ")) {
      const bq = document.createElement("blockquote");
      bq.className = "rs-md-quote";
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      appendInlineMarkdown(bq, qLines.join(" "));
      root.appendChild(bq);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = document.createElement("ul");
      ul.className = "rs-md-list";
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const li = document.createElement("li");
        appendInlineMarkdown(li, lines[i].replace(/^\s*[-*+]\s+/, ""));
        ul.appendChild(li);
        i++;
      }
      root.appendChild(ul);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement("ol");
      ol.className = "rs-md-list";
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement("li");
        appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ""));
        ol.appendChild(li);
        i++;
      }
      root.appendChild(ol);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Paragraph
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s+|```|\s*[-*+]\s+|\s*\d+\.\s+|>\s+)/.test(lines[i])
    ) {
      pLines.push(lines[i]);
      i++;
    }
    const p = document.createElement("p");
    p.className = "rs-md-p";
    appendInlineMarkdown(p, pLines.join(" "));
    root.appendChild(p);
  }

  return root;
}

// --- 6. Key-Value Grid View ---

function renderKvView(pairs: ParsedKvPair[], opts: ReshapeRenderOptions): HTMLElement {
  const root = document.createElement("div");
  root.className = "rs-kv";

  for (const pair of pairs) {
    const row = document.createElement("div");
    row.className = "rs-kv-row";
    const k = document.createElement("div");
    k.className = "rs-kv-key";
    k.textContent = pair.key;
    const v = document.createElement("div");
    v.className = "rs-kv-val";
    v.title = "Click to copy value";
    renderCellContent(v, pair.value);
    v.addEventListener("click", () => {
      void copyTextToClipboard(pair.value).then((ok) => {
        opts.onCopyFeedback?.(ok ? `Copied ${pair.key}` : "Copy failed");
      });
    });
    row.appendChild(k);
    row.appendChild(v);
    root.appendChild(row);
  }

  return root;
}
