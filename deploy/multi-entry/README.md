# Multi-entry deployment (path-based, one oterm instance per host)

Expose several oterm hosts behind a single public hostname, one URL path each:

```
https://${PUBLIC_HOST}/oterm-a  ->  edge A oterm  (single instance, base-path /oterm-a)
https://${PUBLIC_HOST}/oterm-b  ->  hub  oterm    (base-path /oterm-b)
```

## Topology: tailnet fan-in

`cloudflared` routes by `hostname` + `path` regex and **cannot rewrite paths**, and
every connector of a tunnel must serve **every** rule (the edge picks the closest
connector). So path splitting on one hostname wants a *single connector* plus a
place it can reach all backends from.

When the connector host and the hub are on the same tailnet, the cheapest layout is
**fan-in on the tailnet**: the hub publishes each entry on its own tailscale address,
the connector host dials those addresses, and no `ssh -R` cross-ocean hop is needed.

```
browser -> CF edge -> connector host (cloudflared, path rules)
   /oterm-a/** -> http://${HUB_TS}:18782 --(ssh -L, opened by the hub)--> edge A oterm
   /oterm-b/** -> http://${HUB_TS}:18783 --(socat on the hub)-----------> hub oterm
```

Measured on the reference setup: dropping the `ssh -R` leg took a per-request
`/oterm-b` health check from ~1.7s to ~0.7-0.9s (single tailnet hop, `direct`).

The edge host needs **no** outbound tunnel and **no** tailscale: the hub reaches it
directly over its own network (LAN/VPN), and the browser-facing TLS is terminated at
Cloudflare.

## Invariants (learned the hard way)

| Invariant | Why |
| --- | --- |
| `--base-path` **must equal** the public path suffix | the web client builds its WS URL from `location.pathname`; nothing rewrites paths |
| bind tailnet addresses **after** the tailscale daemon | otherwise `Address already in use` / `AddrNotAvailable` at boot (`After=`, `Restart=always`) |
| one `--secret-path` / `--tmux-socket` per instance | independent TOTP enrollment and independent session store |
| never two instances share a base path on one public host | cookie name is fixed (`oterm_sid`) and `Path` = base path, so same path = same cookie slot = logins overwrite each other |
| keep a legacy path as an nginx alias with `proxy_cookie_path` | lets you change `--base-path` without breaking old bookmarks |
| preferred: `-L ${HUB_TS}:18782:...` rather than rebinding oterm itself | oterm keeps listening on loopback, so a tailnet outage cannot block startup |

## Steps

1. **Portable binary** for hosts with an older glibc:

   ```bash
   rustup target add x86_64-unknown-linux-musl     # + apt install musl-tools
   cargo build --release --target x86_64-unknown-linux-musl
   install -m755 target/x86_64-unknown-linux-musl/release/oterm /usr/local/bin/oterm
   ```

2. **Run each instance** with a path-qualified base path — `oterm-edge.service`.

3. **Hub publishes the entries** on its tailnet address:

   * edge entry: `oterm-tailnet-edge.service` — `ssh -L ${HUB_TS}:18782:127.0.0.1:8782 EDGE_HOST`
     (dedicated key on the hub, appended to the edge's `authorized_keys`).
   * hub entry: `oterm-tailnet-hub.service` — `socat TCP-LISTEN:18783,bind=${HUB_TS},fork,reuseaddr TCP:127.0.0.1:8782`.

4. **Legacy path alias** (optional) — `nginx-legacy-alias.conf`.

5. **Tunnel ingress** on the connector host — `cloudflared-ingress.snippet.yml`
   (insert before any broader path rule; `^/oterm(/.*)?$` does not swallow
   `/oterm-a`, only a broader `^/oterm` prefix would).

6. **Keep it alive** — `oterm-tailnet-healthcheck.sh` + timer: checks every leg
   (local instance, each tailnet port, and the dial from the connector host) and
   restarts only the leg that failed. An ssh that is alive but no longer forwarding
   is invisible to `Restart=always`.

## Signed push upgrades

Upgrading N hosts one ssh+`install` at a time is where multi-entry deployments rot.
Each instance can instead accept a signed binary over its own public path:

```text
GET  {base}/api/upgrade/status   -> running label/version/exe sha256 + what is staged
POST {base}/api/upgrade          body = raw binary
     X-Oterm-Update-Token: <token>        required (env OTERM_UPDATE_TOKEN)
     X-Oterm-Signature:   <hex ed25519>   required when OTERM_UPDATE_PUBKEY is set
```

Both routes are **not mounted at all** unless `OTERM_UPDATE_TOKEN` is set. With a
pubkey configured the server refuses anything that is not signed by the matching
private key, which stays on the build host — a leaked token alone cannot install a
binary on a public URL.

Server side, in this order: token → size (1 MiB..96 MiB) → signature → stage under
`OTERM_UPDATE_DIR` (default `/var/lib/oterm/upgrade`) → hand the swap to a detached
transient unit (`systemd-run --unit=oterm-upgrade-<ts>`), so the restart cannot
interrupt the swap and the HTTP reply can flush first. That unit runs
`oterm upgrade apply`: it checks the staged binary with `--version`, keeps
`oterm.bak-<ts>` (3 newest), atomically renames over the live binary and restarts
`OTERM_UPDATE_UNIT`.

Client side — `deploy/push-update.sh` signs with the build host's key and pushes one
artifact:

```bash
export OTERM_UPDATE_TOKEN=$(cat ~/.config/oterm/update.token)
export OTERM_UPDATE_KEY=~/.config/oterm/update.key      # never copy to targets
export OTERM_BIN=./target/release/oterm                 # same release, used to sign

deploy/push-update.sh https://${PUBLIC_HOST}/oterm-b ./oterm-musl   # glibc 2.28 host
deploy/push-update.sh https://${PUBLIC_HOST}/oterm-a ./oterm-gnu
```

The script signs, POSTs, then polls `status` until `exe_sha256` equals the pushed
file, so "pushed" and "actually running" cannot be confused — and a version string
that never changes (a rebuild of the same tag) is still verifiable.

First-time setup per host:

```bash
oterm upgrade keygen --out ~/.config/oterm/update   # once, on the build host
# env for the unit:
OTERM_UPDATE_TOKEN=$(openssl rand -hex 32)
OTERM_UPDATE_PUBKEY=$(oterm upgrade pubkey --key ~/.config/oterm/update.key)
```

Rollback: the previous binary is at `/usr/local/bin/oterm.bak-<ts>`; copy it back and
`systemctl restart oterm` (a broken *new* binary cannot be rolled back through the API,
by design — keep host access for that).

## Verification

```bash
curl -fsS https://${PUBLIC_HOST}/oterm-a/api/health   # instance label tells you who answered
curl -fsS https://${PUBLIC_HOST}/oterm-b/api/health
# WebSocket upgrade reaches oterm: 401 (auth required) is the expected answer;
# force HTTP/1.1 — curl reports 400 on its own over h2.
curl -s --http1.1 -o /dev/null -w '%{http_code}\n' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  https://${PUBLIC_HOST}/oterm-a/ws
```
