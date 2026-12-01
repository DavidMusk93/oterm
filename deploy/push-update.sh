#!/usr/bin/env bash
# Push a signed oterm release to one running instance and verify the swap.
#
#   OTERM_UPDATE_TOKEN=... OTERM_UPDATE_KEY=... \
#     deploy/push-update.sh https://${PUBLIC_HOST}/oterm-sg ./oterm-gnu
#
# The instance must be running with OTERM_UPDATE_TOKEN (and, recommended,
# OTERM_UPDATE_PUBKEY) set; without a token the endpoint is not mounted at all.
# Sign with the same release binary used by the target arch:
#   oterm upgrade keygen --out oterm-update     # once, on the build host
#   oterm upgrade pubkey --key oterm-update.key # paste into OTERM_UPDATE_PUBKEY
#
# Exit status: 0 when the target reported the pushed sha256 as its running binary.
set -euo pipefail

usage() {
  echo "usage: OTERM_UPDATE_TOKEN=... OTERM_UPDATE_KEY=... $0 <base-url> <binary>" >&2
  exit 2
}
[ $# -eq 2 ] || usage
BASE=${1%/}
BIN=$2
[ -f "$BIN" ] || { echo "no such binary: $BIN" >&2; exit 2; }

TOKEN=${OTERM_UPDATE_TOKEN:?OTERM_UPDATE_TOKEN is required}
KEY=${OTERM_UPDATE_KEY:?OTERM_UPDATE_KEY is required}
OTERM_BIN=${OTERM_BIN:-/usr/local/bin/oterm}
WAIT_SECS=${OTERM_WAIT_SECS:-90}

command -v "$OTERM_BIN" >/dev/null || { echo "need an oterm binary at $OTERM_BIN to sign (OTERM_BIN=...)" >&2; exit 2; }

SHA=$(sha256sum "$BIN" | cut -d' ' -f1)
SIG=$("$OTERM_BIN" upgrade sign --key "$KEY" --in "$BIN")
VERSION=${OTERM_UPDATE_VERSION:-$(basename "$BIN")}

echo "==> $BASE"
echo "    binary : $BIN ($(stat -c%s "$BIN") bytes, sha256 ${SHA:0:16}…)"
echo "    version: $VERSION"

# The restart may drop the connection before the 202 arrives; that is expected.
rc=0
curl -sS -m 60 -o /tmp/oterm-upgrade-reply.$$ -w "    POST   : %{http_code} (%{time_total}s)\n" \
  -X POST "$BASE/api/upgrade" \
  -H "X-Oterm-Update-Token: $TOKEN" \
  -H "X-Oterm-Signature: $SIG" \
  -H "X-Oterm-Version: $VERSION" \
  -H "Content-Type: application/octet-stream" \
  --data-binary "@$BIN" || rc=$?
[ -s /tmp/oterm-upgrade-reply.$$ ] && sed 's/^/    reply  : /' /tmp/oterm-upgrade-reply.$$
rm -f /tmp/oterm-upgrade-reply.$$
case $rc in
  0|52|56) : ;;   # 52 = empty reply (restart raced the response), 56 = recv error
  *) echo "    upload failed (curl exit $rc)" >&2; exit 1 ;;
esac

deadline=$(( $(date +%s) + WAIT_SECS ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  sleep 2
  out=$(curl -fsS -m 10 -H "X-Oterm-Update-Token: $TOKEN" "$BASE/api/upgrade/status" 2>/dev/null) || continue
  running=$(printf '%s' "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin)["running"]; print(d.get("exe_sha256") or "", d.get("version") or "", d.get("label") or "")' 2>/dev/null) || continue
  set -- $running
  if [ "${1:-}" = "$SHA" ]; then
    echo "    OK     : ${3:-?} running ${2:-?} (sha ${SHA:0:16}…)"
    exit 0
  fi
done
echo "    FAIL   : target did not report ${SHA:0:16}… within ${WAIT_SECS}s" >&2
echo "    hint   : check 'journalctl -u oterm' and '/var/lib/oterm/upgrade' on the host" >&2
exit 1
