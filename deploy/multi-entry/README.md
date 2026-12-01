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
