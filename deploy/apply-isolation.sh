#!/bin/sh
# Idempotent migration: put the tmux server in its own cgroup, install the
# project-level tmux config, and make oterm.service incapable of killing it.
#
#   ./deploy/apply-isolation.sh <tmux-socket>     # sg_d: oterm | d2: oterm-cn
#
# Safe to re-run. It never stops the tmux server and never kills a session.
set -eu

SOCK="${1:?usage: apply-isolation.sh <tmux-socket>}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
UNIT="oterm-tmux@${SOCK}.service"

say() { printf '== %s\n' "$*"; }

say "installing config + units"
install -m 0644 "$REPO/deploy/oterm.tmux.conf"              /etc/oterm/tmux.conf
install -m 0644 "$REPO/deploy/tmux-extended-keys.conf"      /etc/oterm/tmux-extended-keys.conf
install -m 0755 "$REPO/deploy/oterm-tmux-has-extended-keys" /usr/local/bin/oterm-tmux-has-extended-keys
install -m 0644 "$REPO/deploy/oterm-tmux@.service"          /etc/systemd/system/oterm-tmux@.service

# 1. Protect the *current* server before anything else: it may still be in
#    oterm.service's cgroup, where systemd's default KillMode=control-group would
#    SIGTERM it (and every session) on restart. KillMode must live in [Service];
#    an earlier version of this script appended it after [Install], where systemd
#    ignores it ("Unknown key 'KillMode' in section [Install]") — clean that up.
unit=/etc/systemd/system/oterm.service
cp -a "$unit" "$unit.bak.$(date +%s)"
tmp=$(mktemp)
awk '
  /^KillMode=/ { next }                       # drop any misplaced/existing line
  /^\[Service\]$/ && !added {
    print
    print "# Session safety: only oterm is signalled on restart, never the tmux"
    print "# server cgroup (see deploy/README.md)."
    print "KillMode=process"
    added = 1
    next
  }
  { print }
' "$unit" > "$tmp"
if cmp -s "$tmp" "$unit"; then
  rm -f "$tmp"
else
  say "patching oterm.service: KillMode=process in [Service]"
  mv "$tmp" "$unit"
fi
install -m 0644 "$REPO/deploy/oterm.service" /etc/systemd/system/oterm.service.example
systemctl daemon-reload

# 2. Create the owning unit (start-server on a live socket is a no-op).
systemctl enable --now "$UNIT"

# 3. Best-effort: adopt the running server into that unit's cgroup. This is NOT
#    what keeps sessions alive across upgrades (KillMode=process does); it only
#    keeps the server out of oterm.service's cgroup. It is skipped when the
#    target cgroup does not exist, which is the normal case for a oneshot unit.
pid=$(tmux -L "$SOCK" display-message -p '#{pid}' 2>/dev/null || true)
if [ -n "${pid:-}" ]; then
  cg=$(tr '\0' '\n' < "/proc/$pid/cgroup" | sed -n 's/^[0-9]*:name=systemd://p' | head -1)
  [ -n "$cg" ] || cg=$(tr '\0' '\n' < "/proc/$pid/cgroup" | sed -n 's/^0:://p' | head -1)
  target="/sys/fs/cgroup/system.slice/$UNIT"
  if [ "$cg" = "/system.slice/$UNIT" ]; then
    say "server pid $pid already in $UNIT"
  elif [ -d "$target" ]; then
    say "moving server pid $pid from '$cg' to $UNIT"
    echo "$pid" > "$target/cgroup.procs" \
      && say "adopted" \
      || say "cgroup move refused; KillMode=process still protects the sessions"
  else
    say "server pid $pid stays in '$cg' (no cgroup for $UNIT yet); KillMode=process protects it"
  fi
  # 4. Apply the project config to the live server and drop the per-session
  #    overrides the old oterm pinned (they would shadow the new defaults).
  say "sourcing /etc/oterm/tmux.conf into the live server"
  tmux -L "$SOCK" source-file /etc/oterm/tmux.conf || say "WARNING: source-file reported errors"
  for s in $(tmux -L "$SOCK" list-sessions -F '#{session_name}' 2>/dev/null); do
    for o in status history-limit mouse aggressive-resize; do
      tmux -L "$SOCK" set-option -u -t "$s" "$o" 2>/dev/null || true
    done
  done
  say "sessions: $(tmux -L "$SOCK" list-sessions -F '#{session_name}:#{@oterm_name}' | tr '\n' ' ')"
else
  say "no server running on socket $SOCK yet; it will cold-start with the config"
fi

say "done"
