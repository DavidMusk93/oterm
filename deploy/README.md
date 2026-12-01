# oterm deployment: session isolation + project-level tmux config

## Why

```text
BEFORE (sessions died on every upgrade — observed on d2, 2026-11-30 22:32 CST)

  system.slice/oterm.service              ← KillMode=control-group (systemd default)
    ├── oterm serve ...                   ← main process
    ├── tmux -L oterm-cn attach-session   ← per-session client
    └── tmux -L oterm-cn (server)         ← the server and ALL sessions

  systemctl restart oterm  ──SIGTERM to the whole cgroup──►  tmux server dies
                                                            ► every session dies
```

```text
AFTER

  system.slice/oterm.service              ← KillMode=process (only oterm)
    └── oterm serve ...
          └── tmux attach-session (client, disposable)

  tmux server (own cgroup on a cold start via oterm-tmux@<socket>.service,
  otherwise an orphaned login scope — both survive `systemctl restart oterm`)

  restart/upgrade oterm  ──►  the server is never signalled  ──►  sessions survive
```

The guarantee comes from `KillMode=process` on `oterm.service` plus the rule that
oterm never runs `kill-server`: systemd signals only oterm, so the tmux server
keeps running whichever cgroup it happens to sit in. `oterm-tmux@` exists to
cold-start a server with the project config and to keep future servers out of
oterm's cgroup; moving an *already running* server between cgroups is not
possible without restarting it, so the script treats it as best-effort and says
so.

Configuration is **project-level**: one file (`deploy/oterm.tmux.conf` →
`/etc/oterm/tmux.conf`) owns status bar, history, mouse/scroll, terminal
overrides and key forwarding. oterm only writes per-session metadata
(`@oterm_id`, `@oterm_name`, `@oterm_created_ms`) needed to recover its sessions.
A running server's options are never re-applied, so an upgrade can neither lose a
session nor change its behaviour.

## Files

| file | installed to | purpose |
| --- | --- | --- |
| `deploy/oterm.service` | `/etc/systemd/system/oterm.service` | the web server; `KillMode=process` |
| `deploy/oterm-tmux@.service` | `/etc/systemd/system/oterm-tmux@.service` | owns the tmux server (`oterm-tmux@<socket>`) |
| `deploy/oterm.tmux.conf` | `/etc/oterm/tmux.conf` | project-level tmux config |
| `deploy/tmux-extended-keys.conf` | `/etc/oterm/tmux-extended-keys.conf` | tmux ≥ 3.2 extras (CSI-u keys) |
| `deploy/oterm-tmux-has-extended-keys` | `/usr/local/bin/oterm-tmux-has-extended-keys` | version probe used by the config |

## First-time setup / migration (no session loss)

A tmux server that was started by the *old* oterm unit lives in
`oterm.service`'s cgroup. Restarting oterm with the default `KillMode` kills it.
Migrate in this order — it never stops the server:

```bash
socket=oterm-cn                    # sg_d: oterm
install -m 0644 deploy/oterm.tmux.conf              /etc/oterm/tmux.conf
install -m 0644 deploy/tmux-extended-keys.conf      /etc/oterm/tmux-extended-keys.conf
install -m 0755 deploy/oterm-tmux-has-extended-keys /usr/local/bin/oterm-tmux-has-extended-keys
install -m 0644 deploy/oterm-tmux@.service          /etc/systemd/system/oterm-tmux@.service

# 1. Protect the *current* server first (it is still in oterm.service's cgroup).
install -m 0644 deploy/oterm.service /etc/systemd/system/oterm.service
systemctl daemon-reload
systemctl show oterm -p KillMode          # must print KillMode=process

# 2. Create the owning unit (start-server on a live socket is a no-op).
systemctl enable --now oterm-tmux@$socket.service

# 3. Best-effort cgroup adoption (skipped when the unit's cgroup does not exist,
#    which is the normal case for a oneshot unit). Not required for safety.
pid=$(tmux -L $socket display-message -p '#{pid}')
cat /proc/$pid/cgroup                     # record where the server lives

# 4. Apply the project config to the *live* server and drop the options the old
#    oterm had pinned per session (they would shadow the new server defaults).
tmux -L $socket source-file /etc/oterm/tmux.conf
for s in $(tmux -L $socket list-sessions -F '#{session_name}'); do
  for o in status history-limit mouse aggressive-resize; do
    tmux -L $socket set-option -u -t "$s" "$o" 2>/dev/null || true
  done
done
```

Verify (do this on every deploy):

```bash
before=$(tmux -L $socket display-message -p '#{pid}')
sessions_before=$(tmux -L $socket list-sessions -F '#{session_name}:#{@oterm_name}' | sort)
systemctl restart oterm
sleep 2
tmux -L $socket list-sessions -F '#{session_name}:#{@oterm_name}' | sort | diff - <(echo "$sessions_before")
[ "$(tmux -L $socket display-message -p '#{pid}')" = "$before" ] && echo "server PID unchanged"
journalctl -u oterm -n 20 --no-pager | grep -E "recovered|attached PTY"
```

If step 3 is refused by the kernel/systemd (`Read-only file system`, `Invalid
argument`), the sessions are still safe: `KillMode=process` alone already keeps
them alive across `systemctl restart oterm`. The cgroup move only adds
protection against an operator running `systemctl stop oterm` with a
control-group kill mode later.

## Upgrade checklist

1. `git reset --hard origin/main` on the host, rebuild (musl on sg_d), `install`
   to `.oterm.new` and `mv` (a running binary cannot be overwritten).
2. `systemctl restart oterm` — the tmux unit must stay `active (exited)`.
3. Confirm the tmux server PID is unchanged and `journalctl` shows
   `recovered N persistent tmux session(s)`.
4. `tmux -L <socket> source-file /etc/oterm/tmux.conf` only if the config file
   changed (this is an explicit ops action, never an implicit startup side
   effect).

## Boundaries

- `tmux -V` must be ≥ 2.8 (d2: 2.8, sg_d: 3.3a). Options newer than the running
  server are gated, not silently broken: `extended-keys` (≥ 3.2) is applied via
  `oterm-tmux-has-extended-keys`. Upgrading d2 to tmux ≥ 3.2 would make both
  hosts fully uniform; that needs a server restart (sessions are lost once), so
  it is a separate, operator-scheduled decision.
- Per-session metadata is the only thing oterm writes; if you need a new
  project-wide option, add it to `deploy/oterm.tmux.conf` and
  `source-file` it — never to oterm's Rust code.
- oterm's auth sessions are in-memory: restarting oterm always requires a fresh
  OTP in the browser. Terminal sessions are unaffected by design.

## Three instances, one build

`oterm` runs in **three** places and all three must carry the same binary and the
same `web/dist` (the assets are embedded in the binary):

| public URL | host | label | unit / socket | notes |
| --- | --- | --- | --- | --- |
| `https://xyz69.top/oterm/` | VPS `cc` | `cc` | `oterm.service`, `-L oterm` | the original entry; **easy to forget** |
| `https://xyz69.top/oterm-sg/` | `sg_d` | `sg_d` | `oterm.service`, `-L oterm` | built here (musl), via d2 tunnel |
| `https://xyz69.top/oterm-cn/` | `d2` | `d2-cn` | `oterm.service`, `-L oterm-cn` | binary copied from sg_d |

`sg_d -> VPS:22` is blocked, so the VPS is updated **through the Mac**:

```bash
scp sg_d:/usr/local/bin/oterm /tmp/oterm-vps
scp /tmp/oterm-vps cc:/tmp/oterm.new
ssh cc 'b=$(tmux -L oterm display-message -p "#{pid}");
        install -m 0755 /tmp/oterm.new /usr/local/bin/.oterm.new &&
        mv -f /usr/local/bin/.oterm.new /usr/local/bin/oterm &&
        systemctl restart oterm; sleep 2;
        echo "server $b -> $(tmux -L oterm display-message -p \"#{pid}\")"'
```

A stale instance is indistinguishable from a bug in the current build: on
2026-12-01 `xyz69.top/oterm` was two releases behind and still shipped the client
that wedged the OTP field ("cannot input the OTP" on sg_d — it was not sg_d).

Verify after every deploy (all three must print the same hashes):

```bash
for u in oterm oterm-sg oterm-cn; do
  printf '%-12s ' "$u"; curl -s "https://xyz69.top/$u/app.js" | md5sum
done
md5sum web/dist/app.js
ssh cc 'md5sum /usr/local/bin/oterm'; ssh sg_d 'md5sum /usr/local/bin/oterm'; ssh d2 'md5sum /usr/local/bin/oterm'
```
