// Vriddhi Lesson Studio service worker.
// Caches the app shell so the app opens quickly and shows a friendly page when
// offline. Firebase, Functions, payment and other cross-origin requests are
// never cached, so learner data and access checks always come from the network.
const CACHE = 'vriddhi-prep-v1';
const SHELL = [
  './',
  './index.html',
  './prep.html',
  './offline.html',
  './prep.js',
  './lesson-visuals.js',
  './syllabus-2026.js',
  './companies.html',
  './companies.js',
  './company-prep-2026.js',
  './firebase-config.js',
  './manifest.webmanifest',
  './art/brand/app-icon-256.png',
  './art/brand/icon-192.png',
  './art/brand/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Only the app's own files. Firebase auth helpers live under /__/ and are never cached.
  if (url.origin !== self.location.origin || url.pathname.startsWith('/__/')) return;

  // Pages and scripts: network first, so a new deploy is picked up; cache when offline.
  if (request.mode === 'navigate' || /\.(html|js|css|webmanifest)$/.test(url.pathname) || url.pathname.endsWith('/')) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => caches.match(request).then((cached) => cached
          || (request.mode === 'navigate' ? caches.match('./offline.html') : undefined)))
    );
    return;
  }

  // Images and other assets: cache first.
  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(request, copy));
      }
      return response;
    }))
  );
});
