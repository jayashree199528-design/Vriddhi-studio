/* Vriddhi Prep — offline service worker.
 *
 * Two jobs, in order of importance:
 *
 * 1. Offline replay of *saved* decks. A getLesson response is cached only
 *    while a live grant exists for the signed-in account, and it is served
 *    offline only when the cached entry's uid and expiry both match that
 *    grant (offline-logic.shouldServePack). An expired plan, a signed-out
 *    device, or another account's cache all fail closed with a 503 that the
 *    storefront turns into its normal "service unavailable" copy.
 *
 * 2. Shell staleness. Static assets use stale-while-revalidate so a lesson
 *    page opens instantly on bad signal and still picks up deploys.
 *
 * This worker never decides *access* — the server already did, when it
 * answered `allowed: true`. It only honours a decision that was made while
 * the network was there, for a limited time, for one account.
 */
'use strict';

importScripts('/offline-logic.js');

const Logic = self.VriddhiOffline;

const SHELL_ASSETS = [
  '/prep.html',
  '/prep.js',
  '/prep-offline.js',
  '/offline-logic.js',
  '/lesson-visuals.js',
  '/firebase-config.js',
  '/manifest.webmanifest',
  '/icon.svg',
];

// ── install / activate ───────────────────────────────────────────────────────

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(Logic.SHELL_CACHE);
    // One missing file must not fail the whole install.
    await Promise.all(SHELL_ASSETS.map((url) => cache.add(url).catch(() => undefined)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => {
      if (!name.startsWith('vriddhi-')) return false;
      if (name === Logic.SHELL_CACHE || name === Logic.GRANT_CACHE) return false;
      if (name.startsWith(Logic.PACK_CACHE_PREFIX)) return false;
      return true;
    }).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

// ── grant messages from the page ─────────────────────────────────────────────

self.addEventListener('message', (event) => {
  const message = (event && event.data) || {};
  if (message.type === 'vriddhi-grant') {
    event.waitUntil(saveGrant({ uid: String(message.uid || ''), expiresAt: Number(message.expiresAt) || 0 }));
  } else if (message.type === 'vriddhi-revoke') {
    event.waitUntil(revokePack(String(message.uid || '')));
  }
});

async function saveGrant(grant) {
  if (!grant.uid || !Logic.isGrantLive(grant)) return;
  const cache = await caches.open(Logic.GRANT_CACHE);
  await cache.put(Logic.GRANT_PATH, new Response(JSON.stringify(grant), {
    headers: { 'content-type': 'application/json' },
  }));
}

async function readGrant() {
  try {
    const cache = await caches.open(Logic.GRANT_CACHE);
    const hit = await cache.match(Logic.GRANT_PATH);
    if (!hit) return null;
    const grant = await hit.json();
    return grant && grant.uid ? grant : null;
  } catch (_) {
    return null;
  }
}

async function revokePack(uid) {
  const grant = await readGrant();
  if (grant && (!uid || grant.uid === uid)) {
    const cache = await caches.open(Logic.GRANT_CACHE);
    await cache.delete(Logic.GRANT_PATH);
  }
  if (uid) {
    const name = Logic.packCacheName(uid);
    if (name) await caches.delete(name);
  }
}

// ── fetch routing ────────────────────────────────────────────────────────────

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (!request || request.method !== 'POST') {
    // Same-origin GETs get stale-while-revalidate; everything else (fonts,
    // gstatic SDKs on first load, images) is left to the browser.
    if (request && request.method === 'GET' && isSameOrigin(request.url)) {
      event.respondWith(staleWhileRevalidate(request));
    }
    return;
  }

  const path = pathname(request.url);
  if (/\/getLesson$/.test(path)) {
    event.respondWith(handleGetLesson(request));
  } else if (/\/listCatalog$/.test(path)) {
    event.respondWith(handleListCatalog(request));
  }
  // Every other POST (sign-in, practice, payment) goes straight to the
  // network — replaying those would be a correctness bug, not a feature.
});

function isSameOrigin(url) {
  try {
    return new URL(url, self.location.href).origin === self.location.origin;
  } catch (_) {
    return false;
  }
}

function pathname(url) {
  try {
    return new URL(url, self.location.href).pathname;
  } catch (_) {
    return String(url);
  }
}

function jsonReply(payload, status, headers) {
  return new Response(JSON.stringify(payload), {
    status: status || 200,
    headers: Object.assign({ 'content-type': 'application/json; charset=utf-8' }, headers || {}),
  });
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(Logic.SHELL_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  const refresh = fetch(request).then(async (response) => {
    if (response && response.ok && response.type === 'basic') {
      await cache.put(request, response.clone());
    }
    return response;
  }).catch(() => null);

  if (cached) return cached;
  const network = await refresh;
  if (network) return network;
  // Fully offline with an uncached asset: the shell still opens.
  const shell = await cache.match('/prep.html');
  if (shell && isNavigation(request)) return shell;
  return jsonReply({ error: 'offline', message: 'That file is not available offline.' }, 503);
}

function isNavigation(request) {
  return request.mode === 'navigate' || (request.headers && request.headers.get('accept') || '').includes('text/html');
}

// ── getLesson: cache on the way out, replay on the way back ──────────────────

async function handleGetLesson(request) {
  let lessonId = null;
  try {
    const body = await request.clone().json();
    lessonId = body && typeof body.lessonId === 'string' ? body.lessonId : null;
  } catch (_) {
    lessonId = null;
  }

  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const payload = await response.clone().json().catch(() => null);
      const grant = await readGrant();
      // Only a live grant may write to a pack. A free-tier open is served
      // fine — it just leaves nothing to replay offline.
      if (payload && payload.allowed && lessonId && Logic.isGrantLive(grant)) {
        await cacheDeck(lessonId, payload, grant);
      }
      return response;
    }
    if (response) return response; // a real 4xx/5xx from the server wins
    return jsonReply({ error: 'offline', message: 'The lesson service is unreachable.' }, 503);
  } catch (_) {
    // Network failure — the only moment the pack is allowed to answer.
    const served = await replayDeck(lessonId);
    if (served) return served;
    return jsonReply({
      error: 'offline',
      code: 'functions/unavailable',
      message: 'You are offline and this lesson is not in your saved pack.',
    }, 503);
  }
}

async function cacheDeck(lessonId, payload, grant) {
  const name = Logic.packCacheName(grant.uid);
  if (!name) return;
  const cache = await caches.open(name);
  const hash = Logic.contentHash(payload);
  const key = Logic.deckKey(lessonId, hash);

  const manifest = await readManifest(cache, grant.uid);
  const previous = manifest.decks[lessonId];
  if (previous && previous.key && previous.key !== key) {
    await cache.delete(previous.key);
  }
  await cache.put(key, new Response(JSON.stringify(payload), { headers: Logic.grantHeaders(grant) }));
  manifest.decks[lessonId] = {
    key,
    hash,
    topic: String((payload.lesson && payload.lesson.topic) || '').slice(0, 160),
  };
  manifest.uid = grant.uid;
  manifest.expiresAt = grant.expiresAt;
  manifest.updatedAt = Date.now();
  await cache.put(Logic.MANIFEST_PATH, new Response(JSON.stringify(manifest), {
    headers: Logic.grantHeaders(grant),
  }));
}

async function readManifest(cache, uid) {
  try {
    const hit = await cache.match(Logic.MANIFEST_PATH);
    if (hit) {
      const manifest = await hit.json();
      if (manifest && manifest.uid === uid && typeof manifest.decks === 'object') return manifest;
    }
  } catch (_) { /* rebuild below */ }
  return { uid, expiresAt: 0, updatedAt: 0, decks: {} };
}

async function replayDeck(lessonId) {
  if (!lessonId) return null;
  const grant = await readGrant();
  if (!Logic.isGrantLive(grant)) return null;
  const name = Logic.packCacheName(grant.uid);
  if (!name) return null;

  const cache = await caches.open(name);
  const manifest = await readManifest(cache, grant.uid);
  const entry = manifest.decks[lessonId];
  if (!entry || !entry.key) return null;

  const hit = await cache.match(entry.key);
  if (!hit) return null;
  const meta = Logic.readEntryMeta(hit);
  if (!Logic.shouldServePack(meta, grant)) return null;
  const payload = await hit.json().catch(() => null);
  if (!payload) return null;
  return jsonReply(payload, 200, {
    'x-vriddhi-offline': '1',
    'x-pack-uid': meta.uid,
    'x-pack-expires': String(meta.expiresAt),
  });
}

// ── listCatalog: remember the last good answer per query ─────────────────────

async function handleListCatalog(request) {
  let bodyText = '';
  try {
    bodyText = await request.clone().text();
  } catch (_) {
    bodyText = '';
  }
  const key = Logic.listKey(request.url, bodyText);

  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const shell = await caches.open(Logic.SHELL_CACHE);
      await shell.put(key, response.clone());
    }
    if (response) return response;
    return jsonReply({ error: 'offline', message: 'The catalogue is unreachable.' }, 503);
  } catch (_) {
    const shell = await caches.open(Logic.SHELL_CACHE);
    const cached = await shell.match(key);
    if (cached) {
      return jsonReply(await cached.json().catch(() => ({ lessons: [], nextCursor: null })), 200, {
        'x-vriddhi-offline': '1',
      });
    }
    return jsonReply({
      error: 'offline',
      code: 'functions/unavailable',
      message: 'You are offline and the catalogue has not been saved on this device.',
    }, 503);
  }
}
