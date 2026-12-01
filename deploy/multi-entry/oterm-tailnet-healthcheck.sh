#!/usr/bin/env bash
# Per-leg healthcheck for the path-based multi-entry layout (run on the hub).
# Restarts only the leg that failed: an ssh session that is alive but no longer
# forwarding is invisible to Restart=always.
set -uo pipefail
ts() { date -Is; }
HUB_TS="${HUB_TS:-127.0.0.1}"      # the hub's own tailnet address
CONNECTOR_HOST="${CONNECTOR_HOST:-}" # optional: the host running cloudflared
edge_fail=0; hub_fail=0

check() { # name url
  if curl -fsS -m 6 -o /dev/null "$2" 2>/dev/null; then echo "$(ts) OK   $1"
  else echo "$(ts) FAIL $1 ($2)"; return 1; fi
}

check "local-oterm"          "http://127.0.0.1:8782/oterm-b/api/health" || hub_fail=1
check "tailnet-hub 18783"    "http://$HUB_TS:18783/oterm-b/api/health"  || hub_fail=1
check "tailnet-edge 18782"   "http://$HUB_TS:18782/oterm-a/api/health"  || edge_fail=1

if [ -n "$CONNECTOR_HOST" ]; then
  remote=$(ssh -T -o BatchMode=yes -o ConnectTimeout=8 "$CONNECTOR_HOST" \
    "curl -fsS -m 5 -o /dev/null http://$HUB_TS:18782/oterm-a/api/health && echo edge-ok;
     curl -fsS -m 5 -o /dev/null http://$HUB_TS:18783/oterm-b/api/health && echo hub-ok" 2>&1)
  echo "$remote" | grep -q edge-ok && echo "$(ts) OK   connector->edge" || { echo "$(ts) FAIL connector->edge"; edge_fail=1; }
  echo "$remote" | grep -q hub-ok  && echo "$(ts) OK   connector->hub"  || { echo "$(ts) FAIL connector->hub";  hub_fail=1; }
fi

[ "$edge_fail" = 1 ] && { echo "$(ts) restarting oterm-tailnet-edge"; systemctl restart oterm-tailnet-edge; }
[ "$hub_fail" = 1 ]  && { echo "$(ts) restarting oterm-tailnet-hub";  systemctl restart oterm-tailnet-hub; }
[ "$edge_fail$hub_fail" = "00" ] && echo "$(ts) all green"
