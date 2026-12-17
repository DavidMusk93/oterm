use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

/// Maximum number of structured command blocks retained per session.
const MAX_BLOCKS_PER_SESSION: usize = 50;
/// Maximum output bytes retained per block (64 KiB) via a rolling tail window.
const MAX_BLOCK_OUTPUT_BYTES: usize = 64 * 1024;
/// Maximum OSC payload length buffered while parsing a single marker.
const MAX_OSC_LEN: usize = 4096;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Block {
    pub id: u64,
    pub command: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    pub started_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// UTF-8 lossy ANSI output captured for this block.
    pub output: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BlockSyncPayload {
    pub session_id: String,
    pub osc133_active: bool,
    pub cwd: String,
    pub blocks: Vec<Block>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BlockEvent {
    PromptReady {
        cwd: String,
    },
    BlockStart {
        block: Block,
    },
    BlockAppend {
        id: u64,
        chunk: String,
        truncated: bool,
    },
    BlockFinish {
        id: u64,
        exit_code: i32,
        finished_at_ms: u64,
    },
    TuiDetected {
        id: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OscState {
    Normal,
    Esc,
    Osc,
    OscEsc,
}

/// Streaming OSC 133 / OSC 7 parser and bounded Block store for one session.
pub struct BlockTracker {
    osc133_active: bool,
    cwd: String,
    next_id: u64,
    blocks: VecDeque<Block>,
    running_block_id: Option<u64>,
    running_tui_notified: bool,
    osc_state: OscState,
    osc_buf: Vec<u8>,
}

impl BlockTracker {
    pub fn new(initial_cwd: String) -> Self {
        Self {
            osc133_active: false,
            cwd: initial_cwd,
            next_id: 1,
            blocks: VecDeque::new(),
            running_block_id: None,
            running_tui_notified: false,
            osc_state: OscState::Normal,
            osc_buf: Vec::with_capacity(128),
        }
    }

    pub fn snapshot(&self, session_id: &str) -> BlockSyncPayload {
        BlockSyncPayload {
            session_id: session_id.to_string(),
            osc133_active: self.osc133_active,
            cwd: self.cwd.clone(),
            blocks: self.blocks.iter().cloned().collect(),
        }
    }

    /// Feeds raw PTY output bytes and returns any incremental BlockEvents produced.
    pub fn feed(
        &mut self,
        data: &[u8],
        fallback_cwd: &str,
        git_branch: Option<String>,
    ) -> Vec<BlockEvent> {
        let mut events = Vec::new();
        let mut out_chunk: Vec<u8> = Vec::new();

        for &b in data {
            match self.osc_state {
                OscState::Normal => {
                    if b == 0x1b {
                        self.osc_state = OscState::Esc;
                    } else if self.running_block_id.is_some() {
                        out_chunk.push(b);
                    }
                }
                OscState::Esc => {
                    if b == b']' {
                        self.osc_state = OscState::Osc;
                        self.osc_buf.clear();
                    } else {
                        if self.running_block_id.is_some() {
                            out_chunk.push(0x1b);
                            out_chunk.push(b);
                        }
                        self.osc_state = if b == 0x1b {
                            OscState::Esc
                        } else {
                            OscState::Normal
                        };
                    }
                }
                OscState::Osc => {
                    if b == 0x07 {
                        // BEL terminates OSC
                        self.flush_output(&mut out_chunk, &mut events);
                        let osc = std::mem::take(&mut self.osc_buf);
                        self.handle_osc(&osc, fallback_cwd, &git_branch, &mut events);
                        self.osc_state = OscState::Normal;
                    } else if b == 0x1b {
                        self.osc_state = OscState::OscEsc;
                    } else if self.osc_buf.len() < MAX_OSC_LEN {
                        self.osc_buf.push(b);
                    } else {
                        // Overlong/malformed OSC: abort cleanly
                        self.osc_buf.clear();
                        self.osc_state = OscState::Normal;
                    }
                }
                OscState::OscEsc => {
                    if b == b'\\' {
                        // ST (ESC \) terminates OSC
                        self.flush_output(&mut out_chunk, &mut events);
                        let osc = std::mem::take(&mut self.osc_buf);
                        self.handle_osc(&osc, fallback_cwd, &git_branch, &mut events);
                        self.osc_state = OscState::Normal;
                    } else {
                        // Not ST; treat as aborted OSC
                        self.osc_buf.clear();
                        self.osc_state = OscState::Normal;
                    }
                }
            }
        }

        self.flush_output(&mut out_chunk, &mut events);
        events
    }

    fn flush_output(&mut self, out_chunk: &mut Vec<u8>, events: &mut Vec<BlockEvent>) {
        if out_chunk.is_empty() {
            return;
        }
        let Some(run_id) = self.running_block_id else {
            out_chunk.clear();
            return;
        };
        let raw = std::mem::take(out_chunk);
        let text = String::from_utf8_lossy(&raw).into_owned();
        if text.is_empty() {
            return;
        }
        // Fast TUI / Agent-CLI detection: if a running block emits alt-screen,
        // synchronized output (?2026h, used by Ink/Claude Code/Codex/Gemini CLI),
        // or full-screen clear+home, immediately notify clients to hand off to
        // Line/TUI Mode without waiting for the 2s context poll.
        if !self.running_tui_notified && contains_tui_control(&text) {
            self.running_tui_notified = true;
            events.push(BlockEvent::TuiDetected { id: run_id });
        }

        if let Some(block) = self.blocks.iter_mut().rev().find(|b| b.id == run_id) {
            // Rolling tail window: never freeze or silently drop new output.
            if text.len() >= MAX_BLOCK_OUTPUT_BYTES {
                let mut start = text.len() - MAX_BLOCK_OUTPUT_BYTES;
                while start < text.len() && !text.is_char_boundary(start) {
                    start += 1;
                }
                if let Some(nl) = text[start..].find('\n') {
                    if start + nl + 1 < text.len() {
                        start += nl + 1;
                    }
                }
                block.output = text[start..].to_string();
                block.truncated = true;
            } else {
                block.output.push_str(&text);
                if block.output.len() > MAX_BLOCK_OUTPUT_BYTES {
                    let excess = block.output.len() - MAX_BLOCK_OUTPUT_BYTES;
                    let mut trim_at = excess;
                    while trim_at < block.output.len() && !block.output.is_char_boundary(trim_at) {
                        trim_at += 1;
                    }
                    if let Some(nl) = block.output[trim_at..].find('\n') {
                        if trim_at + nl + 1 < block.output.len() {
                            trim_at += nl + 1;
                        }
                    }
                    block.output.drain(..trim_at);
                    if block.output.capacity() > MAX_BLOCK_OUTPUT_BYTES * 2 {
                        block.output.shrink_to(MAX_BLOCK_OUTPUT_BYTES);
                    }
                    block.truncated = true;
                }
            }
            events.push(BlockEvent::BlockAppend {
                id: run_id,
                chunk: text,
                truncated: block.truncated,
            });
        }
    }

    fn handle_osc(
        &mut self,
        osc: &[u8],
        fallback_cwd: &str,
        git_branch: &Option<String>,
        events: &mut Vec<BlockEvent>,
    ) {
        let s = String::from_utf8_lossy(osc);
        if let Some(rest) = s.strip_prefix("7;") {
            // OSC 7;file://host/path
            if let Some(idx) = rest.find("://") {
                let after = &rest[idx + 3..];
                if let Some(slash) = after.find('/') {
                    let path = &after[slash..];
                    if !path.is_empty() {
                        self.cwd = path.to_string();
                    }
                }
            }
            return;
        }

        let Some(rest) = s.strip_prefix("133;") else {
            return;
        };

        self.osc133_active = true;
        if rest == "A" || rest.starts_with("A;") {
            // Prompt start: if a block was somehow still open without D, close it cleanly.
            if let Some(open_id) = self.running_block_id.take() {
                let now = now_ms();
                if let Some(b) = self.blocks.iter_mut().rev().find(|b| b.id == open_id) {
                    b.finished_at_ms = Some(now);
                    b.exit_code = Some(0);
                }
                events.push(BlockEvent::BlockFinish {
                    id: open_id,
                    exit_code: 0,
                    finished_at_ms: now,
                });
            }
            let cwd = if self.cwd.is_empty() {
                fallback_cwd.to_string()
            } else {
                self.cwd.clone()
            };
            events.push(BlockEvent::PromptReady { cwd });
        } else if rest == "B" || rest.starts_with("B;") {
            // Prompt end / command editing started; nothing extra to emit.
        } else if let Some(cmd_raw) = rest.strip_prefix("C") {
            let cmd = cmd_raw.strip_prefix(';').unwrap_or("").trim().to_string();
            let id = self.next_id;
            self.next_id += 1;
            let cwd = if self.cwd.is_empty() {
                fallback_cwd.to_string()
            } else {
                self.cwd.clone()
            };
            let block = Block {
                id,
                command: cmd,
                cwd,
                git_branch: git_branch.clone(),
                started_at_ms: now_ms(),
                finished_at_ms: None,
                exit_code: None,
                output: String::new(),
                truncated: false,
            };
            self.blocks.push_back(block.clone());
            while self.blocks.len() > MAX_BLOCKS_PER_SESSION {
                self.blocks.pop_front();
            }
            self.running_block_id = Some(id);
            self.running_tui_notified = false;
            events.push(BlockEvent::BlockStart { block });
        } else if let Some(code_raw) = rest.strip_prefix("D") {
            let exit_code = code_raw
                .strip_prefix(';')
                .and_then(|v| v.split(';').next())
                .and_then(|v| v.trim().parse::<i32>().ok())
                .unwrap_or(0);
            if let Some(open_id) = self.running_block_id.take() {
                self.running_tui_notified = false;
                let now = now_ms();
                if let Some(b) = self.blocks.iter_mut().rev().find(|b| b.id == open_id) {
                    b.finished_at_ms = Some(now);
                    b.exit_code = Some(exit_code);
                }
                events.push(BlockEvent::BlockFinish {
                    id: open_id,
                    exit_code,
                    finished_at_ms: now,
                });
            }
        }
    }
}

fn contains_tui_control(s: &str) -> bool {
    if !s.contains('\x1b') {
        return false;
    }
    s.contains("\x1b[?1049h")
        || s.contains("\x1b[?47h")
        || s.contains("\x1b[?1047h")
        || s.contains("\x1b[?2026h")
        || (s.contains("\x1b[2J") && (s.contains("\x1b[H") || s.contains("\x1b[1;1H")))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_split_osc133_lifecycle() {
        let mut tracker = BlockTracker::new("/root".into());
        let stream = b"\x1b]7;file://host/root/oterm\x07\x1b]133;A\x07$ \x1b]133;B\x07\x1b]133;C;ls -la\x07hello \x1b[32mworld\x1b[0m\r\n\x1b]133;D;0\x07\x1b]133;A\x07";

        let mut all_events = Vec::new();
        // Feed 3 bytes at a time to test arbitrary chunk boundaries
        for chunk in stream.chunks(3) {
            all_events.extend(tracker.feed(chunk, "/root", Some("main".into())));
        }

        let snap = tracker.snapshot("s1");
        assert!(snap.osc133_active);
        assert_eq!(snap.cwd, "/root/oterm");
        assert_eq!(snap.blocks.len(), 1);
        let blk = &snap.blocks[0];
        assert_eq!(blk.command, "ls -la");
        assert_eq!(blk.cwd, "/root/oterm");
        assert_eq!(blk.git_branch.as_deref(), Some("main"));
        assert_eq!(blk.exit_code, Some(0));
        assert_eq!(blk.output, "hello \x1b[32mworld\x1b[0m\r\n");
        assert!(all_events.iter().any(|e| matches!(e, BlockEvent::BlockStart { .. })));
        assert!(all_events.iter().any(|e| matches!(e, BlockEvent::BlockFinish { exit_code: 0, .. })));
    }
}
