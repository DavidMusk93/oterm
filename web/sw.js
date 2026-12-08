// oterm Service Worker v2: cache immutable static assets ONLY.
// NEVER intercepts HTML navigation requests (avoids iOS Safari redirect errors
// on /oterm -> /oterm/ 308 redirects).
const CACHE_NAME = "oterm-static-v2";

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(["./xterm.css", "./logo.svg"]).catch(() => {})
    )
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  // Never intercept page navigations, API calls, or WebSocket upgrades
  if (req.mode === "navigate") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes("/api/") || url.pathname.endsWith("/ws")) return;
  if (url.pathname.endsWith("/") || url.pathname.endsWith(".html") || url.pathname.endsWith("/sw.js")) {
    return;
  }

  // Cache-first only for versioned static assets (app.js?v=..., styles.css?v=..., xterm.css, worker, svg)
  if (/\.(js|css|svg|woff2?)($|\?)/.test(url.pathname + url.search)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res.ok && !res.redirected && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
  }
});
