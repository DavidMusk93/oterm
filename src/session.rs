use crate::protocol::SessionInfo;
use crate::ringbuf::{ReplaySlice, SeqRingBuffer};
use anyhow::{anyhow, bail, Context, Result};
use bytes::Bytes;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;
use tracing::{debug, info, warn};
use uuid::Uuid;

const BROADCAST_CAPACITY: usize = 512;
const PTY_READ_BUF_SIZE: usize = 16 * 1024;
const TMUX_SESSION_PREFIX: &str = "oterm_";
const CONTEXT_CACHE_TTL: Duration = Duration::from_millis(3000);
/// Longest accepted session name in chars (not bytes).
pub const MAX_SESSION_NAME_CHARS: usize = 48;

#[derive(Debug, Clone)]
pub struct OutputChunk {
    pub end_seq: u64,
    pub data: Bytes,
}

#[derive(Debug, Clone)]
pub struct SessionContext {
    pub cwd: PathBuf,
    pub fg_command: String,
    pub git_branch: Option<String>,
    pub alt_screen: bool,
    pub echo_enabled: bool,
    /// Pane application has requested mouse reporting (tmux `#{mouse}`):
    /// wheel input is forwarded to the app instead of tmux copy-mode.
    pub mouse_active: bool,
    /// Pane is sitting in tmux copy-mode (`#{pane_in_mode}`): wheel
    /// reports are consumed by tmux (5 lines/report) no matter what the
    /// app requested, and the first wheel-up no longer pays the
    /// copy-mode entry cost. Polled at ctx cadence (~2s), so the touch
    /// layer treats it as advisory, not exact.
    pub in_copy_mode: bool,
}

impl SessionContext {
    /// True when the pane is sitting at an interactive shell prompt with echo enabled
    /// (never inside vim/htop/less/TUI or a hidden password prompt).
    pub fn is_safe_for_completion(&self) -> bool {
        if self.alt_screen || !self.echo_enabled {
            return false;
        }
        let cmd = self
            .fg_command
            .rsplit('/')
            .next()
            .unwrap_or(&self.fg_command)
            .trim_start_matches('-');
        matches!(cmd, "bash" | "zsh" | "sh" | "dash" | "fish" | "ash" | "ksh")
    }
}

/// Ownership of a session's grid: the connection id of the device the human
/// is operating ("active window"). Only an explicit claim moves it; a closing
/// connection releases it only if it still owns it.
struct ActiveClient(AtomicU64);

impl ActiveClient {
    fn new() -> Self {
        Self(AtomicU64::new(0))
    }

    /// Returns true when the owner changed (0 is not a valid client id).
    fn set(&self, client: u64) -> bool {
        client != 0 && self.0.swap(client, Ordering::SeqCst) != client
    }

    /// Releases ownership when `client` still owns it. Idempotent and
    /// owner-checked, so a late drop from a former owner cannot clear the new
    /// owner's grid.
    fn clear(&self, client: u64) -> bool {
        self.0
            .compare_exchange(client, 0, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    fn get(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

pub struct TerminalSession {
    pub id: String,
    name: RwLock<String>,
    /// Serializes the durable+memory rename transaction (persist tmux attribute,
    /// then commit in memory) so two concurrent renames cannot tear the two
    /// stores apart.
    rename_guard: Mutex<()>,
    name_rev: AtomicU64,
    created_at_ms: u64,
    tmux_socket: Option<String>,
    tmux_session: Option<String>,
    child_pid: Option<u32>,
    fallback_cwd: PathBuf,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    ring: Mutex<SeqRingBuffer>,
    tx: broadcast::Sender<OutputChunk>,
    blocks: Mutex<crate::blocks::BlockTracker>,
    block_tx: broadcast::Sender<crate::blocks::BlockEvent>,
    size: Mutex<(u16, u16)>,
    alive: AtomicBool,
    bracketed_paste: AtomicBool,
    exit_code: Mutex<Option<i32>>,
    clients: AtomicUsize,
    /// Connection id that currently owns this session's grid (the device the
    /// human is operating — see `OP_ACTIVATE`). 0 = nobody declared yet.
    active_client: ActiveClient,
    child_killer: Mutex<Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>>,
    cached_context: RwLock<Option<(Instant, SessionContext)>>,
}

impl TerminalSession {
    pub fn spawn_direct(
        name: String,
        shell: &str,
        cwd: &PathBuf,
        cols: u16,
        rows: u16,
        ring_capacity: usize,
    ) -> Result<Arc<Self>> {
        let id = Uuid::new_v4().simple().to_string()[..12].to_string();
        let created_at_ms = now_ms();

        let mut cmd = CommandBuilder::new(shell);
        if shell.ends_with("bash") || shell.ends_with("zsh") {
            cmd.arg("-l");
        }
        cmd.cwd(cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        if std::env::var("LANG").is_err() {
            cmd.env("LANG", "en_US.UTF-8");
        }

        Self::spawn_pty_command(
            id,
            name,
            created_at_ms,
            None,
            None,
            cwd.clone(),
            cmd,
            cols,
            rows,
            ring_capacity,
            None,
        )
    }

    pub fn spawn_tmux_new(
        socket: &str,
        conf: Option<&Path>,
        name: String,
        shell: &str,
        cwd: &PathBuf,
        cols: u16,
        rows: u16,
        ring_capacity: usize,
    ) -> Result<Arc<Self>> {
        let id = Uuid::new_v4().simple().to_string()[..12].to_string();
        let created_at_ms = now_ms();
        let tmux_name = format!("{TMUX_SESSION_PREFIX}{id}");

        let shell_cmd = crate::shell_init::build_integrated_shell_command(shell);

        ensure_tmux_server(socket, conf);

        let status = tmux_command()
            .args([
                "-L",
                socket,
                "new-session",
                "-d",
                "-s",
                &tmux_name,
                "-x",
                &cols.to_string(),
                "-y",
                &rows.to_string(),
                "-c",
                &cwd.to_string_lossy(),
                &shell_cmd,
            ])
            .env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor")
            .status()
            .context("failed to execute tmux new-session")?;

        if !status.success() {
            bail!("tmux new-session failed with status {status}");
        }

        configure_tmux_session(socket, &tmux_name, &id, &name, created_at_ms);

        Self::attach_tmux(
            socket,
            tmux_name,
            id,
            name,
            created_at_ms,
            cwd.clone(),
            cols,
            rows,
            ring_capacity,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn attach_tmux(
        socket: &str,
        tmux_name: String,
        id: String,
        name: String,
        created_at_ms: u64,
        fallback_cwd: PathBuf,
        cols: u16,
        rows: u16,
        ring_capacity: usize,
        capture_history: bool,
    ) -> Result<Arc<Self>> {
        let initial_seed = if capture_history {
            capture_tmux_pane_history(socket, &tmux_name)
        } else {
            None
        };

        let mut cmd = CommandBuilder::new("tmux");
        cmd.args(["-L", socket, "attach-session", "-t", &tmux_name]);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        if std::env::var("LANG").is_err() {
            cmd.env("LANG", "en_US.UTF-8");
        }

        Self::spawn_pty_command(
            id,
            name,
            created_at_ms,
            Some(socket.to_string()),
            Some(tmux_name),
            fallback_cwd,
            cmd,
            cols,
            rows,
            ring_capacity,
            initial_seed,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_pty_command(
        id: String,
        name: String,
        created_at_ms: u64,
        tmux_socket: Option<String>,
        tmux_session: Option<String>,
        fallback_cwd: PathBuf,
        mut cmd: CommandBuilder,
        cols: u16,
        rows: u16,
        ring_capacity: usize,
        initial_seed: Option<Bytes>,
    ) -> Result<Arc<Self>> {
        // Minimal-supervisor safety: when the server itself runs under systemd or
        // another supervisor that does not export session env, HOME may be unset,
        // which breaks `bash -l` profiles (e.g. `. "$HOME/.cargo/env"` ->
        // `bash: /.cargo/env: No such file or directory`). Fall back to the
        // session cwd, which itself already defaults to the user home.
        if std::env::var_os("HOME").map_or(true, |v| v.is_empty()) {
            cmd.env("HOME", &fallback_cwd);
        }
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("failed to open PTY pair")?;

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .context("failed to spawn PTY command")?;
        let child_pid = child.process_id();
        let killer = child.clone_killer();
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .context("failed to clone PTY reader")?;
        let writer = pair
            .master
            .take_writer()
            .context("failed to take PTY writer")?;

        let (tx, _rx) = broadcast::channel(BROADCAST_CAPACITY);
        let (block_tx, _brx) = broadcast::channel(BROADCAST_CAPACITY);
        let blocks = crate::blocks::BlockTracker::new(fallback_cwd.to_string_lossy().to_string());
        let mut ring = SeqRingBuffer::new(ring_capacity);
        if let Some(seed) = initial_seed {
            if !seed.is_empty() {
                ring.push(seed);
            }
        }

        let session = Arc::new(Self {
            id: id.clone(),
            name: RwLock::new(name),
            rename_guard: Mutex::new(()),
            name_rev: AtomicU64::new(0),
            created_at_ms,
            tmux_socket,
            tmux_session,
            child_pid,
            fallback_cwd,
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            ring: Mutex::new(ring),
            tx,
            blocks: Mutex::new(blocks),
            block_tx,
            size: Mutex::new((cols, rows)),
            alive: AtomicBool::new(true),
            bracketed_paste: AtomicBool::new(false),
            exit_code: Mutex::new(None),
            clients: AtomicUsize::new(0),
            active_client: ActiveClient::new(),
            child_killer: Mutex::new(Some(killer)),
            cached_context: RwLock::new(None),
        });

        let sess_reader = Arc::clone(&session);
        std::thread::Builder::new()
            .name(format!("oterm-pty-{id}"))
            .spawn(move || {
                let mut buf = vec![0u8; PTY_READ_BUF_SIZE];
                let mut bp_tail: Vec<u8> = Vec::with_capacity(16);
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let data = Bytes::copy_from_slice(&buf[..n]);
                            if let Some(bp) = scan_bracketed_paste(&mut bp_tail, &data) {
                                sess_reader.bracketed_paste.store(bp, Ordering::Relaxed);
                            }
                            let end_seq = {
                                let mut ring = sess_reader.ring.lock().unwrap();
                                ring.push(data.clone())
                            };
                            let _ = sess_reader.tx.send(OutputChunk {
                                end_seq,
                                data: data.clone(),
                            });

                            let (cwd_str, git_branch) = {
                                let cached = sess_reader.cached_context.read().unwrap();
                                if let Some((_, ctx)) = cached.as_ref() {
                                    (
                                        ctx.cwd.to_string_lossy().to_string(),
                                        ctx.git_branch.clone(),
                                    )
                                } else {
                                    (
                                        sess_reader.fallback_cwd.to_string_lossy().to_string(),
                                        None,
                                    )
                                }
                            };
                            let block_events = {
                                let mut bt = sess_reader.blocks.lock().unwrap();
                                bt.feed(&data, &cwd_str, git_branch)
                            };
                            for ev in block_events {
                                let _ = sess_reader.block_tx.send(ev);
                            }
                        }
                        Err(e) => {
                            debug!("PTY read ended for session {}: {}", sess_reader.id, e);
                            break;
                        }
                    }
                }

                let code = match child.wait() {
                    Ok(status) => Some(status.exit_code() as i32),
                    Err(_) => None,
                };
                *sess_reader.exit_code.lock().unwrap() = code;
                sess_reader.alive.store(false, Ordering::SeqCst);

                let notice = format!(
                    "\r\n\x1b[38;5;244m[oterm: session ended (code {:?})]\x1b[0m\r\n",
                    code
                );
                let data = Bytes::from(notice);
                let end_seq = {
                    let mut ring = sess_reader.ring.lock().unwrap();
                    ring.push(data.clone())
                };
                let _ = sess_reader.tx.send(OutputChunk { end_seq, data });
                info!("PTY session {} exited with {:?}", sess_reader.id, code);
            })
            .context("failed to spawn PTY reader thread")?;

        info!(
            "attached PTY session {} (tmux={}, {}x{})",
            session.id,
            session.tmux_session.is_some(),
            cols,
            rows
        );
        Ok(session)
    }

    pub fn info(&self) -> SessionInfo {
        let (cols, rows) = *self.size.lock().unwrap();
        let end_seq = self.ring.lock().unwrap().end_seq();
        SessionInfo {
            id: self.id.clone(),
            name: self.name.read().unwrap().clone(),
            name_rev: self.name_rev.load(Ordering::SeqCst),
            cols,
            rows,
            alive: self.alive.load(Ordering::SeqCst),
            exit_code: *self.exit_code.lock().unwrap(),
            created_at_ms: self.created_at_ms,
            clients: self.clients.load(Ordering::SeqCst),
            end_seq,
            active_client: self.active_client.get(),
            active: false,
        }
    }

    /// Renames the session as ONE transaction over two stores:
    ///
    /// ```text
    ///  rename_durable(clean)
    ///    |-- lock rename_guard (serialize concurrent renames)
    ///    |-- 1. write tmux user option @oterm_name   <- durable store
    ///    |        fail  -> return Err, memory NOT touched (no torn state)
    ///    |-- 2. commit in memory + bump name_rev     <- published to clients
    ///    +-- return the canonical SessionInfo
    /// ```
    ///
    /// This is blocking (it shells out to tmux), so async callers must run it on
    /// `spawn_blocking`; doing it inline stalls a tokio worker thread.
    pub fn rename_durable(&self, clean: String) -> Result<SessionInfo> {
        let _tx = self.rename_guard.lock().unwrap();
        self.persist_name(&clean)?;
        Ok(self.commit_name(clean))
    }

    /// Writes the name into tmux user options, which is what
    /// `recover_tmux_sessions` reads back after a server restart. Direct-PTY
    /// sessions have no durable store, so memory is all they have.
    fn persist_name(&self, clean: &str) -> Result<()> {
        let (Some(sock), Some(tname)) = (&self.tmux_socket, &self.tmux_session) else {
            return Ok(());
        };
        let out = tmux_command()
            .args(["-L", sock, "set-option", "-t", tname, "@oterm_name", clean])
            .output()
            .context("failed to run tmux set-option @oterm_name")?;
        if !out.status.success() {
            bail!(
                "tmux set-option @oterm_name failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(())
    }

    fn commit_name(&self, clean: String) -> SessionInfo {
        *self.name.write().unwrap() = clean;
        // Wall-clock based so revisions keep increasing across a process restart
        // (a restarted server re-attaches sessions with revision 0; a counter
        // that reset would make every client treat the new frames as stale).
        let prev = self.name_rev.load(Ordering::SeqCst);
        self.name_rev
            .store(now_ms().max(prev + 1), Ordering::SeqCst);
        self.info()
    }

    pub fn write_input(&self, data: &[u8]) -> Result<()> {
        if !self.alive.load(Ordering::SeqCst) {
            return Ok(());
        }
        let mut writer = self.writer.lock().unwrap();
        writer.write_all(data)?;
        writer.flush()?;
        Ok(())
    }

    /// Resizes the pane. Returns `true` when the grid actually changed, so the
    /// caller can broadcast the new geometry to every other client.
    ///
    /// For tmux-backed sessions we also invoke `tmux resize-window` synchronously
    /// after updating the PTY winsize so any immediate `capture-pane` snapshot
    /// is guaranteed to be laid out at the new `(cols, rows)` instead of racing
    /// with async SIGWINCH delivery.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<bool> {
        let cols = cols.clamp(2, 1000);
        let rows = rows.clamp(1, 500);
        {
            let mut size = self.size.lock().unwrap();
            if *size == (cols, rows) {
                return Ok(false);
            }
            *size = (cols, rows);
        }
        {
            let master = self.master.lock().unwrap();
            master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| anyhow!("PTY resize failed: {e}"))?;
        }
        if let (Some(sock), Some(tname)) = (&self.tmux_socket, &self.tmux_session) {
            let _ = tmux_command()
                .args([
                    "-L",
                    sock,
                    "resize-window",
                    "-t",
                    tname,
                    "-x",
                    &cols.to_string(),
                    "-y",
                    &rows.to_string(),
                ])
                .status();
        }
        Ok(true)
    }

    /// Subscribe to live output BEFORE taking a snapshot to guarantee zero gaps.
    pub fn subscribe_and_slice(&self, last_seq: u64) -> (broadcast::Receiver<OutputChunk>, ReplaySlice) {
        let rx = self.tx.subscribe();
        let slice = self.ring.lock().unwrap().slice_from(last_seq);
        (rx, slice)
    }

    pub fn subscribe_blocks(
        &self,
    ) -> (
        broadcast::Receiver<crate::blocks::BlockEvent>,
        crate::blocks::BlockSyncPayload,
    ) {
        let rx = self.block_tx.subscribe();
        let snap = self.blocks.lock().unwrap().snapshot(&self.id);
        (rx, snap)
    }

    pub fn block_snapshot(&self) -> crate::blocks::BlockSyncPayload {
        self.blocks.lock().unwrap().snapshot(&self.id)
    }

    pub fn slice_from(&self, last_seq: u64) -> ReplaySlice {
        self.ring.lock().unwrap().slice_from(last_seq)
    }

    /// Capture a clean, collapsed visible screen + recent scrollback snapshot directly from tmux
    /// with exact cursor alignment. Collapses megabytes of intermediate TUI/progress redraws
    /// into ~15-35 KiB so unlock/reconnect converges to the latest screen state instantaneously.
    pub fn capture_fast_snapshot(&self, max_history: usize) -> Option<Bytes> {
        let (sock, tname) = (self.tmux_socket.as_deref()?, self.tmux_session.as_deref()?);
        let bp = self.bracketed_paste.load(Ordering::Relaxed);
        capture_tmux_pane_snapshot(sock, tname, max_history, bp)
    }

    pub fn capture_full_snapshot(&self) -> Option<Bytes> {
        // 8000 lines matches the client's local scrollback depth (mobile
        // xterm scrollback is 8000), so a phone can finger-scroll the
        // already-downloaded buffer natively — no server round-trip per
        // swipe — and only reaches the tmux wheel hand-off past line ~8000
        // of history. Measured on real panes: ~360-400 KiB with escapes,
        // paid once per attach (and then served from the IndexedDB cache),
        // versus 70-115 KiB for the old 1500-line snapshot.
        self.capture_fast_snapshot(8000)
    }

    /// True when the session is tmux-backed, i.e. can be re-rendered per client.
    pub fn can_render_per_client(&self) -> bool {
        self.tmux_socket.is_some() && self.tmux_session.is_some()
    }

    /// Logical (un-wrapped) lines with escapes, newest last.
    ///
    /// `tmux capture-pane -J` joins the rows tmux wrapped back into the logical
    /// lines the program actually printed, which is what makes a re-wrap at a
    /// *different* width faithful: re-splitting the pane's own wrapped rows would
    /// break every long line into its chunks. Escapes are kept (`-e`) so a mirror
    /// client still gets colours and attributes; the re-wrap is SGR-aware.
    pub fn capture_logical_lines(&self, max_history: usize) -> Option<Vec<String>> {
        let (sock, tname) = (self.tmux_socket.as_deref()?, self.tmux_session.as_deref()?);
        let mut cmd = tmux_command();
        cmd.args(["-L", sock, "capture-pane", "-p", "-e", "-J"]);
        // 0 = visible screen only. A diff frame wants exactly that: a sliding
        // `-S` window makes the captured list change in length as output flows,
        // which defeats "the screen only moved up" detection and with it the
        // mirror client's scrollback.
        if max_history > 0 {
            cmd.args(["-S", &format!("-{max_history}")]);
        }
        let out = cmd.args(["-t", tname]).output().ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let mut lines: Vec<String> = text.split('\n').map(|l| l.to_string()).collect();
        if lines.last().map(|l| l.is_empty()).unwrap_or(false) {
            lines.pop();
        }
        if lines.is_empty() {
            return None;
        }
        Some(lines)
    }

    pub fn inc_clients(&self) {
        self.clients.fetch_add(1, Ordering::SeqCst);
    }

    pub fn dec_clients(&self) {
        self.clients.fetch_sub(1, Ordering::SeqCst);
    }

    pub fn client_count(&self) -> usize {
        self.clients.load(Ordering::SeqCst)
    }

    /// Marks `client` as the active window (the grid baseline).
    pub fn set_active_client(&self, client: u64) -> bool {
        self.active_client.set(client)
    }

    /// Releases ownership if `client` still owns it (connection closed).
    pub fn clear_active_client(&self, client: u64) -> bool {
        self.active_client.clear(client)
    }

    pub fn active_client(&self) -> u64 {
        self.active_client.get()
    }

    /// Return cached shell context if fresh (within CONTEXT_CACHE_TTL), otherwise probe live.
    /// Avoids spawning a `tmux display-message` subprocess on every autocomplete keystroke.
    pub fn inspect_context_cached(&self) -> SessionContext {
        if let Ok(guard) = self.cached_context.read() {
            if let Some((ts, ref ctx)) = *guard {
                if ts.elapsed() < CONTEXT_CACHE_TTL {
                    return ctx.clone();
                }
            }
        }
        self.inspect_context()
    }

    /// Invalidate cached context (e.g., when Enter/Ctrl+C is pressed) so next probe refreshes immediately.
    pub fn invalidate_context_cache(&self) {
        if let Ok(mut guard) = self.cached_context.write() {
            *guard = None;
        }
    }

    /// Inspect live shell context (cwd, foreground process, alt-screen, termios ECHO)
    /// for safe, zero-hallucination autocomplete.
    pub fn inspect_context(&self) -> SessionContext {
        let ctx = self.inspect_context_uncached();
        if let Ok(mut guard) = self.cached_context.write() {
            *guard = Some((Instant::now(), ctx.clone()));
        }
        ctx
    }

    fn inspect_context_uncached(&self) -> SessionContext {
        if let (Some(sock), Some(tname)) = (&self.tmux_socket, &self.tmux_session) {
            if let Some(ctx) = inspect_tmux_context(sock, tname) {
                return ctx;
            }
        }
        if let Some(pid) = self.child_pid {
            let cwd = std::fs::read_link(format!("/proc/{pid}/cwd"))
                .unwrap_or_else(|_| self.fallback_cwd.clone());
            let fg_command = std::fs::read_to_string(format!("/proc/{pid}/comm"))
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|_| "bash".to_string());
            let git_branch = read_git_branch(&cwd);
            return SessionContext {
                cwd,
                fg_command,
                git_branch,
                alt_screen: false,
                echo_enabled: true,
                mouse_active: false,
                in_copy_mode: false,
            };
        }
        let git_branch = read_git_branch(&self.fallback_cwd);
        SessionContext {
            cwd: self.fallback_cwd.clone(),
            fg_command: "bash".to_string(),
            git_branch,
            alt_screen: false,
            echo_enabled: true,
            mouse_active: false,
            in_copy_mode: false,
        }
    }

    pub fn kill(&self) {
        if let (Some(sock), Some(tname)) = (&self.tmux_socket, &self.tmux_session) {
            let _ = tmux_command()
                .args(["-L", sock, "kill-session", "-t", tname])
                .status();
        }
        if let Some(mut killer) = self.child_killer.lock().unwrap().take() {
            if let Err(e) = killer.kill() {
                warn!("failed to kill session {}: {}", self.id, e);
            }
        }
        self.alive.store(false, Ordering::SeqCst);
    }
}

pub struct SessionManager {
    sessions: RwLock<HashMap<String, Arc<TerminalSession>>>,
    order: RwLock<Vec<String>>,
    shell: String,
    cwd: PathBuf,
    ring_capacity: usize,
    max_sessions: usize,
    tmux_socket: Option<String>,
    /// Project-level tmux config applied when oterm has to start the server.
    tmux_conf: Option<PathBuf>,
    counter: AtomicUsize,
}

impl SessionManager {
    pub fn new(
        shell: String,
        cwd: PathBuf,
        ring_capacity: usize,
        max_sessions: usize,
        tmux_socket: Option<String>,
        tmux_conf: Option<PathBuf>,
    ) -> Self {
        let active_tmux = tmux_socket.filter(|_| is_tmux_available());
        if let Some(ref sock) = active_tmux {
            info!("tmux persistence backend enabled (socket={sock})");
        } else {
            info!("tmux unavailable or disabled; using direct PTY sessions");
        }

        let mgr = Self {
            sessions: RwLock::new(HashMap::new()),
            order: RwLock::new(Vec::new()),
            shell,
            cwd,
            ring_capacity,
            max_sessions,
            tmux_socket: active_tmux,
            tmux_conf,
            counter: AtomicUsize::new(1),
        };
        mgr.recover_tmux_sessions();
        mgr
    }

    /// Re-discover and re-attach any surviving `oterm_*` tmux sessions after a server restart.
    fn recover_tmux_sessions(&self) {
        let Some(ref sock) = self.tmux_socket else {
            return;
        };
        let output = match tmux_command()
            .args([
                "-L",
                sock,
                "list-sessions",
                "-F",
                "#{session_name}\t#{@oterm_id}\t#{@oterm_name}\t#{@oterm_created_ms}\t#{window_width}\t#{window_height}",
            ])
            .output()
        {
            Ok(out) if out.status.success() => out,
            _ => return,
        };

        let text = String::from_utf8_lossy(&output.stdout);
        let mut recovered = 0usize;
        for line in text.lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() < 6 {
                continue;
            }
            let tmux_name = parts[0].trim();
            if !tmux_name.starts_with(TMUX_SESSION_PREFIX) {
                continue;
            }
            let id = if !parts[1].trim().is_empty() {
                parts[1].trim().to_string()
            } else {
                tmux_name.trim_start_matches(TMUX_SESSION_PREFIX).to_string()
            };
            let name = if !parts[2].trim().is_empty() {
                parts[2].trim().to_string()
            } else {
                format!("term-{}", recovered + 1)
            };
            let created_at_ms = parts[3].trim().parse::<u64>().unwrap_or_else(|_| now_ms());
            let cols = parts[4].trim().parse::<u16>().unwrap_or(120).clamp(2, 1000);
            let rows = parts[5].trim().parse::<u16>().unwrap_or(36).clamp(1, 500);

            configure_tmux_session(sock, tmux_name, &id, &name, created_at_ms);

            match TerminalSession::attach_tmux(
                sock,
                tmux_name.to_string(),
                id.clone(),
                name,
                created_at_ms,
                self.cwd.clone(),
                cols,
                rows,
                self.ring_capacity,
                true,
            ) {
                Ok(sess) => {
                    self.sessions.write().unwrap().insert(id.clone(), sess);
                    self.order.write().unwrap().push(id);
                    recovered += 1;
                }
                Err(e) => {
                    warn!("failed to reattach tmux session {tmux_name}: {e}");
                }
            }
        }
        if recovered > 0 {
            self.counter.fetch_add(recovered, Ordering::SeqCst);
            info!("recovered {recovered} persistent tmux session(s)");
        }
    }

    pub fn list(&self) -> Vec<SessionInfo> {
        let sessions = self.sessions.read().unwrap();
        let order = self.order.read().unwrap();
        order
            .iter()
            .filter_map(|id| sessions.get(id).map(|s| s.info()))
            .collect()
    }

    pub fn get(&self, id: &str) -> Option<Arc<TerminalSession>> {
        self.sessions.read().unwrap().get(id).cloned()
    }

    pub fn create(
        &self,
        name: Option<String>,
        cols: u16,
        rows: u16,
    ) -> Result<Arc<TerminalSession>> {
        {
            let sessions = self.sessions.read().unwrap();
            if sessions.len() >= self.max_sessions {
                bail!("maximum session limit ({}) reached", self.max_sessions);
            }
        }
        let n = self.counter.fetch_add(1, Ordering::SeqCst);
        let session_name = name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("term-{n}"));
        let cols = cols.clamp(2, 1000);
        let rows = rows.clamp(1, 500);

        let session = if let Some(ref sock) = self.tmux_socket {
            match TerminalSession::spawn_tmux_new(
                sock,
                self.tmux_conf.as_deref(),
                session_name.clone(),
                &self.shell,
                &self.cwd,
                cols,
                rows,
                self.ring_capacity,
            ) {
                Ok(s) => s,
                Err(e) => {
                    warn!("tmux spawn failed ({e}); falling back to direct PTY");
                    TerminalSession::spawn_direct(
                        session_name,
                        &self.shell,
                        &self.cwd,
                        cols,
                        rows,
                        self.ring_capacity,
                    )?
                }
            }
        } else {
            TerminalSession::spawn_direct(
                session_name,
                &self.shell,
                &self.cwd,
                cols,
                rows,
                self.ring_capacity,
            )?
        };

        let id = session.id.clone();
        self.sessions
            .write()
            .unwrap()
            .insert(id.clone(), Arc::clone(&session));
        self.order.write().unwrap().push(id);
        Ok(session)
    }

    pub fn ensure_default(&self) -> Result<Vec<SessionInfo>> {
        let existing = self.list();
        if !existing.is_empty() {
            return Ok(existing);
        }
        let _ = self.create(Some("main".to_string()), 120, 36)?;
        Ok(self.list())
    }

    pub fn delete(&self, id: &str) -> bool {
        let removed = self.sessions.write().unwrap().remove(id);
        self.order.write().unwrap().retain(|x| x != id);
        if let Some(sess) = removed {
            sess.kill();
            true
        } else {
            false
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn is_tmux_available() -> bool {
    tmux_command()
        .arg("-V")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn shell_escape(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Canonicalizes a user-supplied session name:
///
/// * drops control characters (`\u{0}`..`\u{1f}`, DEL) — they would corrupt the
///   tmux `-F` format string and the tab title;
/// * collapses whitespace runs into single spaces (tmux `-F` output is
///   tab-separated, so raw tabs are unrepresentable anyway);
/// * caps the length at [`MAX_SESSION_NAME_CHARS`] chars;
/// * returns `None` when nothing usable is left (empty / whitespace only).
///
/// The client mirrors this normalization, but the server stays authoritative:
/// the canonical name is what comes back in the rename response.
pub fn normalize_session_name(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len().min(MAX_SESSION_NAME_CHARS * 4));
    let mut pending_space = false;
    for ch in raw.chars() {
        if ch.is_control() {
            continue;
        }
        if ch.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if out.chars().count() >= MAX_SESSION_NAME_CHARS {
            break;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    let trimmed = out.trim_end();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Ensures the tmux server for `socket` exists, applying the **project-level**
/// config file only when this call actually starts a new server.
///
/// ```text
///  first session after boot          later sessions / oterm upgrades
///  ---------------------------------  --------------------------------------
///  tmux -L <sock> -f <conf> start-server   tmux -L <sock> start-server  (no-op)
///        |                                   |
///        +--> config comes from the file      +--> never re-applies options
///             (single source of truth)             (a live server is owned by
///                                                   the ops unit, not by oterm)
/// ```
///
/// Isolation contract: oterm never mutates server options and never runs
/// `kill-server`, so restarting/upgrading oterm cannot change or destroy the
/// sessions it did not create. Server options live in `/etc/oterm/tmux.conf`
/// (repo: `deploy/oterm.tmux.conf`) and are applied by the `oterm-tmux@` unit or
/// by this bootstrap on a cold start.
fn ensure_tmux_server(socket: &str, conf: Option<&Path>) {
    let mut cmd = tmux_command();
    cmd.args(["-L", socket]);
    let conf = conf.filter(|p| p.is_file());
    if let Some(conf) = conf {
        cmd.arg("-f").arg(conf);
    }
    // Probe without touching anything: `list-sessions` fails with
    // "no server running on <socket>" when the server is down, and with
    // "no sessions" when it is up but empty.
    let running = tmux_command()
        .args(["-L", socket, "list-sessions"])
        .output()
        .map(|o| {
            !String::from_utf8_lossy(&o.stderr)
                .to_ascii_lowercase()
                .contains("no server running")
        })
        .unwrap_or(false);
    let status = cmd.arg("start-server").status();
    match status {
        Ok(st) if st.success() => {
            if !running {
                info!(
                    "started tmux server socket={socket} conf={}",
                    conf.map(|p| p.display().to_string())
                        .unwrap_or_else(|| "<built-in defaults>".to_string())
                );
            }
        }
        Ok(st) => warn!("tmux start-server (socket={socket}) exited with {st}"),
        Err(e) => warn!("failed to start tmux server (socket={socket}): {e}"),
    }
}

/// Writes only the per-session metadata oterm needs to recover its own sessions
/// (`@oterm_id` / `@oterm_name` / `@oterm_created_ms`).
///
/// Every other setting (status bar, history limit, mouse/scroll behaviour,
/// terminal-overrides, extended keys) is project-level config in
/// `deploy/oterm.tmux.conf`. Keeping them out of oterm means an upgrade cannot
/// silently change or reset the configuration of sessions that are already
/// running.
fn configure_tmux_session(socket: &str, tmux_name: &str, id: &str, name: &str, created_at_ms: u64) {
    let created_str = created_at_ms.to_string();
    let session_opts: &[(&str, &str)] = &[
        ("@oterm_id", id),
        ("@oterm_name", name),
        ("@oterm_created_ms", &created_str),
    ];
    for (k, v) in session_opts {
        let _ = tmux_command()
            .args(["-L", socket, "set-option", "-t", tmux_name, k, v])
            .status();
    }
}

fn capture_tmux_pane_history(socket: &str, tmux_name: &str) -> Option<Bytes> {
    capture_tmux_pane_snapshot(socket, tmux_name, 5000, false)
}

/// Scans a streaming PTY output chunk (preserving a small tail across chunk
/// boundaries) for DEC private mode 2004 (`\x1b[?2004h` / `\x1b[?2004l`).
/// Returns `Some(true/false)` reflecting the last toggle seen in this chunk.
fn scan_bracketed_paste(tail: &mut Vec<u8>, chunk: &[u8]) -> Option<bool> {
    const ENABLE: &[u8] = b"\x1b[?2004h";
    const DISABLE: &[u8] = b"\x1b[?2004l";
    let mut combined = Vec::with_capacity(tail.len() + chunk.len());
    combined.extend_from_slice(tail);
    combined.extend_from_slice(chunk);

    let mut result = None;
    let mut i = 0;
    while i + 8 <= combined.len() {
        let win = &combined[i..i + 8];
        if win == ENABLE {
            result = Some(true);
            i += 8;
        } else if win == DISABLE {
            result = Some(false);
            i += 8;
        } else {
            i += 1;
        }
    }

    tail.clear();
    let keep = combined.len().min(7);
    tail.extend_from_slice(&combined[combined.len() - keep..]);
    result
}

fn capture_tmux_pane_snapshot(
    socket: &str,
    tmux_name: &str,
    max_history: usize,
    bracketed_paste: bool,
) -> Option<Bytes> {
    // One round-trip also carries the terminal-mode flags the snapshot cannot
    // express: a collapsed snapshot is *content only*, so without this preamble
    // the browser client would silently lose mouse tracking, bracketed paste and
    // application cursor keys on every attach/reconnect.
    let meta = tmux_command()
        .args([
            "-L",
            socket,
            "display-message",
            "-p",
            "-t",
            tmux_name,
            "#{pane_height}\t#{cursor_x}\t#{cursor_y}\t#{alternate_on}\t#{mouse_standard_flag}\t#{mouse_button_flag}\t#{mouse_all_flag}\t#{mouse_utf8_flag}\t#{mouse_sgr_flag}\t#{bracketed_paste_flag}\t#{keypad_cursor_flag}\t#{keypad_flag}\t#{cursor_flag}",
        ])
        .output()
        .ok()?;
    let flags: Vec<String> = if meta.status.success() {
        String::from_utf8_lossy(&meta.stdout)
            .trim_end_matches('\n')
            .split('\t')
            .map(|f| f.trim().to_string())
            .collect()
    } else {
        Vec::new()
    };
    let flag = |i: usize| flags.get(i).map(|v| v == "1").unwrap_or(false);
    let (pane_h, cursor_x, cursor_y, alt_on) = (
        flags
            .first()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(24)
            .max(1),
        flags.get(1).and_then(|v| v.parse::<usize>().ok()).unwrap_or(0),
        flags.get(2).and_then(|v| v.parse::<usize>().ok()).unwrap_or(0),
        flag(3),
    );

    let start_arg = if alt_on {
        "0".to_string()
    } else {
        format!("-{max_history}")
    };

    let out = tmux_command()
        .args([
            "-L",
            socket,
            "capture-pane",
            "-p",
            "-e",
            "-S",
            &start_arg,
            "-t",
            tmux_name,
        ])
        .output()
        .ok()?;
    if !out.status.success() || out.stdout.is_empty() {
        return None;
    }

    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    if lines.is_empty() {
        return None;
    }

    // Drop leading completely empty lines only if they came before actual content
    let first_non_empty = lines.iter().position(|l| !l.trim().is_empty()).unwrap_or(0);
    // Always preserve at least the visible pane_h rows at the bottom
    let keep_from = first_non_empty.min(lines.len().saturating_sub(pane_h));
    let slice = &lines[keep_from..];

    let mut rendered = String::with_capacity(out.stdout.len() + 64);
    for (i, line) in slice.iter().enumerate() {
        if i > 0 {
            rendered.push_str("\r\n");
        }
        rendered.push_str(line);
    }
    // Reset attributes and align cursor to exact tmux pane cursor position
    rendered.push_str("\x1b[0m");
    let bottom_row = pane_h.saturating_sub(1);
    if cursor_y < bottom_row {
        let up = bottom_row - cursor_y;
        rendered.push_str(&format!("\x1b[{up}A"));
    }
    rendered.push_str(&format!("\x1b[{}G", cursor_x + 1));
    rendered.push_str(&terminal_mode_preamble(socket, tmux_name, &flag, bracketed_paste));

    Some(Bytes::from(rendered))
}

/// Replays the terminal modes that a collapsed snapshot cannot carry.
///
/// `tmux capture-pane` returns *content*, not control state. Without this the
/// client's `term.reset()` (fullReset path) leaves xterm in "no mouse tracking",
/// so wheel/touch never produce mouse reports, tmux never enters copy-mode and
/// the pane history is unreachable — the "cannot scroll on a phone" bug.
///
/// When the session has `mouse on` (project config), tmux itself enables
/// 1000/1002/1006 on every client, so we mirror exactly that; otherwise we
/// forward whatever the pane application asked for.
fn terminal_mode_preamble(
    socket: &str,
    tmux_name: &str,
    flag: &dyn Fn(usize) -> bool,
    bracketed_paste: bool,
) -> String {
    let mut modes = String::with_capacity(48);
    if tmux_option_is(socket, tmux_name, "mouse", "on") {
        modes.push_str("\x1b[?1000h\x1b[?1002h\x1b[?1006h");
    } else {
        if flag(4) {
            modes.push_str("\x1b[?1000h");
        }
        if flag(5) {
            modes.push_str("\x1b[?1002h");
        }
        if flag(6) {
            modes.push_str("\x1b[?1003h");
        }
        if flag(7) {
            modes.push_str("\x1b[?1005h");
        }
        if flag(8) {
            modes.push_str("\x1b[?1006h");
        }
    }
    // Bracketed paste keeps multi-line pastes atomic (\x1b[200~...\x1b[201~).
    // tmux has no reliable format flag for mode 2004, so we combine the flag
    // with the PTY stream tracker (`bracketed_paste`).
    if bracketed_paste || flag(9) {
        modes.push_str("\x1b[?2004h");
    }
    // Application cursor keys / application keypad, as requested by the pane.
    if flag(10) {
        modes.push_str("\x1b[?1h");
    }
    if flag(11) {
        modes.push_str("\x1b=");
    }
    // cursor_flag == 1 means "cursor visible"; tmux resets it to hidden for
    // full-screen apps, which must survive the snapshot too.
    if !flag(12) {
        modes.push_str("\x1b[?25l");
    }
    modes
}

/// Reads a session option with a global fallback (`show-options -t` is empty when
/// the session inherits it). Returns false on any error / older tmux.
fn tmux_option_is(socket: &str, tmux_name: &str, option: &str, expected: &str) -> bool {
    for scope in ["-t", "-g"] {
        let mut args = vec!["-L", socket, "show-options", scope];
        if scope == "-t" {
            args.push(tmux_name);
        }
        args.extend_from_slice(&["-v", option]);
        if let Ok(out) = tmux_command().args(&args).output() {
            if out.status.success() {
                let v = String::from_utf8_lossy(&out.stdout);
                let v = v.trim();
                if !v.is_empty() {
                    return v == expected;
                }
            }
        }
    }
    false
}

fn inspect_tmux_context(socket: &str, tmux_name: &str) -> Option<SessionContext> {
    let out = tmux_command()
        .args([
            "-L",
            socket,
            "display-message",
            "-p",
            "-t",
            tmux_name,
            "#{pane_current_command}\t#{pane_current_path}\t#{alternate_on}\t#{pane_tty}\t#{mouse}\t#{pane_in_mode}",
        ])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout);
    let parts: Vec<&str> = line.trim_end_matches('\n').split('\t').collect();
    if parts.len() < 4 {
        return None;
    }
    let fg_command = parts[0].trim().to_string();
    let cwd = PathBuf::from(parts[1].trim());
    let mut alt_screen = parts[2].trim() == "1";
    let mouse_active = parts.get(4).map(|p| p.trim() == "1").unwrap_or(false);
    let in_copy_mode = parts.get(5).map(|p| p.trim() == "1").unwrap_or(false);
    let pane_tty = parts[3].trim();
    let base_cmd = fg_command
        .rsplit('/')
        .next()
        .unwrap_or(&fg_command)
        .trim_start_matches('-');
    let is_shell = matches!(base_cmd, "bash" | "zsh" | "sh" | "dash" | "fish" | "ash" | "ksh");
    let (echo_enabled, raw_tui) = check_tty_mode(pane_tty, is_shell).unwrap_or((true, false));
    if raw_tui {
        // Non-shell foreground process running in raw/non-canonical mode (e.g.
        // Claude Code, Codex, Gemini CLI, OpenCode, Ink/Bubbletea/Ratatui TUIs,
        // fzf, less, vim). Treat as interactive TUI so Block Mode hands off cleanly.
        alt_screen = true;
    }
    let git_branch = read_git_branch(&cwd);

    Some(SessionContext {
        cwd,
        fg_command,
        git_branch,
        alt_screen,
        echo_enabled,
        mouse_active,
        in_copy_mode,
    })
}

fn read_git_branch(start: &std::path::Path) -> Option<String> {
    let mut cur = Some(start);
    while let Some(dir) = cur {
        let dot_git = dir.join(".git");
        let head_path = if dot_git.is_dir() {
            Some(dot_git.join("HEAD"))
        } else if dot_git.is_file() {
            std::fs::read_to_string(&dot_git).ok().and_then(|c| {
                c.trim().strip_prefix("gitdir:").map(|rel| {
                    let p = PathBuf::from(rel.trim());
                    if p.is_absolute() {
                        p.join("HEAD")
                    } else {
                        dir.join(p).join("HEAD")
                    }
                })
            })
        } else {
            None
        };
        if let Some(hp) = head_path {
            if let Ok(head) = std::fs::read_to_string(hp) {
                let h = head.trim();
                if let Some(branch) = h.strip_prefix("ref: refs/heads/") {
                    return Some(branch.to_string());
                }
                if h.len() >= 7 {
                    return Some(h[..7].to_string());
                }
            }
            return None;
        }
        cur = dir.parent();
    }
    None
}

fn check_tty_mode(tty_path: &str, is_shell: bool) -> Option<(bool, bool)> {
    if tty_path.is_empty() {
        return None;
    }
    let file = OpenOptions::new().read(true).open(tty_path).ok()?;
    let mut termios: libc::termios = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::tcgetattr(file.as_raw_fd(), &mut termios) };
    if rc == 0 {
        let icanon = (termios.c_lflag & libc::ICANON) != 0;
        let echo = (termios.c_lflag & libc::ECHO) != 0;
        // Interactive shells (GNU Readline / ZLE) run in non-canonical mode with
        // ECHO off because they echo characters themselves. Password prompts
        // (sudo, read -s, passwd) use canonical mode with ECHO off.
        // Non-shell foreground processes with ICANON off are raw-mode TUIs /
        // interactive Agent CLIs (Claude Code, Codex, Gemini CLI, Ink, etc.).
        let echo_enabled = !(icanon && !echo);
        let raw_tui = !is_shell && !icanon;
        Some((echo_enabled, raw_tui))
    } else {
        None
    }
}

/// Best-effort home directory for the current uid, without external crates.
fn passwd_home() -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    let uid = std::fs::metadata("/proc/self").ok()?.uid();
    let passwd = std::fs::read_to_string("/etc/passwd").ok()?;
    for line in passwd.lines() {
        let fields: Vec<&str> = line.split(':').collect();
        if fields.len() >= 6 && fields[2].parse::<u32>().ok() == Some(uid) && !fields[5].is_empty() {
            return Some(PathBuf::from(fields[5]));
        }
    }
    None
}

/// Build a `tmux` command with a guaranteed-sane environment.
///
/// Supervisors (systemd, CI containers) may run oterm without HOME. The tmux
/// server inherits the environment of the client that first started it and
/// hands it to every pane shell, so a HOME-less client yields `bash -l` panes
/// with an empty `$HOME` (breaks profile scripts like `. "$HOME/.cargo/env"`).
fn tmux_command() -> Command {
    let mut c = Command::new("tmux");
    c.env("TERM", "xterm-256color");
    c.env("COLORTERM", "truecolor");
    if std::env::var_os("HOME").map_or(true, |v| v.is_empty()) {
        let home = passwd_home().unwrap_or_else(|| PathBuf::from("/root"));
        c.env("HOME", home);
    }
    c
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_trims_and_collapses_whitespace() {
        assert_eq!(normalize_session_name("  web  dev \t ").as_deref(), Some("web dev"));
    }

    #[test]
    fn normalize_rejects_empty_and_control_only() {
        assert_eq!(normalize_session_name(""), None);
        assert_eq!(normalize_session_name("   \t\n "), None);
        assert_eq!(normalize_session_name("\u{7}\u{1b}\u{0}\u{7f}"), None);
    }

    #[test]
    fn normalize_strips_control_chars_instead_of_failing() {
        // A pasted escape/ANSI sequence must not reach tmux's -F format output.
        assert_eq!(
            normalize_session_name("api\u{1b}[0m service\u{0}").as_deref(),
            Some("api[0m service")
        );
    }

    #[test]
    fn normalize_caps_at_char_boundary() {
        let long = "长".repeat(80);
        let out = normalize_session_name(&long).unwrap();
        assert_eq!(out.chars().count(), MAX_SESSION_NAME_CHARS);
        // Char-based, not byte-based: 48 CJK chars are 144 bytes but valid UTF-8.
        assert_eq!(out.len(), MAX_SESSION_NAME_CHARS * 3);
    }

    #[test]
    fn scan_bracketed_paste_handles_split_chunks() {
        let mut tail = Vec::new();
        assert_eq!(scan_bracketed_paste(&mut tail, b"hello \x1b[?20"), None);
        assert_eq!(scan_bracketed_paste(&mut tail, b"04h world"), Some(true));
        assert_eq!(scan_bracketed_paste(&mut tail, b"still on"), None);
        assert_eq!(scan_bracketed_paste(&mut tail, b"\x1b[?2004"), None);
        assert_eq!(scan_bracketed_paste(&mut tail, b"l done"), Some(false));
    }

    #[test]
    fn normalize_caps_after_collapsing_spaces() {
        let raw = format!("{}   tail", "a".repeat(MAX_SESSION_NAME_CHARS));
        let out = normalize_session_name(&raw).unwrap();
        assert_eq!(out.chars().count(), MAX_SESSION_NAME_CHARS);
        assert!(!out.ends_with(' '));
    }

    #[test]
    fn active_client_moves_only_on_claim_and_clears_only_for_its_owner() {
        let owner = ActiveClient::new();
        // 0 is not a valid client id: it can never become the owner.
        assert!(!owner.set(0));
        assert_eq!(owner.get(), 0);
        assert!(owner.set(1));
        // Re-claiming while owning is not a change (no broadcast storm).
        assert!(!owner.set(1));
        // A new device's claim moves ownership.
        assert!(owner.set(2));
        assert_eq!(owner.get(), 2);
        // A stale drop from the former owner must not free the new owner's grid.
        assert!(!owner.clear(1));
        assert_eq!(owner.get(), 2);
        assert!(owner.clear(2));
        assert_eq!(owner.get(), 0);
    }
}
