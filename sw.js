// Service worker: keeps the app usable offline, but ALWAYS prefers the network for
// fresh code (network-first). v2.1：缓存优先会让人停在旧版本，这里改成网络优先。

const CACHE = 'camera-shell-v4';
// Relative to this script's own URL, so the app works from a sub-directory
// (e.g. https://user.github.io/camera/) as well as from a domain root.
const SHELL = [
  './', './manifest.webmanifest', './css/app.css',
  './js/app.js', './js/engine.js', './js/recorder.js', './js/store.js', './js/config.js', './js/util.js',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL).catch(() => undefined)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Network-first: always try to get the latest code; fall back to the cache when offline.
  event.respondWith(
    fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => undefined);
      }
      return res;
    }).catch(() => caches.match(req).then((hit) => {
      if (hit) return hit;
      if (req.mode === 'navigate') return caches.match('./');
      return undefined;
    })),
  );
});
