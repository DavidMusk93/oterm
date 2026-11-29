#!/usr/bin/env bash
# Every-leg healthcheck for the path-based multi-entry layout (run on the hub).
# Restarts the hub relay when a forwarded port stops answering: an ssh session that
# is alive but no longer forwarding is invisible to Restart=always.
set -uo pipefail
ts() { date -Is; }
fail=0
check() { # name url
  if curl -fsS -m 6 -o /dev/null "$2" 2>/dev/null; then echo "$(ts) OK   $1"
  else echo "$(ts) FAIL $1 ($2)"; fail=1; fi
}
check local-oterm        http://127.0.0.1:8782/oterm-b/api/health
check edge-leg-via-hub   http://127.0.0.1:18782/oterm-a/api/health

remote=$(ssh -T -o BatchMode=yes -o ConnectTimeout=8 \
  -i /root/.ssh/id_ed25519_tunnel_relay TUNNEL_USER@TUNNEL_HOST \
  'curl -fsS -m 5 -o /dev/null http://127.0.0.1:18782/oterm-a/api/health && echo a-ok;
   curl -fsS -m 5 -o /dev/null http://127.0.0.1:18783/oterm-b/api/health && echo b-ok' 2>&1)
echo "$remote" | grep -q a-ok && echo "$(ts) OK   tunnel-18782->a" || { echo "$(ts) FAIL tunnel-18782->a"; fail=1; }
echo "$remote" | grep -q b-ok && echo "$(ts) OK   tunnel-18783->b" || { echo "$(ts) FAIL tunnel-18783->b"; fail=1; }

if [ "$fail" != 0 ]; then
  echo "$(ts) restarting oterm-relay-to-tunnel"
  systemctl restart oterm-relay-to-tunnel
else
  echo "$(ts) all green"
fi
