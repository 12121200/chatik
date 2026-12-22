/*
 * Service worker of «Чатик P2P»: keeps the app files so it opens without a network
 * and lets a tap on a notification bring the chat back.
 */

const CACHE = 'chatik-p2p-v1';
const SHELL = [
  './',
  'index.html',
  'app.js',
  'style.css',
  'trystero.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/badge-96.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

// Network first (so updates arrive at once), the saved copy when offline.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) {
    return;
  }
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const key = request.mode === 'navigate' ? './' : request;
      try {
        const response = await fetch(request);
        if (response.status === 200) {
          cache.put(key, response.clone());
        }
        return response;
      } catch (error) {
        const cached = await cache.match(key, { ignoreSearch: true });
        if (cached) {
          return cached;
        }
        throw error;
      }
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (windows.length) {
        return windows[0].focus();
      }
      return self.clients.openWindow('./');
    })(),
  );
});
