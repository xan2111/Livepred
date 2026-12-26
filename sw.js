// Minimal offline cache for the app shell. Live market data (Coinbase / Kalshi) is cross-origin
// and is never cached, so prices are always fresh.
const CACHE = "livepred-shell-v107";
const SHELL = ["./", "index.html", "styles.css", "split.js","core.js","knowledge.js","app.js","qol.js","qol.css","local-model.js","learning.js", "updater.js","help.js","local-model-data.js","hist-seed-data.js","native-bridge.js", "manifest.webmanifest", "icon-192.png", "icon-512.png", "icon-512-maskable.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(SHELL.map((u) => c.add(u)))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
// Network-first for same-origin pages so updates show up right away; fall back to cache offline.
self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return; // never cache live API/support data
  if (url.search.includes("v=")) { e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => { if (res.ok) { const c = res.clone(); caches.open(CACHE).then((cc) => cc.put(req, c)).catch(() => {}); } return res; }))); return; }
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}); }
      return res;
    }).catch(() => caches.match(req).then((r) => r || (req.mode === "navigate" ? caches.match("index.html") : Response.error())))
  );
});
