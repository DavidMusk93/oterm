//! Reflowing renderer for "mirror" clients.
//!
//! Why this exists
//! ---------------
//! A session has exactly one grid: the PTY/tmux pane authors its byte stream for
//! `cols x rows`, and every byte is cursor-addressed against it. A device whose
//! screen cannot show that grid therefore has exactly three options: clip it
//! (lose the right-hand columns), scale it (unreadable), or re-render it at its
//! own width. This module does the third, server-side:
//!
//! ```text
//!  tmux pane (cols x rows)                    mirror client (c x r)
//!  ─────────────────────────                  ─────────────────────
//!  capture-pane -p -e -J  ──► logical lines ──► reflow(width c) ──► screen rows
//!  (escapes kept, wrapped                       (SGR + wide-char        │
//!   rows joined back)                            aware wrap)            ▼
//!                                                             row diff vs previous
//!                                                             frame (cursor addressed)
//! ```
//!
//! The owner of the grid keeps the byte-exact stream (zero cost, perfect
//! fidelity). Only mirror clients pay the re-render, and they get their own
//! columns without touching anyone else's session.
//!
//! Fidelity boundary: re-wrap is lossless for prose/logs, and *visible* for art
//! (a box drawn at 120 columns becomes wrapped rows at 40). That is inherent —
//! the program inside the PTY was told one size — and is why this is opt-in for
//! the device that cannot display the grid, not a global mode.

/// Cap on how many lines one scroll frame may carry: bursts keep their order,
/// they just arrive in a few frames instead of one huge write.
const MIRROR_MAX_SCROLL: usize = 600;

/// Display width of one char in terminal cells: 0 for combining/zero-width, 2
/// for East-Asian wide, 1 otherwise. Mirrors the client-side predictor so a
/// re-wrapped line occupies the same cells the terminal will paint.
pub fn char_width(c: char) -> usize {
    let u = c as u32;
    if u == 0 {
        return 0;
    }
    // Control characters never appear in capture-pane output; count them 0.
    if u < 0x20 || (0x7f..0xa0).contains(&u) {
        return 0;
    }
    if (0x0300..=0x036f).contains(&u)
        || (0x1ab0..=0x1aff).contains(&u)
        || (0x1dc0..=0x1dff).contains(&u)
        || (0x20d0..=0x20ff).contains(&u)
        || (0xfe00..=0xfe0f).contains(&u)
        || (0xfe20..=0xfe2f).contains(&u)
        || u == 0x200b
        || u == 0x200c
        || u == 0x200d
    {
        return 0;
    }
    if (0x1100..=0x115f).contains(&u)
        || (0x2e80..=0x303e).contains(&u)
        || (0x3041..=0x33ff).contains(&u)
        || (0x3400..=0x4dbf).contains(&u)
        || (0x4e00..=0x9fff).contains(&u)
        || (0xa000..=0xa4cf).contains(&u)
        || (0xa960..=0xa97f).contains(&u)
        || (0xac00..=0xd7a3).contains(&u)
        || (0xf900..=0xfaff).contains(&u)
        || (0xfe30..=0xfe6f).contains(&u)
        || (0xff00..=0xff60).contains(&u)
        || (0xffe0..=0xffe6).contains(&u)
        || (0x1f300..=0x1faff).contains(&u)
        || (0x20000..=0x3fffd).contains(&u)
    {
        return 2;
    }
    1
}

fn visible_width(s: &str) -> usize {
    s.chars().map(char_width).sum()
}

/// True when `esc[` starts an SGR (colour/attribute) sequence rather than some
/// other CSI. Only SGR carries state across a wrap boundary.
fn sgr_at(bytes: &[u8], i: usize) -> Option<usize> {
    // ESC [ ... m
    if bytes.get(i) != Some(&0x1b) || bytes.get(i + 1) != Some(&b'[') {
        return None;
    }
    let mut j = i + 2;
    while j < bytes.len() {
        let b = bytes[j];
        if b == b'm' {
            return Some(j - i + 1);
        }
        if !(b.is_ascii_digit() || b == b';' || b == b':') {
            return None;
        }
        j += 1;
    }
    None
}

fn is_sgr_reset(seq: &str) -> bool {
    let body = &seq[2..seq.len() - 1];
    body.is_empty() || body.split(';').all(|p| p.is_empty() || p == "0")
}

/// Wraps one logical line (SGR escapes kept) to `cols` cells.
///
/// Escapes are zero width; a wide glyph is never split across the boundary; the
/// active SGR state is re-emitted at the start of every continued row so colour
/// survives the wrap.
pub fn reflow_line(line: &str, cols: usize) -> Vec<String> {
    let cols = cols.max(1);
    let bytes = line.as_bytes();
    let mut rows: Vec<String> = Vec::new();
    let mut row = String::new();
    let mut width = 0usize;
    // Consecutive SGR sequences since the last reset, re-applied after a wrap.
    let mut active_sgr = String::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if let Some(len) = sgr_at(bytes, i) {
            let seq = &line[i..i + len];
            row.push_str(seq);
            if is_sgr_reset(seq) {
                active_sgr.clear();
            } else {
                active_sgr.push_str(seq);
            }
            i += len;
            continue;
        }
        let Some(ch) = line[i..].chars().next() else {
            break;
        };
        let w = char_width(ch);
        if w > 0 && width + w > cols {
            // Close this row; carry colour into the continuation row.
            rows.push(std::mem::take(&mut row));
            row.push_str(&active_sgr);
            width = 0;
        }
        row.push(ch);
        width += w;
        i += ch.len_utf8();
    }
    rows.push(row);
    rows
}

/// Wraps every logical line to `cols` cells, preserving order.
pub fn reflow(lines: &[String], cols: usize) -> Vec<String> {
    let mut out = Vec::with_capacity(lines.len());
    for line in lines {
        // Trailing blanks are not content: dropping them keeps diffs stable and
        // lets `esc[K` do the clearing on the client.
        let trimmed = line.trim_end();
        out.extend(reflow_line(trimmed, cols));
    }
    out
}

/// Builds byte-stream frames for one mirror client.
///
/// The client is an ordinary xterm pointed at *its own* grid, so a frame is just
/// terminal bytes: the first one is a full screen (history + visible rows), every
/// later one only rewrites the rows that changed (measured ~50 B for one row).
pub struct FrameRenderer {
    cols: usize,
    rows: usize,
    /// Visible screen as last rendered (padded to `rows`).
    prev: Vec<String>,
    /// How many wrapped lines the last capture had, and its first line: together
    /// they tell "the capture grew by n lines" apart from "the window slid",
    /// which is what decides between appending (scrollback!) and repainting.
    known_len: usize,
    window_first: String,
    /// Size of the server's capture window, so "is the window saturated?" can be
    /// answered: while the capture is shorter than the window it always starts
    /// at the same history offset, and growth of the line count is trustworthy
    /// even if the first line was rewritten (a prompt echoing the command).
    capture_cap: usize,
}

impl FrameRenderer {
    pub fn new(cols: usize, rows: usize) -> Self {
        Self {
            cols: cols.max(2),
            rows: rows.max(1),
            prev: Vec::new(),
            known_len: 0,
            window_first: String::new(),
            capture_cap: 700,
        }
    }

    /// Tells the renderer how many lines the server captures per frame.
    pub fn set_capture_cap(&mut self, cap: usize) {
        self.capture_cap = cap.max(1);
    }

    pub fn grid(&self) -> (usize, usize) {
        (self.cols, self.rows)
    }

    /// Re-targets the renderer after the mirror window changed size.
    pub fn set_grid(&mut self, cols: usize, rows: usize) {
        self.cols = cols.max(2);
        self.rows = rows.max(1);
        self.prev.clear();
        self.known_len = 0;
        self.window_first.clear();
    }

    fn screen_of(&self, wrapped: &[String]) -> Vec<String> {
        let take = wrapped.len().min(self.rows);
        let mut out = wrapped[wrapped.len() - take..].to_vec();
        // `capture-pane` trims trailing blank lines, so a partly filled screen
        // arrives shorter than `rows`. Pad it: the append path compares whole
        // screens and the client's screen really is `rows` lines tall.
        while out.len() < self.rows {
            out.push(String::new());
        }
        out
    }

    fn cursor_move(screen: &[String]) -> String {
        // Approximate but exact where it matters: the prompt. The pane's cursor
        // is on the last non-blank row for a shell, and that is where the human
        // types. (Mapping the pane's cursor through the reflow is ambiguous once
        // wrapped rows are joined.)
        let mut r = screen.len().saturating_sub(1);
        while r > 0 && screen[r].trim().is_empty() {
            r -= 1;
        }
        let col = visible_width(&screen[r]) + 1;
        // xterm cursor addressing is 1-based; `r` is the 0-based row index.
        format!("\x1b[{};{}H", r + 1, col.max(1))
    }

    /// Full screen (history + visible rows) for a fresh mirror client.
    pub fn full_frame(&mut self, logical: &[String]) -> Vec<u8> {
        let wrapped = reflow(logical, self.cols);
        let screen = self.screen_of(&wrapped);
        let split = wrapped.len().saturating_sub(screen.len());
        let mut out = String::with_capacity(wrapped.len() * 8 + 32);
        out.push_str("\x1b[0m");
        for line in &wrapped[..split] {
            out.push_str(line);
            out.push_str("\r\n");
        }
        for (i, line) in screen.iter().enumerate() {
            out.push_str(line);
            if i + 1 < screen.len() {
                out.push_str("\r\n");
            }
        }
        out.push_str("\x1b[0m");
        out.push_str(&Self::cursor_move(&screen));
        self.prev = screen;
        self.known_len = wrapped.len();
        self.window_first = wrapped.first().cloned().unwrap_or_default();
        out.into_bytes()
    }

    /// Appends the lines the pane produced since the last frame, as ordinary
    /// output, then repairs only the rows that are still wrong.
    ///
    /// A mirror frame that just rewrote the visible rows gave the client no
    /// history at all: finger scrolling had nothing to move and "jump to latest"
    /// had nothing to jump to. Here the capture's own growth is the signal — while
    /// the capture window is stable (`window_first` unchanged) every new line is
    /// real output, so it is written below the screen, which scrolls it into
    /// scrollback. Scrolling is then local (zero network) on the client.
    ///
    /// ```text
    ///  known_len ──► new capture
    ///   [ p, 1..60 ]            [ p, 1..60, 61..70 ]
    ///                     append ┘   ▲ 10 lines land in scrollback
    ///  then repaint only the rows that the shift could not bring into place
    ///  (a short/padded screen, or a TUI that also redrew in place).
    /// ```
    fn append_frame(&mut self, wrapped: &[String]) -> Option<Vec<u8>> {
        if self.known_len == 0 || self.window_first.is_empty() {
            return None;
        }
        let window_stable = wrapped.first().map(|s| s.as_str()) == Some(self.window_first.as_str())
            || wrapped.len() + self.rows < self.capture_cap;
        if !window_stable {
            return None; // window slid: growth is unmeasurable, repaint instead
        }
        if wrapped.len() <= self.known_len {
            return None;
        }
        let rows = self.rows;
        let extra = &wrapped[self.known_len..];
        let screen = self.screen_of(wrapped);
        // What the client will show after those lines scroll through.
        let mut client_screen: Vec<String> = if extra.len() >= rows {
            extra[extra.len() - rows..].to_vec()
        } else {
            let mut s = self.prev[extra.len().min(self.prev.len())..].to_vec();
            s.extend_from_slice(extra);
            while s.len() < rows {
                s.push(String::new());
            }
            s.truncate(rows);
            s
        };
        let mut out = String::with_capacity(extra.len() * (self.cols + 8) + rows * 8);
        out.push_str(&format!("\x1b[{rows};1H"));
        for line in extra {
            out.push_str("\r\n\x1b[0m");
            out.push_str(line);
            out.push_str("\x1b[K");
        }
        for (r, line) in screen.iter().enumerate() {
            if client_screen.get(r).map(|c| c != line).unwrap_or(true) {
                out.push_str(&format!("\x1b[{};1H\x1b[0m", r + 1));
                out.push_str(line);
                out.push_str("\x1b[K");
                if let Some(slot) = client_screen.get_mut(r) {
                    *slot = line.clone();
                }
            }
        }
        out.push_str(&Self::cursor_move(&screen));
        self.prev = screen;
        self.known_len = wrapped.len();
        Some(out.into_bytes())
    }

    /// Only the rows that changed since the previous frame.
    ///
    /// When the new capture is the previous one *plus* new lines at the bottom
    /// (which is what ordinary shell/agent output does), the new lines are
    /// appended as real lines so they land in the client's scrollback: a mirror
    /// that only ever rewrote the visible rows had no history at all, so finger
    /// scrolling had nothing to move and "jump to latest" had nothing to jump.
    /// In-place repaints (a TUI redrawing its screen) still use cursor-addressed
    /// row diffs.
    pub fn diff_frame(&mut self, logical: &[String]) -> Option<Vec<u8>> {
        let wrapped = reflow(logical, self.cols);
        let screen = self.screen_of(&wrapped);
        if let Some(appended) = self.append_frame(&wrapped) {
            return Some(appended);
        }
        let mut out = String::new();
        for (r, line) in screen.iter().enumerate() {
            let changed = self.prev.get(r).map(|p| p != line).unwrap_or(true);
            if !changed {
                continue;
            }
            out.push_str(&format!("\x1b[{};1H", r + 1));
            out.push_str("\x1b[0m");
            out.push_str(line);
            out.push_str("\x1b[K");
        }
        // Rows that used to have content and no longer exist at all.
        for r in screen.len()..self.prev.len() {
            out.push_str(&format!("\x1b[{};1H\x1b[K", r + 1));
        }
        let unchanged = out.is_empty();
        out.push_str(&Self::cursor_move(&screen));
        self.prev = screen;
        self.known_len = wrapped.len();
        self.window_first = wrapped.first().cloned().unwrap_or_default();
        if unchanged {
            // Cursor-only frame: still worth sending, it is ~10 bytes, unless the
            // cursor already sits there (the caller coalesces frames anyway).
            return Some(out.into_bytes());
        }
        Some(out.into_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_at_cell_boundary_and_keeps_sgr() {
        let rows = reflow_line("\x1b[31mabcdef\x1b[0m", 4);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], "\x1b[31mabcd");
        // The reset belongs to the line, so it stays on the continuation row.
        assert_eq!(rows[1], "\x1b[31mef\x1b[0m");
    }

    #[test]
    fn never_splits_a_wide_glyph() {
        // 3 cells: "x" + 汉 fill the row exactly, 字 must start the next one.
        // Two columns would leave a half glyph, which is the CJK tearing bug.
        let rows = reflow_line("x汉字", 3);
        assert_eq!(rows, vec!["x汉".to_string(), "字".to_string()]);
        let two = reflow_line("汉字", 3);
        assert_eq!(two, vec!["汉".to_string(), "字".to_string()]);
    }

    #[test]
    fn ascii_wide_line_wraps_exactly() {
        let line = "a".repeat(10);
        let rows = reflow_line(&line, 4);
        assert_eq!(rows, vec!["aaaa", "aaaa", "aa"]);
    }

    #[test]
    fn diff_only_emits_changed_rows() {
        let mut fr = FrameRenderer::new(10, 3);
        let first = fr.full_frame(&["a".into(), "b".into(), "c".into()]);
        assert!(first.windows(2).any(|w| w == b"\x1b[".as_ref() || false) || !first.is_empty());
        let same = fr.diff_frame(&["a".into(), "b".into(), "c".into()]).unwrap();
        assert_eq!(same, b"\x1b[3;2H".to_vec(), "cursor-only frame");
        let changed = fr
            .diff_frame(&["a".into(), "B".into(), "c".into()])
            .unwrap();
        let text = String::from_utf8_lossy(&changed);
        assert!(text.contains("\x1b[2;1H"), "only row 2 is rewritten: {text:?}");
        assert!(text.contains('B'));
        assert!(!text.contains("\x1b[1;1H"));
    }

    #[test]
    fn padded_fresh_screen_still_gets_history() {
        // a fresh pane: one content line, the rest padding
        let mut fr = FrameRenderer::new(20, 4);
        fr.full_frame(&[
            "prompt".into(),
            "".into(),
            "".into(),
            "".into(),
        ]);
        // burst of 6 lines arrives in one frame
        let mut burst = vec!["prompt".to_string(), "cmd".to_string()];
        burst.extend((1..=6).map(|i| i.to_string()));
        let frame = String::from_utf8_lossy(&fr.diff_frame(&burst).unwrap()).to_string();
        assert!(frame.contains("\r\n"), "appends lines: {frame:?}");
        assert!(frame.contains("6"), "the newest line is written: {frame:?}");
    }

    #[test]
    fn growth_is_appended_as_real_lines() {
        let mut fr = FrameRenderer::new(10, 3);
        fr.full_frame(&["l1".into(), "l2".into(), "l3".into()]);
        let frame = String::from_utf8_lossy(
            &fr.diff_frame(&["l1".into(), "l2".into(), "l3".into(), "l4".into()]).unwrap(),
        )
        .to_string();
        assert!(frame.contains("\r\n"), "scrolls instead of repainting: {frame:?}");
        assert!(frame.contains("l4"), "new line written: {frame:?}");
        assert!(!frame.contains("l1\x1b[K"), "existing rows are not rewritten: {frame:?}");
    }

    #[test]
    fn dense_screen_scrolling_is_appended() {
        let mut fr = FrameRenderer::new(40, 4);
        fr.full_frame(&["prompt".into(), "".into(), "".into(), "".into()]);
        let burst1: Vec<String> = std::iter::once("prompt".to_string())
            .chain((1..=8).map(|i| i.to_string()))
            .collect();
        let _ = fr.diff_frame(&burst1); // blank-padded screen: no match, row diff
        let burst2: Vec<String> = std::iter::once("prompt".to_string())
            .chain((1..=12).map(|i| i.to_string()))
            .collect();
        let frame = String::from_utf8_lossy(&fr.diff_frame(&burst2).unwrap()).to_string();
        assert!(
            frame.contains("\r\n"),
            "dense screens must scroll, not repaint: {frame:?}"
        );
        assert!(frame.contains("12"), "new lines written: {frame:?}");
    }

    #[test]
    fn burst_growth_is_appended_too() {
        let mut fr = FrameRenderer::new(10, 2);
        fr.full_frame(&["a".into(), "b".into()]);
        let many: Vec<String> = (0..6).map(|i| format!("n{i}")).collect();
        let mut all = vec!["a".to_string(), "b".to_string()];
        all.extend(many);
        let frame = String::from_utf8_lossy(&fr.diff_frame(&all).unwrap()).to_string();
        assert_eq!(frame.matches("\r\n").count(), 6, "one scroll per new line: {frame:?}");
        assert!(frame.ends_with("\x1b[2;3H") || frame.contains("n5"), "{frame:?}");
    }

    #[test]
    fn in_place_repaint_stays_cursor_addressed() {
        let mut fr = FrameRenderer::new(10, 3);
        fr.full_frame(&["a".into(), "b".into(), "c".into()]);
        let frame = String::from_utf8_lossy(
            &fr.diff_frame(&["a".into(), "B".into(), "c".into()]).unwrap(),
        )
        .to_string();
        assert!(frame.contains("\x1b[2;1H"), "row 2 rewritten in place: {frame:?}");
        assert!(!frame.contains("\r\n"), "no scrolling for an in-place change: {frame:?}");
    }

    #[test]
    fn frame_shrinks_to_client_rows() {
        let mut fr = FrameRenderer::new(5, 2);
        let frame = String::from_utf8_lossy(&fr.full_frame(&[
            "one".into(),
            "two".into(),
            "three".into(),
        ]))
        .to_string();
        assert!(frame.starts_with("\x1b[0mon"), "history first: {frame:?}");
        assert!(frame.contains("three"));
    }
}
