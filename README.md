# oterm — Online Terminal

A state-of-the-art, single-binary Rust web terminal with **server-bound TOTP authentication**, **5-minute sliding idle auto-lock (auto-renews while active) without disrupting running PTYs**, **resumable monotonic-sequence binary WebSocket streaming**, and desktop + mobile terminal ergonomics.

## Architecture

```text
[ Browser: xterm.js v5 + WebGL + Unicode11 + Fit + Search + Mobile Bar ]
         |
         |  HTTPS / WSS  (Binary Multiplexed Protocol v1 + 20s Keepalive)
         v
[ oterm (Single Rust Binary: Axum + Tokio + Embedded Assets) ]
  |-- AuthManager (Server-side RFC 6238 TOTP, 5-min Sliding Idle TTL, Replay & Rate Guard)
  |-- SessionManager (Multi-tab Persistent PTYs via portable-pty)
  `-- SeqRingBuffer (4 MiB/session monotonic byte offset cache for delta resume)
```

## Key Features

- **Server-Side OTP Binding Only**: TOTP secret is generated and stored exclusively on the server (`0600`) via `oterm otp init`. There is no web enrollment endpoint.
- **5-Minute Sliding Idle Lock, Zero PTY Disruption**: User operations (terminal input, UI clicks/scrolling/touch/search, tab actions) automatically renew the 5-minute lock timer (`--auth-ttl 1800`), while passive heartbeats (`PING`) and PTY output (`ACK`) do not prevent idle locking. After 5 minutes of inactivity, the server sends an `AUTH_LOCK` frame and closes the WebSocket (`4401`). The browser displays a glassmorphism OTP unlock overlay **without clearing the terminal canvas**, while the server keeps all PTYs alive and buffers output into the 4 MiB ring buffer. Re-entering OTP resumes seamlessly from the exact `last_seq` byte offset.
- **Binary Multiplexed Wire Protocol**:
  - `0x01 INPUT` / `0x02 RESIZE` / `0x03 ACK` / `0x04 PING` / `0x05 ATTACH` / `0x06 ACTIVITY`
  - `0x11 OUTPUT` / `0x12 SNAPSHOT` / `0x13 PONG` / `0x14 SESSION` / `0x15 AUTH_LOCK` / `0x16 ERROR`
- **Application-Layer Flow Control**: Client sends `ACK(seq)` inside `xterm.write()` completion callbacks; server enforces a 256 KiB in-flight window so high-throughput output (`cat huge.log`, AI CLIs) never freezes the browser.
- **Keepalive & Network Roaming**: 20-second `PING`/`PONG` heartbeat (with RTT display and Cloudflare 100s WS idle timeout protection), exponential backoff reconnect, and instant wakeup on `online` / `visibilitychange`.
- **SOTA Terminal UX**:
  - GPU-accelerated rendering on desktop (WebGL, automatic fallback on context loss) and the exact DOM renderer on touch devices (`?gl=1` / `?gl=0` overrides): phones get stable glyph metrics, no GPU stall on every swipe.
  - Multi-session tab bar with double-click rename and kill on desktop; on phones the tab strip collapses into a single **session pill** that opens a full-width bottom-sheet switcher (per-session status, rename, close, `+ New`) instead of a 10-px horizontal scroll window.
  - Resize is negotiated once per real grid change; `visualViewport` scroll/resize events are coalesced into one rAF, so opening the keyboard or swiping does not reflow the PTY on every event.
  - Scrollback search (`Ctrl+Shift+F`, regex + case-sensitive), smart copy/paste (`Ctrl+C` copies when text is selected, bracketed paste on `Ctrl+Shift+V`), font zoom (`Ctrl+`/`Ctrl-`/`Ctrl+0`), 5 themes.
  - **Touch scrolling that feels native (local-first)**: with `mouse on` in the project tmux config, xterm is in mouse-tracking mode and a finger swipe would otherwise do nothing (a real swipe left `#{pane_in_mode}` at 0). Converting every swipe into SGR wheel reports for tmux copy-mode works but pays a phone→server→tmux→repaint round-trip per step, quantized to tmux's 5-line wheel unit — that is what made phone scrolling feel laggy and steppy despite the lines already being in the local buffer. The touch layer now scrolls the **local xterm buffer** first: 1:1 px finger tracking on `.xterm-viewport.scrollTop` (the same DOM scroll xterm's own touch handler and desktop wheel use), uncapped rAF momentum on flick release, zero WebSocket traffic. The attach snapshot carries 8000 lines of history (matching the 8000-line mobile scrollback; ~360-400 KiB measured on real panes, paid once per attach and then served from the IndexedDB cache), so normal reading never leaves the device. Only past the top of that buffer does the gesture hand off once to tmux wheel reports (viewport snapped to live bottom first, net wheel-ups counted and unwound with exactly that many wheel-downs on return to bottom / ↓ Latest / typing). Alt-screen TUIs, which have no local scrollback, keep the whole-gesture wheel behaviour. Taps are unaffected.
  - Mobile `VirtualKeyboard` / `visualViewport` handling + sticky `Ctrl`/`Alt` accessory key bar, safe-area aware, and a full-width Prev/Next/Latest history bar that never overflows the viewport.
  - **Session state outlives the server**: the tmux server lives in its own systemd unit (`oterm-tmux@<socket>.service`) with `KillMode=process`, and `oterm.service` is also `KillMode=process`, so `systemctl restart oterm` (i.e. every upgrade) cannot signal the tmux server or its sessions. oterm never runs `kill-server` and never writes server options.
  - **Project-level tmux config**: `deploy/oterm.tmux.conf` (`/etc/oterm/tmux.conf`) is the single source of truth for status bar, 100k history, `mouse on`, wheel→copy-mode scrolling, `terminal-overrides` (no alternate screen, so TUI output stays in the scrollback) and version-gated `extended-keys` (CSI-u, tmux ≥ 3.2). oterm only writes per-session `@oterm_id` / `@oterm_name` / `@oterm_created_ms`; changing the config is an explicit `tmux source-file`, never an upgrade side effect. See `deploy/README.md` for the isolation model and the no-session-loss migration.
  - **Snapshot mode replay**: a collapsed snapshot (`capture-pane`) is content only, so attach/reconnect re-emits the terminal-mode preamble (mouse tracking 1000/1002/1006 when tmux owns the mouse, bracketed paste, application cursor keys/keypad, cursor visibility) from one `display-message` round-trip. Without it the client silently lost mouse tracking and wheel/touch could never enter tmux copy-mode — the "cannot scroll on a phone" bug.
  - **WebGL renderer by default, including phones**: measured on an iPhone 13 viewport (43×28 grid), one scroll step repainted the whole grid with the DOM renderer (449 mutation records / 852 node inserts per 8 steps) versus 55 mutations and zero row elements with WebGL. A lost GPU context now falls back to DOM immediately, retries once, and after a second loss remembers `oterm_gl_disabled=1` (`?gl=1`/`?gl=0` still override).
  - Predicted local echo (Mosh-style): keystrokes paint at the cursor cell in a DOM overlay and are reconciled against the real PTY output. Shells keep the conservative end-of-line/echo-flag rules; alt-screen TUIs (pi, vim, htop) predict too and retire the ink the moment the app repaints the row. Disabled below 60 ms RTT so fast links never double-paint.
  - Input is coalesced for at most 12 ms before going out as one `INPUT` frame (control keys/escape sequences/pastes flush immediately), which removes one WebSocket frame per keystroke without adding perceivable latency.
  - **Rename is a transaction, not a fire-and-forget PATCH**: the in-DOM rename dialog (no `window.prompt`, which browsers throttle/block and which returns a silent `null`) applies the name optimistically, retries transient failures (`250 ms`, `750 ms`), rolls back with a toast on permanent ones, and adopts the **canonical** name returned by the server (trimmed, control chars stripped, 48 chars). Server side, `PATCH /api/sessions/:id` normalizes → writes the durable `@oterm_name` tmux option → commits in memory → bumps a wall-clock `name_rev` → fans the new `SessionInfo` out over `0x14 SESSION` to every connected tab. A rename therefore either fully happens or does not happen at all (no in-memory/durable torn state), survives a restart, and converges in every open tab without polling; `name_rev` makes stale frames and stale `/api/sessions` snapshots unable to revert a newer name.
  - **One xterm per session — switching never touches the terminal**: every session owns its own `OtermView`/xterm mounted in a `.term-host` inside `#terminal-mount`; a hidden host is `display:none` and keeps its buffer, scrollback, cursor, selection and DEC modes. Switching a tab is therefore a display swap plus an `ATTACH` carrying **that view's own** `lastAppliedSeq` — an idle session needs no bytes at all, a short gap is appended to the existing buffer, and only a ring overflow collapses to a full snapshot. Per-session view-model (grid ownership/follow mode, derived Blocks↔Line↔TUI surface, cwd/foreground process, tmux copy-mode, Block-Mode list, reading position) is captured/restored alongside, so the context bar, the surface and the block list belong to the tab you are looking at instead of being re-derived from an empty terminal. Measured on a local instance (two sessions, one shell + one alt-screen TUI): every switch used to cost 1 snapshot + 2 `term.reset()`, lose the reading position (scrollBack 38 → 0) and blank the context bar; after the change every warm switch is **0 snapshots, 0 resets, 10–55 ms to an already-correct surface**, with scrollBack 40 → 40 and each session's own cwd/proc/mouse mode/blocks intact. Live screens are capped (8 desktop / 4 touch) — an evicted session is rebuilt from a snapshot exactly like a reload.
  - **Each device also remembers its screen across reloads**: the server's own snapshot bytes are cached in IndexedDB keyed by session id + the byte offset they end at. A reload paints from disk *before* the socket connects and then receives only the delta; the cache stores server-authored bytes only (a locally serialized screen could disagree with the pane) and is capped at 1 MiB / 4 sessions / 7 days. An offset ahead of the server's ring (server restarted) is answered with a full snapshot by `slice_from()` instead of a stale "up to date".
  - **The grid is never negotiated behind your back, and never clipped**: a session has exactly one grid (tmux authors the byte stream for it), so an attaching client adopts it rather than negotiating its own. What a client *does* own is how that grid is drawn: while following someone else's grid the font is zoomed to fill the window (shrink to fit, grow until either width or height is exhausted, bounded to 8–24 px), and it is re-zoomed on every local window resize — the old code returned early while following, so making the window narrower silently clipped the right-hand columns ("the right side eats characters"; measured with a 189-column pane: a 1920 px window followed at −324 px over, then 1280 px kept font 14 and overran by +316 px, i.e. 38 columns gone). Nothing is ever resized automatically while another device may be attached; the grid changes only when someone taps the size badge (or a session is created), so a second device can no longer make the first one's window jump. The two exceptions are the sole viewer (nobody else to disturb → fill this window with its own grid, which is also how a phone stops following a desktop's columns) and "am I alone?", confirmed with a fresh `GET /api/sessions` instead of the broadcast `clients` field that can be one frame older than your own ATTACH. A grid that cannot be shown even at 8 px is still adopted (the bytes belong to the pane) but the size badge turns amber and stays visible on phones as the one deliberate tap that fits the session to that screen; the phone in that state shows the columns it can fit instead of pretending.
  - `?debug=1` exposes a read-only `window.__oterm` handle for end-to-end tests.
  - **Backend identity**: `serve --label sg_d` (or `OTERM_LABEL`) sets a display name surfaced in the browser tab (`oterm · sg_d · term-2`, product → backend → session), a top-bar chip, and the mobile session sheet; `GET /api/meta` (auth required) returns label/hostname/base-path/version, and `/api/health` exposes `label` for probes.

## Build & Run

```bash
# 1. Build frontend assets (embedded into Rust binary via rust-embed)
cd web && npm install && npm run build && cd ..

# 2. Build release binary
cargo build --release

# 3. Initialize server-side TOTP secret (scan QR with Authenticator / 1Password)
./target/release/oterm otp init --secret-path /etc/oterm/totp.secret --account "$HOSTNAME"

# 4. Run server
./target/release/oterm serve --bind 127.0.0.1:8782 --base-path /oterm --auth-ttl 1800
```

## Deployment

`deploy/` holds the systemd units and reverse-proxy snippets used in production.

* `deploy/oterm.service` — single instance behind a TLS reverse proxy.
* `deploy/multi-entry/` — several hosts exposed under one public hostname, one URL
  path each (`https://${PUBLIC_HOST}/oterm-a`, `.../oterm-b`), with a hub connector
  plus SSH reverse tunnels instead of per-host Cloudflare connectors. Documents the
  invariants that bite: `--base-path` must equal the public path, per-instance
  `--secret-path` / `--tmux-socket`, cookie-path isolation, legacy path aliases via
  `proxy_cookie_path`, and a per-leg healthcheck timer.

For hosts with an older glibc, ship a static binary:

```bash
rustup target add x86_64-unknown-linux-musl && cargo build --release --target x86_64-unknown-linux-musl
```

## CLI Reference

```bash
oterm otp init   [--secret-path /etc/oterm/totp.secret] [--issuer oterm] [--account "$HOSTNAME"] [--force]
oterm otp show   [--secret-path /etc/oterm/totp.secret]
oterm otp verify <6-digit-code> [--secret-path /etc/oterm/totp.secret]
oterm upgrade keygen|sign|pubkey|apply   # signed self-upgrade helpers
oterm serve      [--bind 127.0.0.1:8782] [--base-path /oterm] [--auth-ttl 1800] [--ring-buffer-bytes 4194304] [--label sg_d]
```

## License

MIT
