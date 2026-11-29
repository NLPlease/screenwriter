// Service worker: precaches the app shell and serves it cache-first, so the app opens offline.
// Bump VERSION whenever any shell file changes; the old cache is deleted on activation.
// data/library.json is deliberately not precached and is always fetched from the network.
// Requests to api.github.com (sync) are never cached or intercepted: they go straight to the network.

const VERSION = "screenwriter-v3";

const SHELL = [
  "./",
  "index.html",
  "manifest.webmanifest",
  "css/screen.css",
  "css/print.css",
  "src/main.js",
  "src/storage.js",
  "src/editor.js",
  "src/library.js",
  "src/model.js",
  "src/celtx-import.js",
  "src/fountain.js",
  "src/paginate.js",
  "src/github-remote.js",
  "src/sync.js",
  "src/sync-ui.js",
  "fonts/CourierPrime-Regular.ttf",
  "fonts/CourierPrime-Bold.ttf",
  "fonts/CourierPrime-Italic.ttf",
  "fonts/CourierPrime-BoldItalic.ttf",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.hostname === "api.github.com") return; // sync traffic: never cached, never intercepted
  if (req.method !== "GET") return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith("/data/library.json")) return; // network only
  event.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === "navigate") {
        const shell = await cache.match("index.html");
        if (shell) return shell;
      }
      return fetch(req);
    })
  );
});
