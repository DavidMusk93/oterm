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
  - **Touch scrolling that actually scrolls**: with `mouse on` in the project tmux config, xterm is in mouse-tracking mode and a finger swipe would otherwise do nothing (a real swipe left `#{pane_in_mode}` at 0). The touch layer now converts a ≥10 px vertical drag into SGR wheel reports, so tmux enters copy-mode and 100k lines of history are reachable with a finger; swiping back to the bottom leaves copy-mode. Taps are unaffected.
  - Mobile `VirtualKeyboard` / `visualViewport` handling + sticky `Ctrl`/`Alt` accessory key bar, safe-area aware, and a full-width Prev/Next/Latest history bar that never overflows the viewport.
  - **Session state outlives the server**: the tmux server lives in its own systemd unit (`oterm-tmux@<socket>.service`) with `KillMode=process`, and `oterm.service` is also `KillMode=process`, so `systemctl restart oterm` (i.e. every upgrade) cannot signal the tmux server or its sessions. oterm never runs `kill-server` and never writes server options.
  - **Project-level tmux config**: `deploy/oterm.tmux.conf` (`/etc/oterm/tmux.conf`) is the single source of truth for status bar, 100k history, `mouse on`, wheel→copy-mode scrolling, `terminal-overrides` (no alternate screen, so TUI output stays in the scrollback) and version-gated `extended-keys` (CSI-u, tmux ≥ 3.2). oterm only writes per-session `@oterm_id` / `@oterm_name` / `@oterm_created_ms`; changing the config is an explicit `tmux source-file`, never an upgrade side effect. See `deploy/README.md` for the isolation model and the no-session-loss migration.
  - **Snapshot mode replay**: a collapsed snapshot (`capture-pane`) is content only, so attach/reconnect re-emits the terminal-mode preamble (mouse tracking 1000/1002/1006 when tmux owns the mouse, bracketed paste, application cursor keys/keypad, cursor visibility) from one `display-message` round-trip. Without it the client silently lost mouse tracking and wheel/touch could never enter tmux copy-mode — the "cannot scroll on a phone" bug.
  - **WebGL renderer by default, including phones**: measured on an iPhone 13 viewport (43×28 grid), one scroll step repainted the whole grid with the DOM renderer (449 mutation records / 852 node inserts per 8 steps) versus 55 mutations and zero row elements with WebGL. A lost GPU context now falls back to DOM immediately, retries once, and after a second loss remembers `oterm_gl_disabled=1` (`?gl=1`/`?gl=0` still override).
  - Predicted local echo (Mosh-style): keystrokes paint at the cursor cell in a DOM overlay and are reconciled against the real PTY output. Shells keep the conservative end-of-line/echo-flag rules; alt-screen TUIs (pi, vim, htop) predict too and retire the ink the moment the app repaints the row. Disabled below 60 ms RTT so fast links never double-paint.
  - Input is coalesced for at most 12 ms before going out as one `INPUT` frame (control keys/escape sequences/pastes flush immediately), which removes one WebSocket frame per keystroke without adding perceivable latency.
  - **Rename is a transaction, not a fire-and-forget PATCH**: the in-DOM rename dialog (no `window.prompt`, which browsers throttle/block and which returns a silent `null`) applies the name optimistically, retries transient failures (`250 ms`, `750 ms`), rolls back with a toast on permanent ones, and adopts the **canonical** name returned by the server (trimmed, control chars stripped, 48 chars). Server side, `PATCH /api/sessions/:id` normalizes → writes the durable `@oterm_name` tmux option → commits in memory → bumps a wall-clock `name_rev` → fans the new `SessionInfo` out over `0x14 SESSION` to every connected tab. A rename therefore either fully happens or does not happen at all (no in-memory/durable torn state), survives a restart, and converges in every open tab without polling; `name_rev` makes stale frames and stale `/api/sessions` snapshots unable to revert a newer name.
  - **Each device remembers its screen**: the rendered buffer is serialized (`@xterm/addon-serialize`) into IndexedDB keyed by session id, with the byte offset it corresponds to. A reload paints from disk *before* the socket connects and then receives only the delta; switching back to a recently viewed session costs **zero** server bytes and zero `term.reset()`. Measured on a local instance: every attach/switch/reload used to be 1 full snapshot + 1 reset (2.1 KB for a 300-line history, 15–35 KB for real shells); after the cache, reload and switch-back are 0 resets and ≤1 KB of delta. The cache is only a head start: server snapshots overwrite it, entries are capped at 512 KB / 4 sessions / 7 days, and an offset ahead of the server's ring (server restarted) is answered with a full snapshot by `slice_from()` instead of a stale "up to date".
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
