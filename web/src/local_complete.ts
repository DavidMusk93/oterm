import type { CompleteIndexPayload, CompletionItem } from "./protocol";

interface CliSpec {
  subs?: string[];
  flags?: string[];
}

const CLI_GRAPH: Record<string, CliSpec> = {
  git: {
    subs: [
      "status", "diff", "add", "commit", "push", "pull", "checkout", "switch",
      "branch", "log", "merge", "rebase", "stash", "reset", "fetch", "clone",
      "show", "tag", "cherry-pick", "bisect", "worktree", "restore",
    ],
    flags: ["--stat", "--oneline", "--all", "--amend", "--force-with-lease", "-m", "-p", "-v"],
  },
  docker: {
    subs: ["ps", "images", "run", "exec", "logs", "build", "compose", "stop", "rm", "rmi", "pull", "inspect", "stats", "network", "volume"],
    flags: ["-it", "-d", "--rm", "-p", "-v", "-f", "--tail"],
  },
  kubectl: {
    subs: ["get", "describe", "logs", "exec", "apply", "delete", "edit", "port-forward", "rollout", "scale", "top", "config", "ctx"],
    flags: ["-n", "-A", "-o", "yaml", "json", "wide", "-f", "--tail", "-l"],
  },
  cargo: {
    subs: ["build", "run", "test", "check", "clippy", "fmt", "add", "update", "clean", "doc", "bench", "install", "tree"],
    flags: ["--release", "--quiet", "--all-targets", "--nocapture", "--features", "-p"],
  },
  npm: {
    subs: ["run", "install", "ci", "test", "build", "dev", "start", "update", "audit", "outdated", "ls", "publish"],
    flags: ["--save-dev", "-g", "--legacy-peer-deps"],
  },
  pnpm: {
    subs: ["run", "install", "add", "remove", "dev", "build", "test", "update", "dlx", "exec"],
    flags: ["-D", "-w", "--filter"],
  },
  systemctl: {
    subs: ["status", "restart", "start", "stop", "reload", "enable", "disable", "daemon-reload", "is-active", "list-units"],
    flags: ["--user", "--no-pager", "-l"],
  },
  journalctl: {
    flags: ["-u", "-f", "-n", "--no-pager", "--since", "-p", "-xe"],
  },
  tmux: {
    subs: ["ls", "attach", "new-session", "kill-session", "list-panes", "list-windows", "capture-pane", "display-message"],
    flags: ["-L", "-t", "-s", "-A"],
  },
  uv: {
    subs: ["run", "sync", "add", "remove", "pip", "venv", "python", "tool", "lock"],
    flags: ["--dev", "--upgrade", "--python"],
  },
  rg: {
    flags: ["-i", "-n", "-l", "-g", "-t", "--hidden", "--no-ignore", "-C", "-A", "-B", "-F"],
  },
  curl: {
    flags: ["-sS", "-fsSL", "-X", "-H", "-d", "-o", "-i", "-v", "-L", "-m"],
  },
  ssh: {
    flags: ["-i", "-p", "-L", "-R", "-D", "-N", "-f", "-v", "-o"],
  },
  apt: {
    subs: ["update", "upgrade", "install", "remove", "purge", "search", "show", "autoremove"],
    flags: ["-y"],
  },
  go: {
    subs: ["build", "run", "test", "mod", "get", "vet", "fmt", "install", "env"],
    flags: ["-v", "-race", "./..."],
  },
  make: {
    subs: ["all", "build", "test", "clean", "install", "deploy", "dev"],
    flags: ["-j", "-n", "-f"],
  },
};

const COMMON_CMDS = [
  "git", "cd", "ls", "ll", "cat", "rg", "fd", "find", "grep", "tail", "head",
  "less", "vim", "nvim", "nano", "mkdir", "rm", "cp", "mv", "chmod", "chown",
  "curl", "wget", "ssh", "scp", "rsync", "tar", "unzip", "ps", "top", "htop",
  "df", "du", "free", "ss", "ip", "ping", "dig", "systemctl", "journalctl",
  "docker", "kubectl", "cargo", "npm", "npx", "pnpm", "node", "python3", "uv",
  "go", "make", "tmux", "claude", "codex", "gemini", "opencode", "echo", "export",
  "env", "which", "history", "clear", "exit", "sudo", "kill", "pkill",
];

const GIT_REF_SUBS = new Set([
  "checkout", "switch", "merge", "rebase", "diff", "branch", "push", "pull", "reset", "log",
]);
const DIRS_ONLY_CMDS = new Set(["cd", "pushd", "rmdir"]);

interface ScoredItem extends CompletionItem {
  _score: number;
}

function escapePathToken(name: string): string {
  return /[\s'"\\()$&;|<>]/.test(name) ? name.replace(/([\s'"\\()$&;|<>])/g, "\\$1") : name;
}

function scoreMatch(query: string, cand: string): number {
  if (!query) return 400;
  if (cand === query) return -1;
  const q = query.toLowerCase();
  const c = cand.toLowerCase();
  if (c.startsWith(q)) {
    const exactCase = cand.startsWith(query) ? 80 : 40;
    const density = q.length / Math.max(1, c.length);
    return 700 + exactCase + density * 120;
  }
  // Subsequence fuzzy match
  let qi = 0;
  let score = 0;
  let prev = -2;
  for (let ci = 0; ci < c.length && qi < q.length; ci++) {
    if (c[ci] === q[qi]) {
      score += prev === ci - 1 ? 26 : 10;
      if (ci === 0 || c[ci - 1] === "/" || c[ci - 1] === "-" || c[ci - 1] === "_" || c[ci - 1] === ".") {
        score += 18;
      }
      prev = ci;
      qi++;
    }
  }
  if (qi < q.length) return -1;
  const density = q.length / Math.max(1, c.length);
  return 340 + score + density * 120;
}

function activeSegment(line: string): string {
  let lastSep = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === ";" || ch === "|") {
      lastSep = i;
    } else if (ch === "&" && line[i + 1] === "&") {
      lastSep = i + 1;
      i++;
    }
  }
  return lastSep >= 0 ? line.slice(lastSep + 1) : line;
}

/**
 * Browser-side Zero-RTT autocomplete engine fed by lightweight `OP_COMPLETE_INDEX`
 * snapshots from the server. Runs in <1ms on every keystroke.
 */
export class LocalCompleter {
  private cwd = "";
  private entries: Array<[string, boolean]> = [];
  private gitRefs: string[] = [];
  private history: string[] = [];
  private historySet = new Set<string>();

  public updateIndex(payload: CompleteIndexPayload): void {
    this.cwd = payload.cwd || "";
    this.entries = Array.isArray(payload.entries) ? payload.entries : [];
    this.gitRefs = Array.isArray(payload.git_refs) ? payload.git_refs : [];
    if (Array.isArray(payload.history)) {
      this.history = payload.history.slice(0, 150);
      this.historySet = new Set(this.history);
    }
  }

  public recordCommand(cmd: string): void {
    const trimmed = cmd.trim();
    if (trimmed.length < 2) return;
    if (this.historySet.has(trimmed)) {
      this.history = [trimmed, ...this.history.filter((c) => c !== trimmed)];
    } else {
      this.history.unshift(trimmed);
      this.historySet.add(trimmed);
      if (this.history.length > 150) {
        const dropped = this.history.pop();
        if (dropped) this.historySet.delete(dropped);
      }
    }
  }

  /**
   * True when the user is typing a path outside the synced `cwd` (e.g. `/etc/...`,
   * `src/...`, `../...`, `~/...`) or a first-token command that might only live in `$PATH`.
   */
  public needsServerFallback(line: string): boolean {
    const seg = activeSegment(line).trimStart();
    if (!seg) return false;
    const trailingSpace = /\s$/.test(seg);
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return false;
    if (tokens.length === 1 && !trailingSpace) {
      return true; // $PATH may have extra binaries not in COMMON_CMDS
    }
    const curArg = trailingSpace ? "" : tokens[tokens.length - 1];
    if (curArg.includes("/") || curArg.startsWith("~") || curArg.startsWith("..")) {
      return true;
    }
    return this.entries.length === 0 && !this.cwd;
  }

  public complete(line: string, limit = 8): CompletionItem[] {
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.includes("\n")) return [];

    const out: ScoredItem[] = [];
    const seen = new Set<string>();
    const push = (item: ScoredItem) => {
      const key = `${item.kind}:${item.label}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(item);
    };

    // 1. Whole-line history completion (prefix & fuzzy, recency weighted)
    for (let i = 0; i < this.history.length; i++) {
      const cmd = this.history[i];
      if (cmd.length <= trimmed.length) continue;
      if (cmd.startsWith(trimmed)) {
        const suffix = cmd.slice(trimmed.length);
        const recencyBonus = Math.max(0, 120 - i * 1.2);
        push({
          label: cmd,
          insert_text: suffix,
          replace_len: 0,
          ghost_suffix: suffix,
          kind: "history",
          detail: "history",
          _score: 920 + recencyBonus,
        });
      }
    }

    const seg = activeSegment(line);
    const trailingSpace = /\s$/.test(seg);
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      return this.finalize(out, limit);
    }

    const first = tokens[0];
    const isFirstToken = tokens.length === 1 && !trailingSpace;

    if (isFirstToken) {
      if (first.startsWith("./")) {
        this.matchEntries(first.slice(2), "./", false, push);
      } else if (!first.includes("/")) {
        for (const cmd of COMMON_CMDS) {
          const s = scoreMatch(first, cmd);
          if (s < 420) continue;
          const isPrefix = cmd.startsWith(first);
          push({
            label: cmd,
            insert_text: isPrefix ? cmd.slice(first.length) : cmd,
            replace_len: isPrefix ? 0 : first.length,
            ghost_suffix: isPrefix ? cmd.slice(first.length) : undefined,
            kind: "cmd",
            detail: CLI_GRAPH[cmd] ? "cli" : "cmd",
            _score: s * 0.78 + (CLI_GRAPH[cmd] ? 90 : 0),
          });
        }
      }
    } else {
      const curArg = trailingSpace ? "" : tokens[tokens.length - 1];
      const prevArg = trailingSpace ? tokens[tokens.length - 1] : tokens[tokens.length - 2] ?? "";
      const subcmd = tokens.length >= 2 && !(tokens.length === 2 && !trailingSpace) ? tokens[1] : undefined;

      // 2a. Curated CLI subcommands & flags
      const spec = CLI_GRAPH[first];
      if (spec) {
        if (!subcmd && spec.subs && !curArg.startsWith("-")) {
          for (const sub of spec.subs) {
            const s = scoreMatch(curArg, sub);
            if (s < 400) continue;
            const isPrefix = sub.startsWith(curArg);
            push({
              label: sub,
              insert_text: isPrefix ? sub.slice(curArg.length) : sub,
              replace_len: isPrefix ? 0 : curArg.length,
              ghost_suffix: isPrefix ? sub.slice(curArg.length) : undefined,
              kind: "cmd",
              detail: `${first} subcommand`,
              _score: s * 0.88 + 110,
            });
          }
        }
        if (spec.flags && (curArg.startsWith("-") || curArg === "")) {
          for (const fl of spec.flags) {
            const s = scoreMatch(curArg, fl);
            if (s < 400) continue;
            const isPrefix = fl.startsWith(curArg);
            push({
              label: fl,
              insert_text: isPrefix ? fl.slice(curArg.length) : fl,
              replace_len: isPrefix ? 0 : curArg.length,
              ghost_suffix: isPrefix ? fl.slice(curArg.length) : undefined,
              kind: "flag",
              detail: `${first} flag`,
              _score: s * 0.75 + (curArg.startsWith("-") ? 130 : 20),
            });
          }
        }
      }

      // 2b. Git branches & remotes
      if (first === "git" && GIT_REF_SUBS.has(subcmd ?? prevArg) && !curArg.startsWith("-")) {
        for (const ref of this.gitRefs) {
          const s = scoreMatch(curArg, ref);
          if (s < 400) continue;
          const isPrefix = ref.startsWith(curArg);
          push({
            label: ref,
            insert_text: isPrefix ? ref.slice(curArg.length) : ref,
            replace_len: isPrefix ? 0 : curArg.length,
            ghost_suffix: isPrefix ? ref.slice(curArg.length) : undefined,
            kind: "git",
            detail: "branch",
            _score: s * 0.85 + 110,
          });
        }
      }

      // 2c. Current directory files & folders (when not traversing another dir)
      if (!curArg.startsWith("-") && (!curArg.includes("/") || curArg.startsWith("./"))) {
        const dirPrefix = curArg.startsWith("./") ? "./" : "";
        const namePrefix = dirPrefix ? curArg.slice(2) : curArg;
        if (!namePrefix.includes("/")) {
          this.matchEntries(namePrefix, dirPrefix, DIRS_ONLY_CMDS.has(first), push);
        }
      }
    }

    return this.finalize(out, limit);
  }

  private matchEntries(
    namePrefix: string,
    dirPrefix: string,
    dirsOnly: boolean,
    push: (item: ScoredItem) => void
  ): void {
    const showHidden = namePrefix.startsWith(".");
    for (const [name, isDir] of this.entries) {
      if (!showHidden && name.startsWith(".")) continue;
      if (dirsOnly && !isDir) continue;
      const s = scoreMatch(namePrefix, name);
      if (s < 400) continue;
      const escaped = escapePathToken(name);
      const fullEscaped = isDir ? `${escaped}/` : escaped;
      const display = isDir ? `${dirPrefix}${name}/` : `${dirPrefix}${name}`;
      const isPrefix = fullEscaped.startsWith(namePrefix);
      push({
        label: display,
        insert_text: isPrefix ? fullEscaped.slice(namePrefix.length) : fullEscaped,
        replace_len: isPrefix ? 0 : namePrefix.length,
        ghost_suffix: isPrefix ? fullEscaped.slice(namePrefix.length) : undefined,
        kind: isDir ? "dir" : "file",
        detail: isDir ? "directory" : "file",
        _score: s * 0.8 + (isDir && dirsOnly ? 150 : isDir ? 60 : 20),
      });
    }
  }

  private finalize(items: ScoredItem[], limit: number): CompletionItem[] {
    items.sort((a, b) => b._score - a._score || a.label.length - b.label.length);
    return items.slice(0, limit).map(({ _score: _, ...rest }) => rest);
  }
}
