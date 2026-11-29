# Multi-entry deployment (path-based, one oterm instance per host)

Expose several oterm hosts behind a single public hostname, one URL path each:

```
https://${PUBLIC_HOST}/oterm-a  ->  host A  (single oterm instance, base-path /oterm-a)
https://${PUBLIC_HOST}/oterm-b  ->  host B  (base-path /oterm-b)
```

## Why a hub connector instead of one connector per host

`cloudflared` routes by `hostname` + `path` regex and **cannot rewrite paths**, and
every connector of a given tunnel must be able to serve **every** rule (the edge
picks the closest connector). Two connectors with different local services would
therefore return 502/404 for each other's paths.

So: one connector runs on the *hub* host (the one already allowed to reach the
Cloudflare edge), and edge hosts are reached through **SSH reverse tunnels** into
the hub. Public TLS is terminated at Cloudflare — edge hosts need no certificates,
which is the whole point of this layout.

```
browser -> CF edge -> hub connector (path rules)
   /oterm-a/** -> 127.0.0.1:18782 --(ssh -R, opened by edge A)--> edge A oterm
   /oterm-b/** -> 127.0.0.1:18783 --(ssh -R, opened by hub or edge B)--> oterm B
```

## Invariants (learned the hard way)

| Invariant | Why |
| --- | --- |
| `--base-path` **must equal** the public path suffix | the web client builds its WS URL from `location.pathname`; no rewriting layer exists |
| one `--secret-path` per instance | independent TOTP enrollment per host |
| one `--tmux-socket` per instance | independent session store; keeps `tmux ls` sane on shared hosts |
| never two instances share a base path on one public host | cookie name is fixed (`oterm_sid`) and `Path` = base path, so same path = same cookie slot = logins overwrite each other |
| keep a legacy path as an nginx alias with `proxy_cookie_path` | allows changing `--base-path` without breaking old bookmarks |

## Steps

1. **Build a portable binary** (edge hosts often have an older glibc):

   ```bash
   rustup target add x86_64-unknown-linux-musl     # + apt install musl-tools
   cargo build --release --target x86_64-unknown-linux-musl
   install -m755 target/x86_64-unknown-linux-musl/release/oterm /usr/local/bin/oterm   # on the edge
   ```

2. **Run the instance** with a path-qualified base path — see `oterm-edge.service`.

3. **Loopback entry** for the tunnel-fed traffic — `nginx-entry-loopback.conf`
   (plain HTTP on `127.0.0.1:18782`, pass-through, `X-Forwarded-Proto: https`).

4. **Legacy path alias** (optional) — `nginx-legacy-alias.conf` maps the old
   `/oterm/` prefix onto the new base path and rewrites `Set-Cookie` back with
   `proxy_cookie_path`, so existing bookmarks keep working.

5. **Reverse tunnels** — systemd units, `-C` for compression on slow/serial links:

   * `oterm-relay-to-hub.service` on the edge: `ssh -R 127.0.0.1:18782:127.0.0.1:8780 hub`
   * `oterm-relay-to-tunnel.service` on the hub: `ssh -R 18782:127.0.0.1:18782 -R 18783:127.0.0.1:8782 tunnel-host`

6. **Tunnel ingress** on the connector host — `cloudflared-ingress.snippet.yml`
   (insert the rules *before* any broader path rule; `^/oterm(/.*)?$` does not
   swallow `/oterm-a`, only `^/oterm-a` would).

7. **Keep it alive** — `oterm-relay-healthcheck.sh` + timer: restarts the hub relay
   when the forwarded ports stop answering (an ssh that is alive but no longer
   forwarding is invisible to `Restart=always`).

## Verification

```bash
curl -fsS https://${PUBLIC_HOST}/oterm-a/api/health   # {"ok":true,"service":"oterm"}
curl -fsS https://${PUBLIC_HOST}/oterm-b/api/health
# WebSocket upgrade reaches oterm: 401 (auth required) is the expected answer,
# force HTTP/1.1 — over h2 curl reports 400 by itself.
curl -s --http1.1 -o /dev/null -w '%{http_code}\n' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  https://${PUBLIC_HOST}/oterm-a/ws
```
